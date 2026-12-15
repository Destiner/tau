import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import {
  chmod,
  copyFile,
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:net';
import { userInfo } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';

import type { Profile } from './isolated-pi';

interface Loopback {
  env: NodeJS.ProcessEnv;
  disconnect: () => Promise<void>;
  launches: () => Promise<number[]>;
}

const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

// This fixture deliberately requires Linux's unprivileged mount sandbox. Only the
// remote fixture is writable/visible; executable resources are mounted read-only.
async function withLoopback(
  profile: Profile,
  run: (ssh: Loopback) => Promise<void>,
): Promise<void> {
  assert.equal(process.platform, 'linux', 'Loopback requires Linux isolation');
  const env = { ...profile.env };
  assert.equal(
    env.TAU_GPUI_RUNTIME,
    'isolated',
    'Loopback requires an isolated profile',
  );
  const root = await realpath(env.TAU_GPUI_TEST_ROOT!);
  assert.equal(root, env.TAU_GPUI_TEST_ROOT, 'Loopback root must be canonical');
  const inside = async (path: string): Promise<string> => {
    const canonical = await realpath(path);
    const rel = relative(root, canonical);
    assert(
      rel && !rel.startsWith('..') && !isAbsolute(rel),
      'Fixture escaped isolated root',
    );
    return canonical;
  };
  const node = await realpath(env.TAU_NODE_PATH!);
  const pi = process.env.TAU_PI_PATH;
  assert(
    pi && isAbsolute(pi) && pi.endsWith('/dist/bundle/cli.js'),
    'Direct Pi CLI required',
  );
  const cli = await realpath(pi);
  const packageRoot = dirname(dirname(dirname(cli)));
  const sshDir = join(root, 'ssh');
  const remote = join(root, 'remote');
  const home = join(remote, 'home');
  const agent = join(remote, 'agent');
  const temporary = join(remote, 'tmp');
  const bin = join(remote, 'bin');
  const project = join(remote, 'project');
  const live = join(sshDir, 'live');
  const launched = join(remote, 'launches');
  const owner = crypto.randomUUID();
  const children = new Set<ChildProcess>();
  let daemon: ChildProcess | undefined;
  let ownsSsh = false;
  let ownsRemote = false;

  const start = (
    file: string,
    args: string[],
    childEnv = env,
  ): ChildProcess => {
    const child = spawn(file, args, {
      env: childEnv,
      cwd: root,
      stdio: 'ignore',
    });
    children.add(child);
    child.on('error', () => {});
    child.once('close', () => children.delete(child));
    return child;
  };
  const command = async (
    file: string,
    args: string[],
    childEnv = env,
  ): Promise<boolean> => {
    const child = start(file, args, childEnv);
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
    try {
      const [code] = await once(child, 'close');
      return code === 0;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  };
  const launches = async (): Promise<number[]> => {
    const names = await readdir(launched);
    assert(
      names.every((name) => /^[1-9]\d*$/.test(name)),
      'Invalid launch record',
    );
    return names.map(Number).sort((a, b) => a - b);
  };
  const identity = async (pid: number): Promise<string | undefined> => {
    try {
      const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
      return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    } catch {
      return undefined;
    }
  };
  const stopTransports = async (onlyPi: boolean): Promise<void> => {
    for (const name of await readdir(live)) {
      if (!/^[1-9]\d*$/.test(name)) continue;
      try {
        const record = JSON.parse(await readFile(join(live, name), 'utf8')) as {
          pid: number;
          identity: string;
          piTransport: boolean;
        };
        if (
          (!onlyPi || record.piTransport) &&
          record.identity &&
          record.identity === (await identity(record.pid))
        ) {
          process.kill(record.pid, 'SIGKILL');
        }
      } catch {
        /* Already exited. */
      }
    }
  };
  const disconnect = (): Promise<void> => stopTransports(true);
  const cleanupPi = async (): Promise<void> => {
    for (const pid of await launches()) {
      try {
        const vars = await readFile(`/proc/${pid}/environ`);
        if (
          vars.toString().split('\0').includes(`TAU_LOOPBACK_OWNER=${owner}`)
        ) {
          process.kill(pid, 'SIGKILL');
        }
      } catch {
        /* Already exited. */
      }
    }
  };

  try {
    // Never reuse an earlier server, key, or remote workspace.
    await mkdir(sshDir, { mode: 0o700 });
    ownsSsh = true;
    await mkdir(remote, { mode: 0o700 });
    ownsRemote = true;
    for (const dir of [
      home,
      agent,
      temporary,
      bin,
      project,
      live,
      launched,
      join(agent, 'sessions'),
    ]) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await inside(dir);
    }
    for (const name of ['settings.json', 'models.json']) {
      // These are the two synthetic files generated by withIsolatedPi, not user settings.
      const source = await inside(join(env.PI_CODING_AGENT_DIR!, name));
      await copyFile(source, join(agent, name));
    }
    const shell = join(bin, 'shell');
    await writeFile(
      shell,
      '#!/bin/sh\nset -eu\n# Ignore login/interactive flags: never read shell startup files.\n[ "$#" = 2 ] && [ "$1" = -lic ] || exit 64\nexec /bin/sh -c "$2"\n',
      { mode: 0o700 },
    );
    await writeFile(
      join(bin, 'pi'),
      `#!/bin/sh\nset -eu\numask 077\nprintf '%s\\n' "$$" > ${quote(launched)}/"$$"\nexec ${quote(node)} ${quote(cli)} "$@" --offline --no-mcp --no-tools --no-extensions --no-skills --no-prompt-templates --no-context-files --no-themes --no-approve --provider tau-replay --model tau-live\n`,
      { mode: 0o700 },
    );

    assert(
      await command('/usr/bin/bwrap', [
        '--unshare-user',
        '--ro-bind',
        '/usr',
        '/usr',
        '--ro-bind',
        '/lib',
        '/lib',
        '--ro-bind',
        '/lib64',
        '/lib64',
        '/usr/bin/true',
      ]),
      'Unprivileged sandbox unavailable',
    );
    for (const name of ['host', 'client']) {
      assert(
        await command('/usr/bin/ssh-keygen', [
          '-q',
          '-t',
          'ed25519',
          '-N',
          '',
          '-f',
          join(sshDir, name),
        ]),
        'Ephemeral SSH key generation failed',
      );
    }
    const publicKey = (
      await readFile(join(sshDir, 'client.pub'), 'utf8')
    ).trim();
    await writeFile(
      join(sshDir, 'authorized_keys'),
      `restrict ${publicKey}\n`,
      { mode: 0o600 },
    );
    const hostKey = (await readFile(join(sshDir, 'host.pub'), 'utf8'))
      .trim()
      .split(' ')
      .slice(0, 2)
      .join(' ');
    const socket = createServer();
    socket.listen(0, '127.0.0.1');
    await once(socket, 'listening');
    const address = socket.address();
    assert(address && typeof address !== 'string');
    const port = address.port;
    await new Promise<void>((resolve, reject) =>
      socket.close((error) => (error ? reject(error) : resolve())),
    );
    await writeFile(
      join(sshDir, 'known_hosts'),
      `[127.0.0.1]:${port} ${hostKey}\n`,
      { mode: 0o600 },
    );

    const remoteEnv = {
      PATH: `${bin}:/usr/bin:/bin`,
      HOME: home,
      USERPROFILE: home,
      PI_CODING_AGENT_DIR: agent,
      TMPDIR: temporary,
      TMP: temporary,
      TEMP: temporary,
      XDG_CONFIG_HOME: join(home, '.config'),
      XDG_DATA_HOME: join(home, '.local/share'),
      XDG_CACHE_HOME: join(home, '.cache'),
      SHELL: shell,
      PI_OFFLINE: '1',
      PI_TELEMETRY: '0',
      NO_PROXY: '127.0.0.1,localhost',
      TAU_LOOPBACK_OWNER: owner,
      LANG: 'C.UTF-8',
    };
    const mounts = ['/usr', '/lib', '/lib64', dirname(node), packageRoot];
    const sandbox = [
      '--unshare-user',
      '--die-with-parent',
      '--new-session',
      ...[...new Set(mounts)].flatMap((path) => ['--ro-bind', path, path]),
      '--symlink',
      'usr/bin',
      '/bin',
      '--dev',
      '/dev',
      '--bind',
      remote,
      remote,
      '--chdir',
      project,
      '--clearenv',
      ...Object.entries(remoteEnv).flatMap(([key, value]) => [
        '--setenv',
        key,
        value,
      ]),
      '/bin/sh',
      '-c',
      'exec /bin/sh -c "$1"',
      'tau',
    ];
    const forced = join(sshDir, 'forced');
    await writeFile(
      forced,
      `#!/bin/sh\nset -eu\nexec /usr/bin/bwrap ${sandbox.map(quote).join(' ')} "$SSH_ORIGINAL_COMMAND"\n`,
      { mode: 0o700 },
    );
    const sshdConfig = join(sshDir, 'sshd_config');
    await writeFile(
      sshdConfig,
      [
        `Port ${port}`,
        'ListenAddress 127.0.0.1',
        `HostKey ${join(sshDir, 'host')}`,
        `PidFile ${join(sshDir, 'sshd.pid')}`,
        `AuthorizedKeysFile ${join(sshDir, 'authorized_keys')}`,
        `AllowUsers ${userInfo().username}`,
        'AuthenticationMethods publickey',
        'PasswordAuthentication no',
        'KbdInteractiveAuthentication no',
        'UsePAM no',
        // The private 0700 fixture lives below world-writable /tmp; OpenSSH's
        // ancestor check rejects it even though the key directory is private.
        'PermitRootLogin no',
        'StrictModes no',
        'DisableForwarding yes',
        'PermitTTY no',
        'PermitUserRC no',
        'PermitUserEnvironment no',
        'PrintMotd no',
        'PrintLastLog no',
        `ForceCommand ${forced}`,
        'LogLevel QUIET',
      ].join('\n') + '\n',
      { mode: 0o600 },
    );
    const config = join(sshDir, 'config');
    await writeFile(
      config,
      [
        'Host tau-loopback',
        '  HostName 127.0.0.1',
        `  Port ${port}`,
        `  User ${userInfo().username}`,
        `  IdentityFile ${join(sshDir, 'client')}`,
        `  UserKnownHostsFile ${join(sshDir, 'known_hosts')}`,
        '  GlobalKnownHostsFile /dev/null',
        '  IdentitiesOnly yes',
        '  IdentityAgent none',
        '  StrictHostKeyChecking yes',
        '  BatchMode yes',
        '  PasswordAuthentication no',
        '  KbdInteractiveAuthentication no',
        '  ClearAllForwardings yes',
        '  ForwardAgent no',
        '  ForwardX11 no',
        '  RequestTTY no',
        '  ControlMaster no',
        '  ControlPath none',
        '  ConnectTimeout 2',
      ].join('\n') + '\n',
      { mode: 0o600 },
    );
    // Parse only the backend's known safe switches. Never forward caller-provided
    // config, identities, proxies, forwarding, hostnames, or environment options.
    const wrapper = join(sshDir, 'wrapper.cjs');
    await writeFile(
      wrapper,
      `const fs=require('node:fs');
const args=process.argv.slice(2), flags=[];
const allowed={BatchMode:['yes'],ConnectTimeout:['10'],ConnectionAttempts:['1'],StrictHostKeyChecking:['yes','accept-new'],ServerAliveInterval:['15'],ServerAliveCountMax:['3'],RequestTTY:['no'],ClearAllForwardings:['yes'],ForwardAgent:['no'],ForwardX11:['no']};
let i=0;
for(;i<args.length;i++) {
 const a=args[i];
 if(a==='--'){i++;break;}
 if(a==='-G'||a==='-T'||a==='-a'||a==='-x'){flags.push(a);continue;}
 if(a==='-S'&&args[i+1]==='none'){i++;continue;}
 if(a==='-o') {const option=args[++i]||'', split=option.indexOf('='), key=option.slice(0,split), value=option.slice(split+1);if(!allowed[key]?.includes(value))process.exit(64);continue;}
 if(a.startsWith('-'))process.exit(64);
 break;
}
if(args[i++]!=='tau-loopback'||args.length-i>1)process.exit(64);
const record=${JSON.stringify(live)}+'/'+process.pid;
const stat=fs.readFileSync('/proc/self/stat','utf8');
fs.writeFileSync(record,JSON.stringify({pid:process.pid,identity:stat.slice(stat.lastIndexOf(')')+2).split(' ')[19],piTransport:args.includes('ServerAliveInterval=15')&&!flags.includes('-G')}),{mode:0o600});
process.execve('/usr/bin/ssh',['ssh','-F',${JSON.stringify(config)},...flags,'tau-loopback',...args.slice(i)],{PATH:'/usr/bin:/bin',HOME:${JSON.stringify(home)},SSH_ASKPASS_REQUIRE:'never'});
`,
      { mode: 0o600 },
    );
    const executable = join(sshDir, 'ssh');
    await writeFile(
      executable,
      `#!/bin/sh\nexec ${quote(node)} ${quote(wrapper)} "$@"\n`,
      { mode: 0o700 },
    );
    await chmod(executable, 0o700);
    Object.assign(env, { TAU_GPUI_LOOPBACK: '1', TAU_SSH_PATH: executable });
    daemon = start('/usr/sbin/sshd', ['-D', '-e', '-f', sshdConfig], {
      PATH: '/usr/bin:/bin',
      HOME: home,
      LANG: 'C.UTF-8',
    });
    let ready = false;
    for (let attempt = 0; attempt < 30; attempt++) {
      if (daemon.exitCode !== null) break;
      if (await command(executable, ['tau-loopback', 'test -d "$HOME"'])) {
        ready = true;
        break;
      }
      await delay(50);
    }
    assert(ready, 'Private loopback SSH server unavailable');
    await run({ env, disconnect, launches });
  } finally {
    if (ownsSsh) await stopTransports(false).catch(() => {});
    if (ownsRemote) await cleanupPi().catch(() => {});
    for (const child of children) child.kill('SIGKILL');
    await Promise.all(
      [...children].map(async (child) => {
        if (child.exitCode === null && child.signalCode === null)
          await once(child, 'close').catch(() => {});
      }),
    );
    // withIsolatedPi owns root removal; keep synthetic launch records for its caller.
    if (ownsSsh) {
      await rm(join(sshDir, 'client'), { force: true });
      await rm(join(sshDir, 'host'), { force: true });
    }
  }
}

export type { Loopback };
export { withLoopback };
