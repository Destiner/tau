import { createHash } from 'node:crypto';
import {
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  writeSync,
  writeFileSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { isIP } from 'node:net';
import { homedir, hostname, tmpdir, userInfo } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { Writable } from 'node:stream';

// Keep the identity capture in sync with the native project-trust helper.
const packages = new Set([
  '@earendil-works/pi-coding-agent',
  '@mariozechner/pi-coding-agent',
]);

function within(root: string, path: string) {
  const distance = relative(root, path);
  return (
    !isAbsolute(distance) &&
    distance !== '..' &&
    !distance.startsWith(`..${sep}`)
  );
}

function canonicalDirectory(path: string) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw 'mismatch';
  try {
    const folder = realpathSync.native(path);
    if (statSync(folder).isDirectory()) return folder;
  } catch {}
  throw 'mismatch';
}

function fileId(path: string) {
  const { dev, ino } = statSync(path, { bigint: true });
  if (ino === 0n) throw 'unsupported';
  return `${dev}:${ino}`;
}

function externalFile(path: string, folder: string) {
  const physical = realpathSync.native(path);
  if (within(folder, physical) || !statSync(physical).isFile())
    throw 'unsupported';
  return physical;
}

function executableShebang(path: string) {
  const fd = openSync(path, 'r');
  try {
    if (!fstatSync(fd).isFile()) throw 'unsupported';
    const buffer = Buffer.alloc(256);
    const length = readSync(fd, buffer, 0, buffer.length, 0);
    return (
      buffer.subarray(0, length).toString().split('\n', 1)[0] ?? ''
    ).trimEnd();
  } finally {
    closeSync(fd);
  }
}

function fingerprint(paths: string[], node: string) {
  const hash = createHash('sha256');
  // A Node executable can be large; bind its inode and change times without reading it.
  const { size, mtimeNs, ctimeNs } = statSync(node, { bigint: true });
  hash.update(
    JSON.stringify([node, String(size), String(mtimeNs), String(ctimeNs)]),
  );
  const buffer = Buffer.alloc(128 * 1024);
  for (const path of paths) {
    const fd = openSync(path, 'r');
    try {
      const before = fstatSync(fd, { bigint: true });
      if (!before.isFile() || before.size > 16n * 1024n * 1024n)
        throw 'unsupported';
      const file = createHash('sha256');
      for (let bytes; (bytes = readSync(fd, buffer, 0, buffer.length, null));) {
        file.update(buffer.subarray(0, bytes));
      }
      const after = fstatSync(fd, { bigint: true });
      if (
        before.size !== after.size ||
        before.mtimeNs !== after.mtimeNs ||
        before.ctimeNs !== after.ctimeNs
      ) {
        throw 'unsupported';
      }
      hash.update(JSON.stringify([path, file.digest('hex')]));
    } finally {
      closeSync(fd);
    }
  }
  return hash.digest('hex');
}

function installationFor(folder: string, cli: string, runtimeNode: string) {
  try {
    if (
      !isAbsolute(cli) ||
      !isAbsolute(runtimeNode) ||
      process.env.NODE_OPTIONS ||
      process.env.PI_PACKAGE_DIR
    ) {
      throw 'unsupported';
    }
    const executable = externalFile(cli, folder);
    const node = externalFile(process.execPath, folder);
    const shebang = executableShebang(executable);
    const interpreter =
      shebang === '#!/usr/bin/env node' ? runtimeNode : shebang.slice(2);
    if (
      !shebang.startsWith('#!') ||
      !isAbsolute(interpreter) ||
      externalFile(interpreter, folder) !== node
    ) {
      throw 'unsupported';
    }
    for (let dir = dirname(executable); ; dir = dirname(dir)) {
      if (within(folder, dir)) throw 'unsupported';
      const candidate = join(dir, 'package.json');
      try {
        lstatSync(candidate);
      } catch (error) {
        if (
          (error as NodeJS.ErrnoException)?.code !== 'ENOENT' ||
          dir === dirname(dir)
        )
          throw error;
        continue;
      }
      const manifest = externalFile(candidate, folder);
      if (!within(dir, manifest)) throw 'unsupported';
      const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
      const bin = pkg.bin?.pi;
      const exported = pkg.exports?.['.']?.import;
      if (
        !packages.has(pkg.name) ||
        typeof pkg.version !== 'string' ||
        !pkg.version ||
        typeof bin !== 'string' ||
        resolve(dir, bin) !== executable ||
        typeof exported !== 'string' ||
        !exported.startsWith('./') ||
        !within(dir, resolve(dir, exported))
      )
        throw 'unsupported';
      const entry = externalFile(resolve(dir, exported), folder);
      if (!within(dir, entry)) throw 'unsupported';
      const files = [manifest, executable, entry];
      for (const name of [
        'dist/config.js',
        'dist/core/trust-manager.js',
        'dist/utils/paths.js',
        'dist/bundle/cli-runtime.js',
      ]) {
        const path = join(dir, name);
        try {
          lstatSync(path);
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
          // Check an existing parent even when the final file is absent.
          if (within(folder, physicalPath(path))) throw 'unsupported';
          continue;
        }
        const physical = externalFile(path, folder);
        if (!within(dir, physical)) throw 'unsupported';
        files.push(physical);
      }
      return {
        piConfig: pkg.piConfig,
        installation: {
          executable,
          launcherId: fileId(executable),
          entry,
          sdkId: fileId(entry),
          version: pkg.version,
          node,
          nodeId: fileId(node),
          manifest,
          fingerprint: fingerprint(files, node),
        },
      };
    }
  } catch {
    throw 'unsupported';
  }
}

