import assert from 'node:assert/strict';
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { computed, shallowRef } from '@vue/reactivity';

import {
  createController,
  type ProjectSummary,
} from '../src/composables/state';
import useTau from '../src/composables/useTau';
import { intakeAttachments } from '../src/lib/attachment-input';
import {
  beginAttachmentSend,
  settleAttachmentSend,
} from '../src/lib/attachments';
import {
  installNativeTransport,
  type InvokeArgs,
} from '../src/lib/native-transport';

import { attachmentDraftLimits } from './attachment-drafts';
import {
  attachmentDraftProjection,
  attachmentDraftRevision,
  attachmentRecoveryCapacity,
  attachmentTarget,
  createAttachments,
  revalidateAttachmentSend,
} from './attachments';
import {
  pastedAttachmentFiles,
  selectedAttachmentFiles,
} from './attachments/files';
import { previewAttachment } from './attachments/preview';

// Standalone synthetic checks: never initialize Tau, launch Pi or submit a turn.
const root = await realpath(
  await mkdtemp(join(tmpdir(), 'tau-attachments-check-')),
);
let nativeRead: (
  args: Record<string, unknown>,
) => Promise<unknown> = async () => {
  throw new Error('unexpected native input');
};
installNativeTransport({
  invoke: async <T>(command: string, args?: InvokeArgs) => {
    assert.equal(command, 'gpui_attachment_input');
    return (await nativeRead((args ?? {}) as Record<string, unknown>)) as T;
  },
  listen: () => (): void => {},
});
const originalRuntime = process.env.TAU_GPUI_RUNTIME;
const originalRoot = process.env.TAU_GPUI_TEST_ROOT;
process.env.TAU_GPUI_RUNTIME = 'isolated';
process.env.TAU_GPUI_TEST_ROOT = root;
const project: ProjectSummary = {
  path: join(root, 'workspace/tau/projects/synthetic'),
  workingDirectory: join(root, 'workspace/tau/projects/synthetic'),
  name: 'Synthetic',
  selected: true,
  collapsed: false,
  sessions: [
    {
      id: 'synthetic',
      path: '/synthetic/session.jsonl',
      title: 'Synthetic',
      lastActive: 'now',
      lastUserMessageAt: 0,
      sortAt: 0,
      archived: false,
      selected: true,
    },
  ],
};
const controller = createController(
  project,
  project.sessions[0]!,
  'attachments-owner',
);
controller.generation = 1;
const second = createController(
  project,
  { ...project.sessions[0]!, id: 'second' },
  'attachments-second',
);
const selected = shallowRef(controller);
let sends = 0;
const tau: ReturnType<typeof useTau> = {
  ...useTau(),
  activeController: computed(() => selected.value),
  activeProject: computed(() => project),
  activeExtensionDialog: computed(() => undefined),
  canDraft: computed(() => true),
  canCompose: computed(() => true),
  canQueue: computed(() => true),
  extensionCommandDraft: computed(() => false),
  sendMessage: async () => {
    sends++;
  },
};
const attachments = createAttachments(tau, true);
const sandbox = createAttachments(tau, false);
async function isolatedChecks(): Promise<void> {
  await mkdir(project.workingDirectory, { recursive: true, mode: 0o700 });
  const path = join(project.workingDirectory, 'synthetic.txt');
  await writeFile(path, 'Synthetic café 東京 🙂', { mode: 0o600 });
  const spaced = join(project.workingDirectory, 'synthetic space.txt');
  await writeFile(spaced, 'Synthetic space', { mode: 0o600 });
  assert.equal(
    (await selectedAttachmentFiles(true, [spaced], []))[0]?.size,
    15,
  );
  const files = await selectedAttachmentFiles(true, [path], []);
  await intakeAttachments(controller, files);
  assert.equal(attachments.view.value.files.length, 1);
  assert.equal(controller.draft, '');
  assert.equal(
    attachments.view.value.canSend,
    true,
    'Attachment-only compose is sendable',
  );
  const fields = {
    target: attachmentTarget(controller),
    owner: controller.key,
    text: '',
    attachmentRevision: attachmentDraftRevision(controller),
  };
  assert.equal(attachments.validateSend(fields), true);
  assert.equal(sandbox.validateSend(fields), false);
  assert.equal(
    revalidateAttachmentSend(tau, true, { ...fields, owner: second.key }),
    false,
  );
  assert.equal(
    revalidateAttachmentSend(tau, true, {
      ...fields,
      target: attachmentTarget(second),
    }),
    false,
  );
  assert.equal(
    revalidateAttachmentSend(tau, true, { ...fields, text: 'stale' }),
    false,
  );
  const file = controller.attachments[0]!;
  const preview = await previewAttachment(file);
  assert.equal(preview.kind, 'text');
  assert.equal(preview.text, 'Synthetic café 東京 🙂');
  await writeFile(path, 'Changed after intake');
  assert.equal((await previewAttachment(file)).text, 'Synthetic café 東京 🙂');
  file.blob = new Blob(['Changed private snapshot']);
  assert.equal(
    attachments.validateSend(fields),
    false,
    'Blob replacement invalidates Send',
  );
  file.blob = new Blob(['Synthetic café 東京 🙂']);
  const snapshot = attachmentDraftProjection(controller);
  assert.equal(snapshot.files[0]!.id, file.id);
  assert(!JSON.stringify(snapshot).includes('base64'));

  await attachments.dispatch({
    type: 'attachments',
    target: attachmentTarget(second),
    op: 'remove',
    id: file.id,
  });
  assert.equal(
    controller.attachments.length,
    1,
    'Stale target cannot remove files',
  );
  await attachments.dispatch({
    type: 'attachments',
    target: attachmentTarget(controller),
    op: 'preview',
    id: file.id,
  });
  assert.equal(attachments.view.value.preview?.id, file.id);
  selected.value = second;
  selected.value = controller;
  assert.equal(
    attachments.view.value.preview,
    null,
    'Navigation dismisses preview rather than reopening it',
  );

  const send = beginAttachmentSend(controller);
  settleAttachmentSend(controller, send.id, 'unknown');
  const review = controller.attachmentReviews[0]!;
  assert.equal(attachments.view.value.reviews[0]!.uncertain, true);
  await attachments.dispatch({
    type: 'attachments',
    target: attachmentTarget(controller),
    op: 'restore',
    id: review.id,
  });
  assert.equal(controller.attachments.length, 1);
  controller.attachmentRetry = 'prompt';
  controller.attachmentError = 'Synthetic failed transfer';
  await attachments.dispatch({
    type: 'attachments',
    target: attachmentTarget(controller),
    op: 'retry',
    revision: 'stale',
  });
  assert.equal(sends, 0);
  await attachments.dispatch({
    type: 'attachments',
    target: attachmentTarget(controller),
    op: 'retry',
    revision: attachments.view.value.revision,
  });
  assert.equal(sends, 1, 'Only the synthetic send spy was called');
  await attachments.dispatch({
    type: 'attachments',
    target: attachmentTarget(controller),
    op: 'remove',
    id: controller.attachments[0]!.id,
  });
  assert.equal(controller.attachments.length, 0);

  const isolatedOutside = join(root, 'outside.txt');
  await writeFile(isolatedOutside, 'Synthetic outside');
  await symlink(isolatedOutside, join(project.workingDirectory, 'symlink.txt'));
  await link(isolatedOutside, join(project.workingDirectory, 'hardlink.txt'));
  await symlink(root, join(project.workingDirectory, 'directory-link'));
  for (const denied of [
    isolatedOutside,
    join(project.workingDirectory, 'symlink.txt'),
    join(project.workingDirectory, 'hardlink.txt'),
    join(project.workingDirectory, 'directory-link/outside.txt'),
    project.workingDirectory,
  ])
    await assert.rejects(selectedAttachmentFiles(true, [denied], []));
  await assert.rejects(selectedAttachmentFiles(false, [path], []));
  await mkdir(join(project.workingDirectory, 'unsafe'));
  const unsafe = join(project.workingDirectory, 'unsafe/file.txt');
  await writeFile(unsafe, 'Synthetic unsafe directory', { mode: 0o600 });
  await chmod(join(project.workingDirectory, 'unsafe'), 0o777);
  await assert.rejects(selectedAttachmentFiles(true, [unsafe], []));
  await chmod(join(project.workingDirectory, 'unsafe'), 0o755);
  await writeFile(join(project.workingDirectory, '.env'), 'Synthetic only');
  await assert.rejects(
    selectedAttachmentFiles(true, [join(project.workingDirectory, '.env')], []),
  );
  await assert.rejects(
    selectedAttachmentFiles(
      true,
      [join(project.workingDirectory, 'x'.repeat(4096))],
      [],
    ),
  );
  await assert.rejects(
    selectedAttachmentFiles(
      true,
      Array.from({ length: 9 }, () => path),
      [],
    ),
  );
  assert.throws(() =>
    pastedAttachmentFiles(
      [{ name: 'bad.png', mime: 'image/svg+xml', base64: 'YQ==' }],
      [],
    ),
  );
  assert.throws(() =>
    pastedAttachmentFiles(
      [{ name: 'bad.png', mime: 'image/png', base64: 'invalid!' }],
      [],
    ),
  );
  for (const base64 of ['YQ=', 'YR==', '====', ''])
    assert.throws(() =>
      pastedAttachmentFiles(
        [{ name: 'bad.png', mime: 'image/png', base64 }],
        [],
      ),
    );
  assert.throws(() =>
    pastedAttachmentFiles(
      [{ name: 'synthetic.png', mime: 'image/png', base64: 'YQ==' }],
      [{ id: 'synthetic', name: 'invalid', size: Number.NaN }],
    ),
  );
  const png = {
    name: 'synthetic.png',
    mime: 'image/png',
    base64:
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6iX0AAAAASUVORK5CYII=',
  };
  await sandbox.dispatch({
    type: 'attachments',
    target: attachmentTarget(controller),
    op: 'paste',
    pasted: [png],
  });
  assert.equal(controller.attachments.length, 1);
  assert.equal(
    sandbox.view.value.canSend,
    false,
    'Browser clipboard bytes cannot be sent',
  );
  assert.equal(sandbox.view.value.files[0]!.pending, false);
  assert(
    (await previewAttachment(controller.attachments[0]!)).dataUrl.startsWith(
      'data:image/png;base64,',
    ),
  );

  await attachments.dispatch({
    type: 'attachments',
    target: attachmentTarget(controller),
    op: 'remove',
    id: controller.attachments[0]!.id,
  });
  assert.equal(attachmentDraftLimits.maxRecoveryDrafts, 130);
  controller.attachmentReviews = Array.from({ length: 130 }, (_, index) => ({
    id: `capacity-review-${index}`,
    draft: '',
    files: [file],
    uncertain: true,
  }));
  const fullRecovery = attachmentDraftProjection(controller);
  assert.equal(attachmentRecoveryCapacity(controller), false);
  assert.equal(attachments.view.value.canAttach, false);
  // Typed dispatch must reject intake even when the caller ignores the UI.
  await attachments.dispatch({
    type: 'attachments',
    target: attachmentTarget(controller),
    owner: controller.key,
    op: 'add',
    paths: [path],
  });
  await attachments.dispatch({
    type: 'attachments',
    target: attachmentTarget(controller),
    owner: controller.key,
    op: 'paste',
    pasted: [png],
  });
  assert.deepEqual(attachmentDraftProjection(controller), fullRecovery);
  assert.equal(attachments.view.value.reading, false);
  controller.attachmentRetry = 'prompt';
  await attachments.dispatch({
    type: 'attachments',
    target: attachmentTarget(controller),
    op: 'retry',
    revision: attachments.view.value.revision,
  });
  assert.equal(sends, 1, 'Full recovery cannot retry attachment sends');
  controller.attachmentRetry = undefined;
  controller.draft = 'Standalone synthetic text';
  assert.equal(attachments.view.value.canSend, true);
  assert.equal(
    attachments.validateSend({
      target: attachmentTarget(controller),
      owner: controller.key,
      text: controller.draft,
      attachmentRevision: attachmentDraftRevision(controller),
    }),
    true,
    'Full attachment recovery does not block standalone text',
  );
  controller.draft = '';
  await attachments.dispatch({
    type: 'attachments',
    target: attachmentTarget(controller),
    op: 'restore',
    id: controller.attachmentReviews[0]!.id,
  });
  assert.equal(controller.attachmentReviews.length, 129);
  assert.equal(controller.attachments[0], file);
  assert.equal(attachments.view.value.canSend, true);
  const restoredSend = beginAttachmentSend(controller);
  assert.equal(attachmentRecoveryCapacity(controller), false);
  settleAttachmentSend(controller, restoredSend.id, 'unknown');
  assert.equal(controller.attachmentReviews.length, 130);
  assert.equal(controller.attachments.length, 0);

  const displaced = controller.attachmentReviews[0]!;
  await attachments.dispatch({
    type: 'attachments',
    target: attachmentTarget(controller),
    op: 'discard',
    id: displaced.id,
  });
  const filling = attachments.dispatch({
    type: 'attachments',
    target: attachmentTarget(controller),
    op: 'add',
    paths: [path],
  });
  assert.equal(attachments.view.value.reading, true);
  controller.attachmentReviews.push(displaced);
  const filledDuringRead = attachmentDraftProjection(controller);
  await filling;
  assert.deepEqual(
    attachmentDraftProjection(controller),
    filledDuringRead,
    'Late file selection cannot bypass a newly full recovery budget',
  );
  assert.equal(attachments.view.value.reading, false);
  controller.attachmentReviews = [];

  const pending = attachments.dispatch({
    type: 'attachments',
    target: attachmentTarget(controller),
    op: 'add',
    paths: [path],
  });
  assert.equal(attachments.view.value.reading, true);
  selected.value = second;
  await pending;
  assert.equal(
    controller.attachments.length,
    0,
    'Late selected-file reads cannot enter a previous draft',
  );
  assert.equal(
    second.attachments.length,
    0,
    'Late selected-file reads cannot reroute',
  );
}

