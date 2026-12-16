"""Exercise --login startup and Ctrl+D in a fresh hosted account. No sign-in."""

import fcntl
import os
import pty
import select
import signal
import struct
import subprocess
import sys
import termios
import time
from pathlib import Path


def check():
    if os.getenv('GITHUB_ACTIONS') != 'true' or os.getenv('TAU_MAC_HOST') != 'github-hosted':
        raise RuntimeError()
    home = Path.home()
    profile = home / 'Library/Application Support/Tau GPUI'
    if any((profile / 'agent').iterdir()):
        raise RuntimeError()
    exe = home / 'Applications/Tau GPUI.app/Contents/MacOS/TauGPUI'
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 30, 120, 0, 0))
    child = subprocess.Popen([exe, '--login'], stdin=slave, stdout=slave, stderr=slave,
                             cwd=profile / 'home', start_new_session=True,
                             env={'TERM': 'xterm-256color'})
    os.close(slave)
    try:
        tail = b''
        ready = None
        sent = False
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline and child.poll() is None:
            if select.select([master], [], [], 0.1)[0]:
                try:
                    chunk = os.read(master, 4096)
                except OSError:
                    break
                if not chunk:
                    break
                # Pi enables bracketed paste only after taking the terminal into raw mode.
                if ready is None and b'\x1b[?2004h' in tail + chunk:
                    ready = time.monotonic()
                tail = chunk[-8:]
            if ready is not None and not sent and time.monotonic() - ready > 1:
                os.write(master, b'\x04')
                sent = True
        if child.wait(timeout=3) != 0 or not sent or any((profile / 'workspace/sessions').iterdir()):
            raise RuntimeError()
    finally:
        os.close(master)
        if child.poll() is None:
            try:
                os.killpg(child.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            child.wait(timeout=3)


try:
    check()
except Exception:
    sys.exit('Private Pi terminal check failed')
print('Private Pi terminal started and exited without creating a session')