function accountIdentity() {
  const { username: user, uid } = userInfo();
  const host = hostname();
  if (
    !user ||
    !host ||
    uid < 0 ||
    process.getuid?.() !== uid ||
    process.geteuid?.() !== uid
  )
    throw 'unsupported';
  const connection = process.env.SSH_CONNECTION;
  let ssh = '';
  if (connection !== undefined) {
    const [client, clientPort, server, serverPort, ...extra] = connection
      .trim()
      .split(/\s+/);
    const port = (value: string) =>
      /^\d{1,5}$/.test(value) && Number(value) > 0 && Number(value) <= 65535;
    if (
      !client ||
      !clientPort ||
      !server ||
      !serverPort ||
      extra.length > 0 ||
      !isIP(client) ||
      !port(clientPort) ||
      !isIP(server) ||
      !port(serverPort)
    ) {
      throw 'unsupported';
    }
    ssh = `${client} ${server} ${Number(serverPort)}`;
  } else if (process.env.SSH_CLIENT || process.env.SSH_TTY) {
    throw 'unsupported';
  }
  return { user, uid, host, ssh };
}

// Match Pi's manifest defaults and trust-store path normalization without loading its SDK.
function configuredAgentDir(
  config: { name?: unknown; configDir?: unknown } | undefined,
) {
  if (
    config !== undefined &&
    (!config || typeof config !== 'object' || Array.isArray(config))
  )
    throw 'unsupported';
  const name = config?.name || 'pi';
  const configDir = config?.configDir || '.pi';
  if (
    typeof name !== 'string' ||
    !/^[a-z][a-z0-9_-]*$/i.test(name) ||
    typeof configDir !== 'string' ||
    !/^\.?[a-z0-9][a-z0-9_.-]*$/i.test(configDir)
  )
    throw 'unsupported';
  const home = homedir();
  const override = process.env[`${name.toUpperCase()}_CODING_AGENT_DIR`];
  if (override && isAbsolute(override)) return resolve(override);
  if (!isAbsolute(home)) throw 'unsupported';
  if (override === '~') return resolve(home);
  if (override?.startsWith('~/')) return join(home, override.slice(2));
  if (override) throw 'unsupported';
  return join(home, configDir, 'agent');
}

function physicalPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException)?.code !== 'ENOENT' ||
      dirname(path) === path
    )
      throw error;
    if (lstatSync(path, { throwIfNoEntry: false })) throw error;
    return join(physicalPath(dirname(path)), relative(dirname(path), path));
  }
}

function startupIdentity() {
  try {
    const cli = process.env.TAU_PROJECT_TRUST_CLI;
    const launched = process.argv[1];
    if (
      !cli ||
      !isAbsolute(cli) ||
      !launched ||
      !isAbsolute(launched) ||
      realpathSync.native(cli) !== realpathSync.native(launched) ||
      process.execArgv.length
    ) {
      return null;
    }
    const folder = canonicalDirectory(process.cwd());
    const folderId = fileId('.');
    if (fileId(folder) !== folderId) return null;
    const { installation, piConfig } = installationFor(
      folder,
      cli,
      process.execPath,
    );
    const agentDir = canonicalDirectory(configuredAgentDir(piConfig));
    return {
      ...installation,
      folder,
      folderId,
      ...accountIdentity(),
      agentDir,
      agentId: fileId(agentDir),
    };
  } catch {
    return null;
  }
}

