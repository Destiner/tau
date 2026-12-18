import { realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

import type useTau from '../src/composables/useTau';
import type { AttachmentDraft } from '../src/lib/attachments';
import { startController } from '../src/lib/pi/runtime';
import { stageAttachments } from '../src/lib/pi/runtime/attachment-transfer';

const attachmentText = 'Tau synthetic attachment — café 東京 🙂\n'.repeat(9000);
const attachmentStatus = 'TAU_GPUI_ATTACHMENT_PROBE:';
const attempted = new WeakSet<object>();

// Fixture-only: real RPC events reach handleAttachmentFrame through the shared
// controller listener. Never synthesize acknowledgements or submit a user turn.
async function probe(tau: ReturnType<typeof useTau>): Promise<void> {
  if (
    process.env.TAU_GPUI_RUNTIME !== 'isolated' ||
    process.env.TAU_GPUI_LOOPBACK !== '1' ||
    process.env.GPUI_KIT_DRIVER !== 'stdin' ||
    process.env.TAU_GPUI_ATTACHMENT_PROBE !== '1'
  )
    return;

  const controller = tau.activeController.value;
  const project = tau.activeProject.value;
  const root = process.env.TAU_GPUI_TEST_ROOT;
  if (
    !root ||
    !isAbsolute(root) ||
    !controller ||
    !project ||
    project.connectionString !== 'tau-loopback' ||
    project.workingDirectory !== join(root, 'remote/project') ||
    !controller.phantom ||
    controller.sessionPath ||
    controller.messages.length ||
    controller.draft ||
    controller.attachments.length ||
    controller.attachmentSend ||
    controller.attachmentReviews.length ||
    attempted.has(controller)
  )
    return;
  attempted.add(controller);

  let phase = 'fixture';
  const abort = new AbortController();
  let submission: AttachmentDraft | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const selected = (): boolean =>
    tau.activeController.value === controller &&
    !controller.disposed &&
    !controller.runtimeDisconnected;
  try {
    if ((await realpath(root)) !== root) throw new Error('fixture');
    phase = 'runtime';
    if (!controller.ready && !controller.starting)
      await startController(controller, project);
    const deadline = performance.now() + 15000;
    while (
      selected() &&
      (!controller.ready || controller.starting || controller.syncing) &&
      performance.now() < deadline
    )
      await new Promise((resolve) => setTimeout(resolve, 25));
    if (
      !selected() ||
      !controller.ready ||
      controller.starting ||
      controller.syncing ||
      controller.generation <= 0 ||
      controller.draft ||
      controller.attachmentSend
    )
      throw new Error('runtime');

    phase = 'transfer';
    const blob = new Blob([attachmentText], { type: 'text/plain' });
    submission = {
      id: crypto.randomUUID(),
      draft: '',
      files: [
        {
          id: crypto.randomUUID(),
          name: 'synthetic-unicode.txt',
          size: blob.size,
          blob,
        },
      ],
    };
    controller.attachmentSend = submission;
    timer = setTimeout(() => abort.abort(), 30000);
    const suffix = await stageAttachments(controller, submission, abort.signal);
    phase = 'ownership';
    if (!selected() || controller.draft) throw new Error('ownership');
    controller.draft = `${attachmentStatus}${JSON.stringify({ ok: true, suffix })}`;
  } catch {
    if (selected() && !controller.draft)
      controller.draft = `${attachmentStatus}${JSON.stringify({ ok: false, phase })}`;
  } finally {
    clearTimeout(timer);
    abort.abort();
    if (submission && controller.attachmentSend?.id === submission.id)
      controller.attachmentSend = undefined;
  }
}

export { attachmentText, attachmentStatus };
export default probe;
