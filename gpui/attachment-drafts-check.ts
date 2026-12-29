import assert from 'node:assert/strict';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createController,
  createPhantomSession,
  nextControllerKey,
  state,
  type ProjectSummary,
  type SessionController,
} from '../src/composables/state';
import {
  AttachmentDraftStore,
  getAttachmentDraftStore,
  flushAttachmentDrafts,
  observeAttachmentDrafts,
  type DraftIdentity,
  type StoredAttachmentRecord,
} from '../src/lib/attachment-store';
import {
  beginAttachmentSend,
  discardAttachmentReview,
  restoreAttachmentReview,
} from '../src/lib/attachments';
import { installNativeTransport } from '../src/lib/native-transport';
import { afterChanges } from '../src/lib/observation';

import {
  attachmentDraftLimits,
  GpuiAttachmentStorage,
  openAttachmentDrafts,
} from './attachment-drafts';
import recoverAttachments from './attachment-recovery';
import { attachmentRecoveryCapacity } from './attachments';
import { captureDrafts } from './drafts';

// Bun-only synthetic storage checks. No GUI, Pi, transport, project code or bytes
// from existing profiles. Run explicitly: bun gpui/attachment-drafts-check.ts.
const snapshotName = 'gpui-attachment-drafts-v1.json';

function setup(): {
  project: ProjectSummary;
  controller: SessionController;
  identity: DraftIdentity;
} {
  state.controllers = [];
  state.ephemeralSessions = [];
  state.workspace = {
    activeProjectPath: '/synthetic/project',
    piPath: null,
    projects: [
      {
        path: '/synthetic/project',
        name: 'Synthetic',
        workingDirectory: '/synthetic/project',
        collapsed: false,
        selected: true,
        sessions: [
          {
            id: 'saved',
            path: '/synthetic/saved.jsonl',
            title: 'Synthetic',
            lastActive: 'now',
            lastUserMessageAt: 0,
            sortAt: 0,
            archived: false,
            selected: true,
          },
        ],
      },
    ],
  };
  const project = state.workspace.projects[0]!;
  const controller = createController(
    project,
    project.sessions[0]!,
    nextControllerKey(),
  );
  state.activeControllerKey = controller.key;
  return {
    project,
    controller,
    identity: {
      projectPath: project.path,
      connectionString: '',
      workingDirectory: project.workingDirectory,
      sessionId: controller.sessionId,
      sessionPath: controller.sessionPath,
      phantom: false,
    },
  };
}

async function fixture(
  run: (
    root: string,
    open: () => Promise<GpuiAttachmentStorage>,
  ) => Promise<void>,
): Promise<void> {
  const previous = {
    root: process.env.TAU_GPUI_TEST_ROOT,
    runtime: process.env.TAU_GPUI_RUNTIME,
  };
  const root = await realpath(
    await mkdtemp(join(tmpdir(), 'tau-gpui-real-pi-')),
  );
  const stores: GpuiAttachmentStorage[] = [];
  try {
    await chmod(root, 0o700);
    await mkdir(join(root, 'workspace'), { mode: 0o700 });
    await mkdir(join(root, 'workspace', 'tau'), { mode: 0o700 });
    process.env.TAU_GPUI_TEST_ROOT = root;
    process.env.TAU_GPUI_RUNTIME = 'isolated';
    await run(root, async () => {
      const store = await GpuiAttachmentStorage.open();
      stores.push(store);
      return store;
    });
  } finally {
    await Promise.allSettled(stores.map((store) => store.close()));
    if (previous.root === undefined) delete process.env.TAU_GPUI_TEST_ROOT;
    else process.env.TAU_GPUI_TEST_ROOT = previous.root;
    if (previous.runtime === undefined) delete process.env.TAU_GPUI_RUNTIME;
    else process.env.TAU_GPUI_RUNTIME = previous.runtime;
    await rm(root, { recursive: true, force: true });
  }
}