const ATTACHMENTS = 'tau-internal-attachments-v1';
const CHUNK_BYTES = 262144;
const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
type AttachmentState = {
  root?: string;
  active: boolean;
  seen: Set<string>;
  bytes: number;
};
function removeAttachmentDirectory(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
    // A later runtime can reap interrupted roots; never leak filesystem errors.
  }
}

const parentGuard = Symbol.for('tau.gpui.parent.guard');
const attachmentKey = Symbol.for('tau.attachments.v1');
const processState = globalThis as typeof globalThis & {
  [attachmentKey]?: AttachmentState;
  [parentGuard]?: boolean;
};

function attachmentState(): AttachmentState {
  if (processState[attachmentKey]) return processState[attachmentKey];
  const state: AttachmentState = { active: false, seen: new Set(), bytes: 0 };
  processState[attachmentKey] = state;
  // session_shutdown also fires for resource reload. Only process exit owns cleanup.
  process.once('exit', () => {
    if (state.root) removeAttachmentDirectory(state.root);
  });
  return state;
}

const ATTACHMENT_MARKER = '.tau-attachment-helper-v1';
function attachmentMarker(pid: number): string {
  return `tau-attachment-helper-v1\n${pid}\n`;
}

function privateAttachmentDirectory(path: string): boolean {
  const info = lstatSync(path);
  return (
    info.isDirectory() &&
    info.uid === process.getuid?.() &&
    (info.mode & 0o777) === 0o700
  );
}

function privateAttachmentFile(path: string, maxBytes: number): boolean {
  const info = lstatSync(path);
  return (
    info.isFile() &&
    info.uid === process.getuid?.() &&
    (info.mode & 0o777) === 0o600 &&
    info.nlink === 1 &&
    info.size <= maxBytes
  );
}

function recognizedAttachmentRoot(path: string, pid: number): boolean {
  if (!privateAttachmentDirectory(path)) return false;
  const marker = join(path, ATTACHMENT_MARKER);
  if (
    !privateAttachmentFile(marker, 128) ||
    readFileSync(marker, 'utf8') !== attachmentMarker(pid)
  )
    return false;
  const entries = readdirSync(path);
  if (entries.length > 257) return false;
  for (const entry of entries) {
    if (entry === ATTACHMENT_MARKER) continue;
    const batch = entry.endsWith('.partial') ? entry.slice(0, -8) : entry;
    const folder = join(path, entry);
    if (!UUID_V4.test(batch) || !privateAttachmentDirectory(folder))
      return false;
    const files = readdirSync(folder);
    if (files.length > 8) return false;
    for (const file of files) {
      if (
        !/^[1-8]-[a-zA-Z0-9._-]{1,120}$/.test(file) ||
        !privateAttachmentFile(join(folder, file), 16 * 1024 * 1024)
      )
        return false;
    }
  }
  return true;
}

