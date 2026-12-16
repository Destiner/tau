"""Exercise actual profile selection on a fresh hosted Mac, never an existing account."""

import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path


def check():
    if os.getenv('GITHUB_ACTIONS') != 'true' or os.getenv('TAU_MAC_HOST') != 'github-hosted':
        raise RuntimeError()
    os.umask(0o077)
    home = Path.home()
    exe = home / 'Applications/Tau GPUI.app/Contents/MacOS/TauGPUI'
    profile = home / 'Library/Application Support/Tau GPUI'
    config = profile / 'runtime.json'
    previous = config.read_bytes()
    tools = json.loads(previous)
    if 'shared' in tools or any((profile / 'workspace/sessions').iterdir()):
        raise RuntimeError()

    def run(*args, agent=None, success=True):
        env = {'HOME': str(profile / 'home')}
        if agent is not None:
            env['PI_CODING_AGENT_DIR'] = str(agent)
        proc = subprocess.run([exe, *args], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL, env=env, timeout=12)
        if proc.returncode != (0 if success else 1):
            raise RuntimeError()

    def selected(path):
        saved = json.loads(config.read_bytes())
        shared = saved.pop('shared')
        if set(shared) != {'agent', 'device', 'inode'} or shared['agent'] != str(path) or saved != tools:
            raise RuntimeError()

    # Exclusive claim before even checking the default directory.
    (home / '.pi').mkdir()
    default = home / '.pi/agent'
    default.mkdir()
    (default / 'settings.json').write_text('{}')
    run('--use-existing-pi')
    selected(default)
    run('--login', success=False)
    run('--use-existing-pi', agent=profile / 'agent', success=False)
    selected(default)
    with tempfile.TemporaryDirectory(prefix='Synthetic Pi ', dir=home) as temp:
        agent = Path(temp)
        (agent / 'settings.json').write_text('{}')
        run('--use-existing-pi', agent=agent)
        run('--setup', tools['node'], tools['entry'])
        selected(agent)
        subprocess.run(['swift', 'gpui/mac/launch-check.swift'], check=True, timeout=120)
        selected(agent)
        if list(agent.iterdir()) != [agent / 'settings.json'] or (agent / 'settings.json').read_text() != '{}':
            raise RuntimeError()
    # No fallback to the default after the explicitly selected directory disappears.
    run('--login', success=False)
    run('--use-private-pi')
    if previous != config.read_bytes() or any((profile / 'workspace/sessions').iterdir()):
        raise RuntimeError()


try:
    check()
except Exception:
    sys.exit('Existing Pi profile selection check failed')
print('Existing Pi: default, custom, relaunch, private login guard and rollback passed')