function attach(
  controller: SessionController,
  value = 'synthetic bytes',
): void {
  const blob = new Blob([value], { type: 'text/plain' });
  controller.draft = 'synthetic unsent text';
  controller.attachments = [
    { id: crypto.randomUUID(), name: 'synthetic.txt', size: blob.size, blob },
  ];
}

async function roundTrip(): Promise<void> {
  await fixture(async (root, open) => {
    const { controller, identity } = setup();
    const storage = await open();
    const store = new AttachmentDraftStore(storage);
    attach(controller, 'synthetic Unicode: Ω\u0000\n');
    controller.attachmentSend = {
      id: crypto.randomUUID(),
      draft: 'synthetic uncertain submission',
      dispatched: true,
      files: [
        {
          id: crypto.randomUUID(),
          name: 'pending.txt',
          size: 7,
          blob: new Blob(['pending']),
        },
      ],
    };
    controller.attachmentReviews = [
      {
        id: crypto.randomUUID(),
        draft: 'synthetic failed review',
        files: [],
        uncertain: false,
      },
    ];
    await store.save(controller, identity);
    await store.flush();
    assert.equal(
      (await lstat(join(root, 'workspace', 'tau', snapshotName))).mode & 0o777,
      0o600,
    );
    const [record] = await storage.read();
    assert(record);
    const key = record.composer.files[0]!.blobKey!;
    const returned = await storage.bytes(key);
    new Uint8Array(returned!)[0] = 0;
    assert.notEqual(
      new Uint8Array((await storage.bytes(key))!)[0],
      0,
      'Returned bytes must not alias the cache',
    );
    record.composer.draft = 'must not mutate cache';
    assert.equal(
      (await storage.read())[0]!.composer.draft,
      'synthetic unsent text',
    );
    await storage.close();

    const reopenedStorage = await open();
    const reopened = new AttachmentDraftStore(reopenedStorage);
    const [recovered] = await reopened.restore();
    assert(recovered);
    assert.equal(recovered.composer.draft, 'synthetic unsent text');
    assert.equal(
      await recovered.composer.files[0]!.blob!.text(),
      'synthetic Unicode: Ω\u0000\n',
    );
    assert.equal(recovered.reviews.length, 2);
    assert.equal(recovered.reviews[1]!.uncertain, true);
    assert.equal(recovered.reviews[1]!.dispatched, undefined);
    assert.equal(controller.queueSubmissions.length, 0);

    // Adopt the persisted owner before observation; never replay an old send.
    const fresh = setup().controller;
    reopened.adopt(fresh, recovered.record.id);
    fresh.draft = recovered.composer.draft;
    fresh.attachments = recovered.composer.files;
    fresh.attachmentReviews = recovered.reviews;
    await reopened.save(fresh, identity);
    assert.equal((await reopenedStorage.read()).length, 1);
    assert.equal((await reopenedStorage.read())[0]!.send, undefined);
    await reopenedStorage.close();
    const third = new AttachmentDraftStore(await open());
    assert.equal(
      (await third.restore())[0]!.reviews.length,
      2,
      'Review recovery is idempotent',
    );
  });
}

