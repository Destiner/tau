#!/usr/bin/env bun
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

type Command = {
  name: string;
  description: string;
  source: string;
  sourceInfo?: { path?: string };
};
type Response = { data: { commands: Command[]; sessionId?: string } };
type Staged = {
  batchId: string;
  sessionId: string;
  error?: boolean;
  suffix: string;
  files: { name: string; path: string; size: number; sha256: string }[];
};
const NAME = 'tau-internal-attachments-v1';
const root = await mkdtemp(join(tmpdir(), 'tau-attachment-contract-'));
const pending = new Map<
  string,
  { resolve: (v: Response) => void; reject: (e: Error) => void }
>();
let child: ReturnType<typeof spawn> | undefined;
let failure = false;
let status: Staged | undefined;
let event: Staged | undefined;
let requests = 0;
const bytes = Buffer.alloc(262147);
for (let i = 0; i < bytes.length; i++) bytes[i] = i % 256;
const batchId = randomUUID();
const digest = createHash('sha256').update(bytes).digest('hex');
const timer = setTimeout(() => {
  failure = true;
  child?.kill('SIGKILL');
}, 20000);
try {
  const config = join(root, 'config');
  const cwd = join(root, 'project');
  const helperDir = join(
    root,
    'pi-helpers',
    createHash('sha256').update('fixture').digest('hex'),
  );
  await mkdir(config);
  await mkdir(cwd);
  await mkdir(helperDir, { recursive: true });
  const helper = join(helperDir, 'tau-reload.ts');
  await writeFile(
    helper,
    await readFile(
      new URL('../src-tauri/pi-extensions/tau-reload.ts', import.meta.url),
    ),
  );
  const probe = join(root, 'probe.ts');
  await writeFile(
    probe,
    `import {readFileSync} from 'node:fs';
export default function(pi) {
 pi.registerCommand('attachment-replace', {handler: async (_args, ctx) => { await ctx.newSession(); }});
 pi.events.on('tau:attachments:staged:v1', value => pi.events.emit('fixture',value));
 pi.events.on('fixture', value => { globalThis.__tauFixture = value; });
 pi.registerCommand('implement', { handler: async (args,ctx) => {
 const value = globalThis.__tauFixture;
 if (args !== value.suffix) throw new Error('suffix mismatch');
 if (readFileSync(value.files[0].path).length !== 262147) throw new Error('bytes mismatch');
 ctx.ui.setStatus('fixture-event',JSON.stringify(value));
 }});
}`,
  );
  child = spawn(
    process.env.TAU_PI_PATH ? resolve(process.env.TAU_PI_PATH) : 'pi',
    [
      '--mode',
      'rpc',
      '--offline',
      '--no-tools',
      '--no-mcp',
      '--no-extensions',
      '--no-skills',
      '--no-prompt-templates',
      '--no-context-files',
      '--no-themes',
      '--no-approve',
      '--extension',
      helper,
      '--extension',
      probe,
    ],
    {
      cwd,
      env: {
        PATH: process.env.PATH,
        HOME: root,
        USERPROFILE: root,
        PI_CODING_AGENT_DIR: config,
        PI_CODING_AGENT_SESSION_DIR: join(root, 'sessions'),
        PI_OFFLINE: '1',
        PI_TELEMETRY: '0',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
  child.stderr!.resume();
  const send = (value: unknown): boolean =>
    child!.stdin!.write(JSON.stringify(value) + '\n');
  const rpc = (
    type: string,
    fields: Record<string, unknown> = {},
    id: string = randomUUID(),
  ): Promise<Response> =>
    new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      send({ id, type, ...fields });
    });
  child.once('error', () => {
    for (const p of pending.values()) p.reject(new Error('Pi launch failed'));
  });
  child.once('exit', () => {
    for (const p of pending.values())
      p.reject(new Error('Pi exited unexpectedly'));
  });
  createInterface({ input: child.stdout! }).on('line', (line) => {
    try {
      assert.ok(line.length < 1000000);
      const frame = JSON.parse(line);
      if (frame.type === 'response') {
        const p = pending.get(frame.id);
        pending.delete(frame.id);
        if (frame.success) p?.resolve(frame);
        else p?.reject(new Error('Controlled RPC failed'));
      } else if (
        frame.type === 'extension_ui_request' &&
        frame.method === 'input'
      ) {
        assert.ok(frame.title.startsWith(NAME + ':'));
        const request = JSON.parse(frame.title.slice(NAME.length + 1));
        assert.equal(request.batchId, batchId);
        assert.equal(typeof request.sessionId, 'string');
        let value: string;
        if (request.index === -1) {
          assert.equal(request.offset, 0);
          value = JSON.stringify({
            files: [
              { name: '../photo test.bin', size: bytes.length, sha256: digest },
            ],
          });
        } else {
          assert.equal(request.index, 0);
          assert.equal(request.offset, (requests - 1) * 262144);
          value = bytes
            .subarray(request.offset, request.offset + 262144)
            .toString('base64');
        }
        requests++;
        send({ type: 'extension_ui_response', id: frame.id, value });
      } else if (
        frame.type === 'extension_ui_request' &&
        frame.method === 'setStatus'
      ) {
        if (frame.statusKey === NAME) status = JSON.parse(frame.statusText);
        if (frame.statusKey === 'fixture-event')
          event = JSON.parse(frame.statusText);
      } else if (
        [
          'agent_start',
          'message_start',
          'tool_execution_start',
          'extension_error',
        ].includes(frame.type)
      )
        throw new Error('Unexpected agent or extension activity');
    } catch {
      failure = true;
      child?.kill('SIGKILL');
    }
  });
  const before = (await rpc('get_messages')).data;
  const sessionId = (await rpc('get_state')).data.sessionId;
  assert.equal(typeof sessionId, 'string');
  const catalogue = (
    await rpc('get_commands', {}, `tau-attachments-discover-${randomUUID()}`)
  ).data.commands;
  const matches = catalogue.filter((c) => c.name === NAME);
  assert.equal(matches.length, 1);
  assert.ok(matches[0]);
  assert.equal(matches[0].description, 'Private Tau attachment bridge');
  assert.equal(matches[0].source, 'extension');
  if (matches[0].sourceInfo?.path)
    assert.equal(matches[0].sourceInfo.path, helper);
  await rpc(
    'prompt',
    { message: `/${NAME} ${batchId}` },
    `tau-attachments-${randomUUID()}`,
  );
  assert.equal(requests, 3);
  assert.ok(status && !status.error, 'Missing successful status');
  assert.equal(status.batchId, batchId);
  assert.equal(status.sessionId, sessionId);
  assert.equal(status.files.length, 1);
  assert.ok(status.files[0]);
  const file = status.files[0];
  assert.equal(file.name, '1-photo_test.bin');
  assert.equal(file.sha256, digest);
  assert.equal(status.suffix, `Attached files:\n${file.path}`);
  assert.deepEqual(await readFile(file.path), bytes);
  assert.deepEqual((await rpc('get_messages')).data, before);
  await rpc('prompt', { message: `/implement ${status.suffix}` });
  assert.deepEqual(event, status);
  await rpc('prompt', { message: '/attachment-replace' });
  assert.notEqual((await rpc('get_state')).data.sessionId, sessionId);
  assert.deepEqual(await readFile(file.path), bytes);
  await rpc('prompt', { message: '/tau-internal-reload-v1' });
  assert.deepEqual(await readFile(file.path), bytes);
  assert.deepEqual((await rpc('get_messages')).data, before);
  const exit = new Promise<void>((resolve) =>
    child!.once('exit', () => resolve()),
  );
  child.stdin!.end();
  await exit;
  assert.equal(failure, false);
  await assert.rejects(readFile(file.path));
  console.log(
    'Pi attachment contract passed: discovery/provenance, input/status shapes, binary chunks, event/command suffix, no transcript or model activity, replacement/reload retention, EOF cleanup.',
  );
} catch {
  console.error('Pi attachment contract failed (diagnostic content withheld).');
  process.exitCode = 1;
} finally {
  clearTimeout(timer);
  child?.kill('SIGKILL');
  await rm(root, { recursive: true, force: true });
}