try {
  // The isolated broker pins files using Linux descriptors. Exercise the
  // production native bridge below on every host, including macOS.
  if (process.platform === 'linux') await isolatedChecks();
  else console.log('Isolated attachment snapshots require Linux.');
  process.env.TAU_GPUI_RUNTIME = 'app';
  delete process.env.TAU_GPUI_TEST_ROOT;
  selected.value = controller;
  controller.attachmentError = '';
  const outside = '/Users/synthetic/Downloads/outside space.bin';
  const empty = '/Users/synthetic/Downloads/empty';
  let nativeCalls = 0;
  nativeRead = async (args): Promise<unknown> => {
    nativeCalls++;
    assert([outside, empty].includes(String(args.path)));
    assert.equal(args.limit, 16 * 1024 ** 2);
    const bytes =
      args.path === empty ? Buffer.alloc(0) : Buffer.from([0, 255, 128]);
    return { size: bytes.length, base64: bytes.toString('base64') };
  };
  const production = createAttachments(tau, true);
  try {
    assert.equal(production.view.value.canAttach, true);
    await production.dispatch({
      type: 'attachments',
      op: 'add',
      target: attachmentTarget(controller),
      revision: production.view.value.revision,
      paths: [outside, empty],
    });
    assert.equal(nativeCalls, 2);
    assert.deepEqual(
      controller.attachments.map((item) => [item.name, item.size]),
      [
        ['outside space.bin', 3],
        ['empty', 0],
      ],
    );
    assert.deepEqual(
      new Uint8Array(await controller.attachments[0]!.blob!.arrayBuffer()),
      new Uint8Array([0, 255, 128]),
    );
    assert.equal(production.view.value.canSend, true);
    assert.equal(sandbox.view.value.canSend, false);
    const send = {
      target: attachmentTarget(controller),
      owner: controller.key,
      text: controller.draft,
      attachmentRevision: production.view.value.revision,
    };
    assert.equal(production.validateSend(send), true);
    assert.equal(
      production.validateSend({ ...send, attachmentRevision: 'stale' }),
      false,
    );
    const remoteTau = {
      ...tau,
      activeProject: computed(() => ({
        ...project,
        connectionString: 'user@remote',
        workingDirectory: '/remote/project',
      })),
    };
    const remote = createAttachments(remoteTau, true);
    assert.equal(
      remote.validateSend(send),
      true,
      'SSH uses the same verified Pi transfer',
    );
    remote.dispose();
    const calls = nativeCalls;
    await production.dispatch({
      type: 'attachments',
      op: 'add',
      target: send.target,
      revision: 'stale',
      paths: [outside],
    });
    assert.equal(
      nativeCalls,
      calls,
      'Stale native selections never open files',
    );
    await assert.rejects(selectedAttachmentFiles(false, [outside], []));
    await assert.rejects(selectedAttachmentFiles(true, ['/a/../b'], []));
    nativeRead = async (): Promise<unknown> => ({ size: 1, base64: '====' });
    await assert.rejects(selectedAttachmentFiles(true, [outside], []));
    nativeRead = async (): Promise<unknown> => ({
      size: 16 * 1024 ** 2 + 1,
      base64: '',
    });
    await assert.rejects(selectedAttachmentFiles(true, [outside], []));
    controller.attachments = [];
    controller.attachmentError = '';
    let resolveRead!: (value: unknown) => void;
    nativeRead = (): Promise<unknown> =>
      new Promise((resolve) => {
        resolveRead = resolve;
      });
    const late = production.dispatch({
      type: 'attachments',
      op: 'add',
      target: send.target,
      paths: [outside],
    });
    assert.equal(production.view.value.reading, true);
    assert.equal(
      production.validateSend(send),
      false,
      'Native input blocks submission',
    );
    selected.value = second;
    resolveRead({ size: 0, base64: '' });
    await late;
    assert.equal(controller.attachments.length, 0);
    assert.equal(second.attachments.length, 0);
    selected.value = controller;
    const changed = production.dispatch({
      type: 'attachments',
      op: 'add',
      target: attachmentTarget(controller),
      paths: [outside],
    });
    controller.attachments = [
      { id: 'new', name: 'new', size: 0, blob: new Blob([]) },
    ];
    resolveRead({ size: 0, base64: '' });
    await changed;
    assert.equal(
      controller.attachments[0]!.id,
      'new',
      'Late native input preserves newer selection',
    );
    assert.match(controller.attachmentError, /selection changed/);
  } finally {
    production.dispose();
  }
} finally {
  attachments.dispose();
  sandbox.dispose();
  if (originalRuntime === undefined) delete process.env.TAU_GPUI_RUNTIME;
  else process.env.TAU_GPUI_RUNTIME = originalRuntime;
  if (originalRoot === undefined) delete process.env.TAU_GPUI_TEST_ROOT;
  else process.env.TAU_GPUI_TEST_ROOT = originalRoot;
  await rm(root, { recursive: true, force: true });
}
console.log(
  'ok attachment intake, scoped files, stale owners, private preview, recovery projection and send validation',
);