async function ownershipAndBounds(): Promise<void> {
  await fixture(async (_root, open) => {
    const { controller, project, identity } = setup();
    const storage = await open();
    const store = new AttachmentDraftStore(storage);
    attach(controller);
    await store.save(controller, identity);
    const original = (await storage.read())[0]!;
    const originalBytes = await readSnapshot(storage, original);
    const foreign = structuredClone(original);
    foreign.identity.connectionString = 'synthetic-other-host';
    await assert.rejects(storage.commit(original.id, foreign, originalBytes));
    assert.equal((await storage.read())[0]!.identity.connectionString, '');

    const otherOwner = crypto.randomUUID();
    const stolen = structuredClone(original);
    stolen.id = otherOwner;
    await assert.rejects(storage.commit(otherOwner, stolen, originalBytes));
    const malformed = structuredClone(original);
    malformed.composer.files[0]!.size++;
    await assert.rejects(storage.commit(original.id, malformed, originalBytes));
    const oversized = structuredClone(original);
    oversized.composer.draft = 'x'.repeat(1024 ** 2 + 1);
    await assert.rejects(storage.commit(original.id, oversized, originalBytes));
    await assert.rejects(
      storage.commit(
        original.id,
        original,
        new Map([
          [
            'oversized',
            new ArrayBuffer(attachmentDraftLimits.maxFileBytes + 1),
          ],
        ]),
      ),
    );

    const target = createController(
      project,
      project.sessions[0]!,
      nextControllerKey(),
    );
    attach(target, 'synthetic replaced bytes');
    await store.save(target, identity);
    assert.equal((await storage.read()).length, 2);
    await store.transfer(controller, target);
    target.attachments = controller.attachments;
    await store.save(target, identity);
    assert.equal(
      (await storage.read()).length,
      1,
      'Transfer removes only the superseded owner',
    );
    await store.removeProject(
      project.path,
      'different synthetic host',
      project.workingDirectory,
    );
    assert.equal((await storage.read()).length, 1);
    await store.removeProject(project.path, '', project.workingDirectory);
    assert.equal((await storage.read()).length, 0);
    assert.equal(
      await storage.bytes(original.composer.files[0]!.blobKey!),
      undefined,
    );
  });
}

async function readSnapshot(
  storage: GpuiAttachmentStorage,
  record: StoredAttachmentRecord,
): Promise<Map<string, ArrayBuffer>> {
  const result = new Map<string, ArrayBuffer>();
  for (const draft of [
    record.composer,
    ...record.reviews,
    ...(record.send ? [record.send] : []),
  ]) {
    for (const file of draft.files) {
      if (file.blobKey)
        result.set(file.blobKey, (await storage.bytes(file.blobKey))!);
    }
  }
  return result;
}

async function corruption(): Promise<void> {
  for (const mutate of [
    (): string => '{',
    (raw: Record<string, unknown>): string =>
      JSON.stringify({ ...raw, version: 2 }),
    (raw: Record<string, unknown>): string =>
      JSON.stringify({ ...raw, scope: 'different synthetic profile' }),
    (raw: Record<string, unknown>): string =>
      JSON.stringify({ ...raw, records: [null] }),
    (raw: Record<string, unknown>): string =>
      JSON.stringify({ ...raw, bytes: [['invalid', '!!!']] }),
  ]) {
    await fixture(async (root, open) => {
      const storage = await open();
      const store = new AttachmentDraftStore(storage);
      const { controller, identity } = setup();
      attach(controller);
      await store.save(controller, identity);
      const path = join(root, 'workspace', 'tau', snapshotName);
      const raw = JSON.parse(await readFile(path, 'utf8')) as Record<
        string,
        unknown
      >;
      const invalid = mutate(raw);
      await writeFile(path, invalid, { mode: 0o600 });
      await assert.rejects(store.restore());
      await assert.rejects(store.save(controller, identity));
      assert.equal(
        await readFile(path, 'utf8'),
        invalid,
        'Corrupt work must never be overwritten',
      );
      await storage.close();
      await assert.rejects(open());
    });
  }
}

async function unsafeFiles(): Promise<void> {
  await fixture(async (root, open) => {
    const storage = await open();
    const outside = join(root, 'synthetic-outside');
    await writeFile(outside, 'synthetic sentinel', { mode: 0o600 });
    await symlink(outside, join(root, 'workspace', 'tau', snapshotName));
    await assert.rejects(storage.read());
    await assert.rejects(
      storage.commit(crypto.randomUUID(), undefined, new Map()),
    );
    assert.equal(await readFile(outside, 'utf8'), 'synthetic sentinel');
  });
  await fixture(async (root, open) => {
    const storage = await open();
    await mkdir(join(root, 'synthetic-outside'), { mode: 0o700 });
    await rename(
      join(root, 'workspace', 'tau'),
      join(root, 'workspace', 'tau-moved'),
    );
    await symlink(
      join(root, 'synthetic-outside'),
      join(root, 'workspace', 'tau'),
    );
    await assert.rejects(storage.read());
    await assert.rejects(
      storage.commit(crypto.randomUUID(), undefined, new Map()),
    );
  });
  await fixture(async (root, open) => {
    await chmod(join(root, 'workspace', 'tau'), 0o755);
    await assert.rejects(open());
  });
  await fixture(async (_root, open) => {
    delete process.env.TAU_GPUI_TEST_ROOT;
    await assert.rejects(open());
  });
}