function attachmentRoot(state: AttachmentState, cwd: string): string {
  if (state.root) return state.root;
  const temp = realpathSync.native(tmpdir());
  if (
    /[\u0000-\u001f\u007f]/.test(temp) ||
    within(realpathSync.native(cwd), temp)
  )
    throw new Error('unavailable');
  const namespace = join(
    temp,
    `tau-attachment-helper-v1-${process.getuid?.()}`,
  );
  try {
    mkdirSync(namespace, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  if (!privateAttachmentDirectory(namespace)) throw new Error('unavailable');
  // Names alone do not establish ownership. Leave legacy and ambiguous roots alone.
  for (const entry of readdirSync(namespace)
    .filter((name) => /^tau-attachments-[1-9]\d*-[a-zA-Z0-9]{6}$/.test(name))
    .slice(0, 64)) {
    try {
      const path = join(namespace, entry);
      const pid = Number(entry.split('-')[2]);
      if (
        !Number.isSafeInteger(pid) ||
        pid > 2147483647 ||
        !recognizedAttachmentRoot(path, pid) ||
        Date.now() - lstatSync(path).mtimeMs < 86400000
      )
        continue;
      try {
        process.kill(pid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH')
          removeAttachmentDirectory(path);
      }
    } catch {
      // Disappearing, unreadable, or unfamiliar entries are not ours to delete.
    }
  }
  const root = mkdtempSync(join(namespace, `tau-attachments-${process.pid}-`));
  try {
    writeFileSync(
      join(root, ATTACHMENT_MARKER),
      attachmentMarker(process.pid),
      {
        flag: 'wx',
        mode: 0o600,
      },
    );
  } catch (error) {
    removeAttachmentDirectory(root);
    throw error;
  }
  state.root = root;
  return root;
}

function registerAttachments(pi: ReloadAPI): void {
  pi.registerCommand(ATTACHMENTS, {
    description: 'Private Tau attachment bridge',
    handler: async (batchId, ctx) => {
      const sessionId = ctx.sessionManager?.getSessionId?.();
      const status = ctx.ui?.setStatus;
      if (!UUID_V4.test(batchId) || !sessionId || !status || !ctx.ui?.input) {
        throw new Error('Tau attachment bridge unavailable.');
      }
      const state = attachmentState();
      let incomplete: string | undefined;
      let published: string | undefined;
      let ownsTransfer = false;
      let committed = false;
      try {
        if (state.active || state.seen.has(batchId) || state.seen.size >= 256)
          throw new Error('unavailable');
        state.active = true;
        ownsTransfer = true;
        state.seen.add(batchId);
        const started = Date.now();
        const request = async (
          index: number,
          offset: number,
        ): Promise<string> => {
          if (ctx.sessionManager?.getSessionId?.() !== sessionId)
            throw new Error('replaced');
          const timeout = Math.min(15000, 120000 - (Date.now() - started));
          if (timeout <= 0) throw new Error('timeout');
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            const value = await Promise.race([
              ctx.ui!.input!(
                `${ATTACHMENTS}:${JSON.stringify({ batchId, sessionId, index, offset })}`,
                undefined,
                { timeout },
              ),
              new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => reject(new Error('timeout')), timeout);
              }),
            ]);
            if (
              typeof value !== 'string' ||
              ctx.sessionManager?.getSessionId?.() !== sessionId
            )
              throw new Error('cancelled');
            return value;
          } finally {
            if (timer) clearTimeout(timer);
          }
        };
        const raw = await request(-1, 0);
        if (raw.length > 32768) throw new Error('manifest');
        const manifest = JSON.parse(raw);
        if (
          !manifest ||
          Object.keys(manifest).join() !== 'files' ||
          !Array.isArray(manifest.files) ||
          !manifest.files.length ||
          manifest.files.length > 8
        )
          throw new Error('manifest');
        let total = 0;
        const files = manifest.files.map(
          (
            file: { name: unknown; size: unknown; sha256: unknown },
            index: number,
          ) => {
            if (
              !file ||
              Object.keys(file).sort().join() !== 'name,sha256,size' ||
              typeof file.name !== 'string' ||
              !file.name.length ||
              file.name.length > 4096 ||
              !Number.isSafeInteger(file.size) ||
              typeof file.size !== 'number' ||
              file.size < 0 ||
              file.size > 16 * 1024 * 1024 ||
              typeof file.sha256 !== 'string' ||
              !/^[0-9a-f]{64}$/.test(file.sha256)
            )
              throw new Error('manifest');
            total += file.size;
            const basename =
              file.name
                .split(/[\\/]/)
                .pop()!
                .replace(/[^a-zA-Z0-9._-]/g, '_') || 'file';
            return {
              name: `${index + 1}-${basename.slice(-120)}`,
              size: file.size,
              sha256: file.sha256,
            };
          },
        );
        if (total > 32 * 1024 * 1024 || state.bytes + total > 512 * 1024 * 1024)
          throw new Error('limit');
        const root = attachmentRoot(state, process.cwd());
        incomplete = join(root, `${batchId}.partial`);
        published = join(root, batchId);
        mkdirSync(incomplete, { mode: 0o700 });
        for (const [index, file] of files.entries()) {
          const fd = openSync(join(incomplete, file.name), 'wx', 0o600);
          try {
            const hash = createHash('sha256');
            for (let offset = 0; offset < file.size;) {
              const encoded = await request(index, offset);
              const expected = Math.min(CHUNK_BYTES, file.size - offset);
              if (
                encoded.length !== 4 * Math.ceil(expected / 3) ||
                !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)
              )
                throw new Error('chunk');
              const bytes = Buffer.from(encoded, 'base64');
              if (
                bytes.length !== expected ||
                bytes.toString('base64') !== encoded
              )
                throw new Error('chunk');
              hash.update(bytes);
              let written = 0;
              while (written < bytes.length)
                written += writeSync(
                  fd,
                  bytes,
                  written,
                  bytes.length - written,
                );
              offset += bytes.length;
            }
            if (hash.digest('hex') !== file.sha256) throw new Error('digest');
          } finally {
            closeSync(fd);
          }
        }
        renameSync(incomplete, published);
        incomplete = undefined;
        const resultFiles = files.map(
          (file: { name: string; size: number; sha256: string }) => ({
            ...file,
            path: join(published!, file.name),
          }),
        );
        const result = {
          batchId,
          sessionId,
          files: resultFiles,
          suffix: `Attached files:\n${resultFiles.map((file: { path: string }) => file.path).join('\n')}`,
        };
        pi.events?.emit('tau:attachments:staged:v1', result);
        status(ATTACHMENTS, JSON.stringify(result));
        state.bytes += total;
        committed = true;
      } catch {
        // Throwing here would also surface a generic extension error for cancellation.
        status(
          ATTACHMENTS,
          JSON.stringify({ batchId, sessionId, error: true }),
        );
      } finally {
        if (incomplete) removeAttachmentDirectory(incomplete);
        if (published && !committed) removeAttachmentDirectory(published);
        if (ownsTransfer) state.active = false;
      }
    },
  });
}

