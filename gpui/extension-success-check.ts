import assert from 'node:assert/strict';

import {
  composerDraft,
  editorAnswer,
  editorPrefill,
  extensionSuccessCases,
  inputAnswer,
} from '../tests/support/pi-scenario/extension-success';

import type { Driver } from './driver';

export default async function checkExtensionSuccess(
  withWindow: (
    scenario: string,
    check: (driver: Driver) => Promise<void>,
  ) => Promise<void>,
): Promise<void> {
  await withWindow('extension-success', async ({ run, expect }) => {
    await expect('id:composer', { value: '', focused: true });
    await run(`type ${JSON.stringify(composerDraft)}`);

    for (const item of extensionSuccessCases) {
      await expect('id:composer', { value: composerDraft, focused: true });
      // Arrive while the user is typing, not after explicitly invoking a tool.
      await run('key f8');
      await expect('role:dialog', { label: item.title });
      await expect('id:question', { label: item.title });
      await expect('id:composer', null);
      const initial =
        item.method === 'input' || item.method === 'editor'
          ? 'id:extension-input'
          : item.method === 'confirm'
            ? 'role:button label:Confirm within=question'
            : item.key === 'empty-select'
              ? 'role:button label:Cancel within=question'
              : 'label:patch';
      await expect(initial, { focused: true, disabled: null });

      let draft: string | undefined;
      if (item.method === 'input') {
        await expect(initial, { value: '' });
        draft =
          item.key === 'input-empty'
            ? ''
            : item.key === 'input-dismiss'
              ? 'Unfinished extension answer'
              : inputAnswer;
        if (draft) await run(`type ${JSON.stringify(draft)}`);
        await expect(initial, { value: draft, focused: true });
      } else if (item.method === 'editor') {
        await expect(initial, { value: editorPrefill });
        // Select and reinsert to make the caret deterministic across platforms.
        await run('key secondary-a');
        await run(`type ${JSON.stringify(editorPrefill)}`);
        await run('key enter');
        await run('type Second line');
        await run('key shift-enter enter');
        await run(`type ${JSON.stringify('Last line  ')}`);
        draft = editorAnswer;
        await expect(initial, { value: draft, focused: true });
        if (item.key === 'editor-click') {
          // One driver insertion contains real newlines plus a literal \\n.
          await run('key secondary-a');
          await run(`type ${JSON.stringify(editorAnswer)}`);
          await expect(initial, { value: draft, focused: true });
        }
        await expect('id:question', { label: item.title });
      }

      // Palette dismissal restores the actual prompt control, not the hidden
      // composer; stale output must then leave that focus and exact draft alone.
      await run('key secondary-k');
      await expect('id:search', { focused: true });
      await run('key escape');
      await expect('id:palette', null);
      await expect(initial, { focused: true });
      await run('key f8');
      await expect('id:session-title', { label: `Ready ${item.key}` });
      await expect('id:question', { label: item.title });
      await expect('role:dialog label:"Stale Extension Must Not Appear"', null);
      await expect(initial, {
        focused: true,
        disabled: null,
        ...(draft !== undefined ? { value: draft } : {}),
      });

      switch (item.key) {
        case 'input-enter':
        case 'input-empty':
          await run('key enter');
          break;
        case 'input-click':
        case 'editor-click':
          await run('click role:button label:Submit within=question');
          break;
        case 'editor-secondary':
          await run('key secondary-enter');
          break;
        case 'editor-control':
          await run('key ctrl-enter');
          break;
        case 'select-keyboard':
          // A space from the interrupted composer must not choose patch.
          await run('key space');
          await expect('id:question', { label: item.title });
          await expect('label:patch', { focused: true });
          // Wrap both ways before making the canonical minor choice.
          await run('key up');
          await expect('label:major', { focused: true });
          await run('key down down');
          await expect('label:minor', { focused: true });
          await run('key enter');
          break;
        case 'select-click':
          await run('click label:major');
          break;
        case 'confirm-enter':
          await run('key space');
          await expect('id:question', { label: item.title });
          await expect('role:button label:Confirm within=question', {
            focused: true,
          });
          await run('key enter');
          break;
        case 'confirm-no':
          await run('key down');
          await expect('role:button label:No within=question', {
            focused: true,
          });
          await run('key enter');
          break;
        case 'confirm-shift':
          await run('key secondary-shift-enter');
          break;
        case 'confirm-click':
          await run('click role:button label:Confirm within=question');
          break;
        case 'empty-select':
          await expect('id:extension-options');
          assert.equal((await run('find label:patch')).length, 0);
          assert.equal((await run('find label:minor')).length, 0);
          assert.equal((await run('find label:major')).length, 0);
          await run('key up down space');
          await expect('role:button label:Cancel within=question', {
            focused: true,
          });
          await expect('id:question', { label: item.title });
          await run('click role:button label:Cancel within=question');
          break;
        case 'input-dismiss':
          await run('key escape');
          break;
        default: {
          const unreachable: never = item;
          throw new Error(`Unhandled extension case: ${String(unreachable)}`);
        }
      }

      // This marker is emitted only after the tape accepts the exact canonical
      // wire response. A vanished prompt alone cannot count as a successful send.
      await expect('id:session-title', { label: `Answered ${item.key}` });
      await expect('id:question', null);
      await expect('id:extension-error', null);
      await expect('id:extension-input', null);
      await expect('id:composer', {
        value: composerDraft,
        focused: true,
        disabled: null,
      });
      await expect('id:send', { disabled: null });
    }
  });
}