async function observeAndFlush(): Promise<void> {
  await fixture(async (_root, open) => {
    const { controller, identity } = setup();
    const installed = await openAttachmentDrafts();
    try {
      assert.equal(
        getAttachmentDraftStore(),
        installed.store,
        'The installed native store must be used for recovery',
      );
      attach(controller);
      observeAttachmentDrafts(
        () => state.controllers,
        (item) => (item === controller ? identity : undefined),
      );
      await afterChanges();
      await flushAttachmentDrafts(controller);
      controller.draft = 'synthetic last edit before host shutdown';
      // stop captures synchronously even before the next watcher flush.
      await installed.stop();
      const storage = await open();
      assert.equal(
        (await storage.read())[0]!.composer.draft,
        'synthetic last edit before host shutdown',
      );
      await assert.rejects(
        storage.commit(
          crypto.randomUUID(),
          undefined,
          new Map([
            [
              'oversized',
              new ArrayBuffer(attachmentDraftLimits.maxFileBytes + 1),
            ],
          ]),
        ),
      );
      await storage.close();
      await assert.rejects(
        storage.read(),
        'Closed adapters must reject stale work',
      );
    } finally {
      await installed.stop();
    }
  });
}

async function recoverInterrupted(): Promise<void> {
  await fixture(async (root) => {
    const { controller } = setup();
    const live = await recoverAttachments([]);
    attach(controller);
    const submission = beginAttachmentSend(controller, 'followUp');
    controller.queueSubmissions.push({
      id: 'queued',
      attachmentId: submission.id,
      kind: 'followUp',
      text: submission.draft,
      draft: submission.draft,
      version: 0,
      baselineCount: 0,
    });
    // This is the shared delivery pre-dispatch barrier, before any wire work.
    await flushAttachmentDrafts(controller);
    const raw = JSON.parse(
      await readFile(join(root, 'workspace', 'tau', snapshotName), 'utf8'),
    ) as { records: StoredAttachmentRecord[] };
    assert.equal(raw.records[0]?.send?.uncertain, true);
    controller.draft = 'newer edit';
    const journal = captureDrafts();
    await live.stop();
    const fresh = setup().controller;
    const recovered = await recoverAttachments(journal);
    assert.equal(fresh.draft, 'newer edit');
    assert.equal(fresh.attachmentSend, undefined);
    assert.equal(fresh.queueSubmissions.length, 0);
    assert.equal(fresh.queueFailedDrafts.length, 0);
    assert.equal(fresh.attachmentReviews.length, 1);
    assert.equal(fresh.attachmentReviews[0]?.uncertain, true);
    assert.equal(
      await fresh.attachmentReviews[0]?.files[0]?.blob?.text(),
      'synthetic bytes',
    );
    await recovered.stop();
    const again = setup().controller;
    const restarted = await recoverAttachments(journal);
    assert.equal(again.attachmentReviews.length, 1);
    assert.equal(again.queueFailedDrafts.length, 0);
    await restarted.stop();
  });
}