type ReloadContext = {
  isIdle?: () => boolean;
  reload?: () => Promise<void>;
  sessionManager?: { getSessionId?: () => string };
  ui?: {
    input?: (
      title: string,
      placeholder?: string,
      options?: { timeout: number },
    ) => Promise<string | undefined>;
    setStatus?: (key: string, text: string) => void;
  };
};

type TrustContext = {
  cwd?: string;
  isProjectTrusted?: () => boolean;
  sessionManager?: {
    getSessionId?: () => string;
    getSessionFile?: () => string | undefined;
  };
  ui?: { setStatus?: (key: string, text: string) => void };
};

type ReloadAPI = {
  events?: { emit: (name: string, payload: unknown) => void };
  on?: (
    event: 'session_start',
    handler: (event: unknown, ctx: TrustContext) => void,
  ) => void;
  registerCommand: (
    name: string,
    command: {
      description: string;
      handler: (args: string, ctx: ReloadContext) => Promise<void>;
    },
  ) => void;
};

export default function (pi: ReloadAPI): void {
  if (process.env.TAU_GPUI_RUNTIME === 'app') {
    const parent = Number(process.env.TAU_GPUI_NATIVE_PARENT);
    if (Number.isInteger(parent) && parent > 1 && !processState[parentGuard]) {
      processState[parentGuard] = true;
      setInterval(() => {
        // A launcher shim may remain Pi's immediate parent.
        if (process.ppid === parent) return;
        try {
          process.kill(parent, 0);
        } catch {
          process.exit(1);
        }
      }, 1000).unref();
    }
  }
  if (pi.on) registerAttachments(pi);
  const nonce = process.env.TAU_PROJECT_TRUST_NONCE;
  const privateNonce =
    nonce && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(nonce)
      ? nonce
      : null;
  const identity = privateNonce ? startupIdentity() : null;
  pi.on?.('session_start', (_event, ctx) => {
    if (
      typeof ctx.isProjectTrusted !== 'function' ||
      typeof ctx.sessionManager?.getSessionId !== 'function' ||
      typeof ctx.sessionManager.getSessionFile !== 'function'
    ) {
      return;
    }
    const trusted = ctx.isProjectTrusted();
    if (typeof trusted !== 'boolean') return;
    const sessionId = ctx.sessionManager.getSessionId();
    const sessionFile = ctx.sessionManager.getSessionFile() ?? null;
    if (
      privateNonce &&
      ctx.cwd &&
      typeof sessionId === 'string' &&
      sessionId &&
      (sessionFile === null || typeof sessionFile === 'string')
    ) {
      // Pi redirects the instance method to stderr in RPC mode.
      Writable.prototype.write.call(
        process.stdout,
        `__TAU_PI_TRUST__${JSON.stringify({ nonce: privateNonce, cwd: ctx.cwd, sessionId, sessionFile, trusted, identity })}\n`,
        'utf8',
      );
    }
    if (ctx.cwd && typeof ctx.ui?.setStatus === 'function') {
      ctx.ui.setStatus(
        'tau-internal-project-trust-v1',
        JSON.stringify({
          version: 1,
          trusted,
          cwd: ctx.cwd,
          sessionId,
          sessionFile,
        }),
      );
    }
  });

  pi.registerCommand('tau-internal-reload-v1', {
    description: 'Private Tau resource reload bridge',
    handler: async (args, ctx) => {
      if (args.trim()) {
        throw new Error('Tau reload does not accept arguments.');
      }
      if (
        typeof ctx.isIdle !== 'function' ||
        typeof ctx.reload !== 'function'
      ) {
        throw new Error(
          'This Pi version does not support Tau resource reload.',
        );
      }
      if (!ctx.isIdle()) {
        throw new Error('Pi is busy. Wait for the current work to finish.');
      }
      // Reload invalidates this runtime. Never access its context afterward.
      try {
        await ctx.reload();
      } catch {
        throw new Error(
          'Pi resource reload failed. Review extension errors and try again.',
        );
      }
    },
  });
}