async function recoverAtCapacity(): Promise<void> {
  for (const scenario of [
    { reviews: 128, send: true, composer: true, conflict: true },
    { reviews: 128, send: true, composer: true, conflict: false },
    { reviews: 129, send: true, composer: false, conflict: false },
    { reviews: 130, send: false, composer: false, conflict: false },
    { reviews: 129, send: false, composer: true, conflict: false },
  ]) {
    await fixture(async (root, open) => {
      const { controller, identity } = setup();
      const storage = await open();
      const store = new AttachmentDraftStore(storage);
      controller.attachmentReviews = Array.from(
        { length: scenario.reviews },
        (_, index) => ({
          id: crypto.randomUUID(),
          draft: `synthetic historical review ${index}`,
          files: [],
        }),
      );
      const historical = controller.attachmentReviews.map(
        (review) => review.id,
      );
      if (scenario.send) {
        attach(controller, 'synthetic send bytes');
        beginAttachmentSend(controller);
      }
      if (scenario.composer) {
        attach(controller, 'synthetic composer bytes');
        controller.draft = 'synthetic composer text';
      }
      await store.save(controller, identity);
      const composerUncertain = scenario.reviews === 129 && scenario.composer;
      if (composerUncertain) {
        const [record] = await storage.read();
        assert(record);
        record.composer.uncertain = true;
        await storage.commit(
          record.id,
          record,
          await readSnapshot(storage, record),
        );
      }
      const journal = captureDrafts();
      if (scenario.conflict) journal[0]!.draft = 'synthetic newer journal';
      await storage.close();

      let expected = scenario.reviews + Number(scenario.send);
      let reviewIds: string[] | undefined;
      for (let launch = 0; launch < 3; launch++) {
        // Also consume the last composer reserve after an initially compatible
        // recovery. This must not move the overflow cliff to the next launch.
        if (scenario.composer && (scenario.conflict || launch > 0))
          journal[0]!.draft = 'synthetic newer journal';
        if (
          scenario.composer &&
          (scenario.conflict || composerUncertain || launch > 0)
        )
          expected = scenario.reviews + Number(scenario.send) + 1;
        const fresh = setup().controller;
        const recovered = await recoverAttachments(journal);
        try {
          assert.equal(fresh.attachmentReviews.length, expected);
          assert.equal(fresh.attachmentSend, undefined);
          assert.equal(fresh.queueSubmissions.length, 0);
          assert.equal(fresh.queueFailedDrafts.length, 0);
          for (const id of historical)
            assert(fresh.attachmentReviews.some((review) => review.id === id));
          const drafts = [
            ...fresh.attachmentReviews,
            { files: fresh.attachments },
          ];
          const contents = await Promise.all(
            drafts.flatMap((draft) =>
              draft.files.map((file) => file.blob!.text()),
            ),
          );
          assert.deepEqual(
            contents.sort(),
            [
              ...(scenario.composer ? ['synthetic composer bytes'] : []),
              ...(scenario.send ? ['synthetic send bytes'] : []),
            ].sort(),
          );
          for (const review of fresh.attachmentReviews.filter(
            (review) => !historical.includes(review.id),
          ))
            assert.equal(review.uncertain, true);
          if (reviewIds)
            assert.deepEqual(
              fresh.attachmentReviews.map((review) => review.id),
              reviewIds,
            );
          if (expected === attachmentDraftLimits.maxRecoveryDrafts) {
            reviewIds = fresh.attachmentReviews.map((review) => review.id);
            assert.equal(fresh.attachments.length, 0);
            assert.equal(attachmentRecoveryCapacity(fresh), false);
          }
        } finally {
          await recovered.stop();
        }
      }

      // A bypass of UI admission must fail before replacing the committed file.
      const full = await open();
      const [record] = await full.read();
      assert(record);
      const path = join(root, 'workspace', 'tau', snapshotName);
      const checkpoint = await readFile(path, 'utf8');
      const bytes = await readSnapshot(full, record);
      for (const extra of ['review', 'send', 'composer']) {
        const invalid = structuredClone(record);
        const draft = { id: crypto.randomUUID(), draft: '', files: [] };
        if (extra === 'review') invalid.reviews.push(draft);
        if (extra === 'send') invalid.send = draft;
        if (extra === 'composer')
          invalid.composer.files = [
            {
              id: crypto.randomUUID(),
              name: 'synthetic.txt',
              size: 0,
              type: '',
            },
          ];
        await assert.rejects(full.commit(record.id, invalid, bytes));
        assert.equal(await readFile(path, 'utf8'), checkpoint);
      }
      await full.close();

      // Only explicit review actions release capacity. Restoring a review
      // transfers its slot; admitting a new send still leaves a recoverable sum.
      const fresh = setup().controller;
      const recovered = await recoverAttachments(journal);
      try {
        fresh.draft = '';
        restoreAttachmentReview(fresh, 0);
        assert.equal(attachmentRecoveryCapacity(fresh), true);
        beginAttachmentSend(fresh);
        assert.equal(attachmentRecoveryCapacity(fresh), false);
        await flushAttachmentDrafts(fresh);
        discardAttachmentReview(fresh, 0);
        assert.equal(attachmentRecoveryCapacity(fresh), true);
        attach(fresh, 'synthetic newly admitted composer');
        await flushAttachmentDrafts(fresh);
      } finally {
        await recovered.stop();
      }
      const again = setup().controller;
      const restarted = await recoverAttachments([]);
      try {
        assert.equal(again.attachmentReviews.length, 129);
        assert.equal(again.attachments.length, 1);
        assert.equal(again.attachmentSend, undefined);
      } finally {
        await restarted.stop();
      }
    });
  }
}

async function recoverPhantoms(): Promise<void> {
  await fixture(async (_root, open) => {
    const { project } = setup();
    const live = await recoverAttachments([]);
    const key = nextControllerKey();
    const phantom = createPhantomSession(project.path, key);
    state.ephemeralSessions.push(phantom);
    const original = createController(project, phantom, key);
    attach(original);
    original.draft = 'phantom edit';
    state.activeControllerKey = original.key;
    const oldJournal = captureDrafts();
    await live.stop();
    const saved = setup().controller;
    const recovered = await recoverAttachments([]);
    assert.equal(state.activeControllerKey, saved.key);
    assert.equal(saved.attachments.length, 0);
    const recreated = state.controllers.find((item) => item.phantom)!;
    assert.notEqual(recreated.sessionId, original.sessionId);
    assert.equal(
      await recreated.attachments[0]?.blob?.text(),
      'synthetic bytes',
    );
    recreated.draft = 'phantom edit';
    state.activeControllerKey = recreated.key;
    const journal = captureDrafts();
    await recovered.stop();
    const storage = await open();
    const stored = await storage.read();
    assert.equal(stored.length, 1);
    assert.equal(stored[0]?.identity.sessionId, original.sessionId);
    assert.notEqual(stored[0]?.identity.sessionId, recreated.sessionId);
    assert.equal(
      journal.find((item) => item.phantom)?.session,
      original.sessionId,
    );
    await storage.close();
    let previousId = recreated.sessionId;
    for (let launch = 0; launch < 3; launch++) {
      setup();
      // The attachment observer committed adopted storage, but the old native
      // journal survived a crash before its next checkpoint on every launch.
      const restart = await recoverAttachments(oldJournal);
      assert.equal(state.controllers.length, 2);
      const active = state.controllers.find(
        (item) => item.key === state.activeControllerKey,
      )!;
      assert.equal(active.phantom, true);
      assert.notEqual(active.sessionId, previousId);
      assert.notEqual(active.sessionId, original.sessionId);
      previousId = active.sessionId;
      assert.equal(active.draft, 'phantom edit');
      assert.equal(active.attachments.length, 1);
      assert.equal(active.attachmentReviews.length, 0);
      assert.equal(captureDrafts()[0]?.session, original.sessionId);
      await restart.stop();
      const adopted = await open();
      const records = await adopted.read();
      assert.equal(records.length, 1);
      assert.equal(records[0]?.identity.sessionId, original.sessionId);
      await adopted.close();
    }
  });
}

async function recoverConflicts(): Promise<void> {
  await fixture(async (root) => {
    const { controller } = setup();
    const live = await recoverAttachments([]);
    attach(controller);
    const journal = captureDrafts();
    await live.stop();
    const path = join(root, 'workspace', 'tau', snapshotName);
    const checkpoint = await readFile(path, 'utf8');
    for (const mismatch of [
      'workingDirectory',
      'host',
      'session',
      'existing',
      'removed',
    ]) {
      const fresh = setup();
      if (mismatch === 'workingDirectory')
        fresh.project.workingDirectory = '/synthetic/other';
      if (mismatch === 'host') fresh.project.connectionString = 'other';
      if (mismatch === 'session')
        fresh.project.sessions[0]!.path = '/synthetic/other.jsonl';
      if (mismatch === 'existing') fresh.controller.draft = 'live edit';
      if (mismatch === 'removed') state.workspace!.projects = [];
      const before = JSON.stringify(state);
      await assert.rejects(recoverAttachments([{ ...journal[0]!, draft: '' }]));
      assert.equal(JSON.stringify(state), before);
      assert.equal(await readFile(path, 'utf8'), checkpoint);
    }
    const fresh = setup().controller;
    const recovered = await recoverAttachments([
      { ...journal[0]!, draft: 'newer native edit' },
    ]);
    assert.equal(fresh.draft, 'newer native edit');
    assert.equal(fresh.attachments.length, 0);
    assert.equal(fresh.attachmentReviews[0]?.draft, 'synthetic unsent text');
    await recovered.stop();
  });
  await fixture(async () => {
    const { controller } = setup();
    const live = await recoverAttachments([]);
    attach(controller);
    const journal = captureDrafts();
    await live.stop();
    setup().project.sessions = [];
    state.controllers = [];
    const recovered = await recoverAttachments(journal);
    const phantom = state.controllers[0]!;
    assert.equal(phantom.phantom, true);
    assert.equal(phantom.draft, '');
    assert.equal(phantom.attachments.length, 0);
    assert.equal(phantom.queueFailedDrafts.length, 0);
    assert.equal(phantom.attachmentReviews[0]?.uncertain, true);
    const reviewJournal = captureDrafts();
    assert.equal(reviewJournal[0]?.session, 'saved');
    assert.equal(reviewJournal[0]?.phantom, false);
    await recovered.stop();
    for (let launch = 0; launch < 3; launch++) {
      const fresh = setup();
      fresh.project.sessions[0]!.id = 'different';
      fresh.project.sessions[0]!.path = '/synthetic/different.jsonl';
      fresh.controller.sessionId = 'different';
      fresh.controller.sessionPath = '/synthetic/different.jsonl';
      const restarted = await recoverAttachments(reviewJournal);
      assert.equal(state.controllers.length, 2);
      assert.equal(fresh.controller.attachments.length, 0);
      assert.equal(fresh.controller.attachmentReviews.length, 0);
      const review = state.controllers.find((item) => item.phantom)!;
      assert.equal(review.draft, '');
      assert.equal(review.attachments.length, 0);
      assert.equal(review.attachmentReviews.length, 1);
      assert.equal(review.attachmentReviews[0]?.uncertain, true);
      assert.equal(captureDrafts()[0]?.session, 'saved');
      await restarted.stop();
    }
  });
}

async function productionBridge(): Promise<void> {
  const previous = process.env.TAU_GPUI_RUNTIME;
  process.env.TAU_GPUI_RUNTIME = 'app';
  let checkpoint: Buffer | undefined;
  let staged: Buffer[] = [];
  let token = '';
  let revision = '';
  let failAppend = false;
  let reads = 0;
  let writes = 0;
  const scope = JSON.stringify(['/synthetic/private/gpui', 1, 2]);
  installNativeTransport({
    listen: (): (() => void) => (): void => undefined,
    async invoke<T>(command: string, args = {}): Promise<T> {
      assert.equal(command, 'gpui_attachment_store');
      assert(Buffer.byteLength(JSON.stringify(args)) < 2 * 1024 ** 2);
      const request = args as Record<string, unknown>;
      let result: unknown;
      switch (request.op) {
        case 'read': {
          reads++;
          if (request.revision !== undefined)
            assert.equal(request.revision, revision);
          const offset = request.offset as number;
          result = {
            scope,
            revision,
            size: checkpoint?.length ?? 0,
            data:
              checkpoint
                ?.subarray(offset, offset + 1024 ** 2)
                .toString('base64') ?? '',
          };
          break;
        }
        case 'begin':
          assert.equal(token, '');
          token = crypto.randomUUID();
          staged = [];
          result = { token };
          break;
        case 'append':
          assert.equal(request.token, token);
          if (failAppend)
            throw new Error('private native diagnostic must not escape');
          staged.push(Buffer.from(request.data as string, 'base64'));
          result = {};
          break;
        case 'commit':
          assert.equal(request.token, token);
          assert.equal(request.revision, revision);
          checkpoint = Buffer.concat(staged);
          revision = crypto.randomUUID();
          token = '';
          writes++;
          result = {};
          break;
        case 'abort':
          assert.equal(request.token, token);
          token = '';
          staged = [];
          result = {};
          break;
        default:
          throw new Error('Unexpected storage operation');
      }
      return result as T;
    },
  });
  try {
    setup();
    // No files and no journal must not wait for Pi bootstrap at startup.
    const empty = await recoverAttachments([], async () =>
      assert.fail('empty store waited'),
    );
    assert(reads > 0);
    await empty.stop();

    const { controller, identity } = setup();
    const storage = await GpuiAttachmentStorage.openApp();
    const store = new AttachmentDraftStore(storage);
    const blob = new Blob([new Uint8Array(12 * 1024 ** 2)], {
      type: 'application/octet-stream',
    });
    controller.draft = 'production bounded checkpoint';
    controller.attachments = [0, 1].map(() => ({
      id: crypto.randomUUID(),
      name: 'synthetic.bin',
      size: blob.size,
      blob: new Blob([blob], { type: blob.type }),
    }));
    await store.save(controller, identity);
    await store.flush();
    assert(
      checkpoint && checkpoint.length > 32 * 1024 ** 2,
      'large snapshot must be chunked',
    );
    await storage.close();
    const saved = checkpoint;
    const restart = await GpuiAttachmentStorage.openApp();
    const restored = await new AttachmentDraftStore(restart).restore();
    assert.equal(restored[0]?.composer.files.length, 2);
    assert.equal(restored[0]?.composer.files[0]?.blob?.size, blob.size);
    await restart.close();

    failAppend = true;
    const failed = await GpuiAttachmentStorage.openApp();
    await assert.rejects(
      failed.commit(crypto.randomUUID(), undefined, new Map()),
      /Attachment recovery is blocked/,
    );
    assert.equal(checkpoint, saved);
    assert.equal(token, '');
    await failed.close();
    failAppend = false;

    // Attachment-only recovery waits for identity even without native text rows.
    setup();
    let settled = false;
    const recovered = await recoverAttachments([], async () => {
      settled = true;
    });
    assert(settled);
    assert.equal(state.controllers[0]?.attachments.length, 2);
    await recovered.stop();
    assert(writes > 0);

    checkpoint = Buffer.from('{broken');
    revision = crypto.randomUUID();
    const before = writes;
    await assert.rejects(recoverAttachments([]), /Attachment recovery blocked/);
    assert.equal(writes, before);
    checkpoint = Buffer.alloc(0);
    await assert.rejects(recoverAttachments([]), /Attachment recovery blocked/);
  } finally {
    if (previous === undefined) delete process.env.TAU_GPUI_RUNTIME;
    else process.env.TAU_GPUI_RUNTIME = previous;
  }
}

await productionBridge();

if (process.platform !== 'linux') {
  console.log(
    'Attachment storage checks require Linux descriptor-anchored filesystem access.',
  );
} else {
  try {
    await roundTrip();
    await ownershipAndBounds();
    await corruption();
    await unsafeFiles();
    await observeAndFlush();
    await recoverInterrupted();
    await recoverAtCapacity();
    await recoverPhantoms();
    await recoverConflicts();
    console.log(
      'Attachment draft checks passed (synthetic, no transport or GUI).',
    );
  } catch {
    // Never print contents, paths, raw filesystem errors or environment values.
    console.error('Attachment draft checks failed.');
    process.exitCode = 1;
  }
}
