import assert from 'node:assert/strict';

import appVersion from '../src/lib/app-version';
import {
  initialPrompt,
  steeringMessage,
  followUpMessage,
  stopMessage,
} from '../tests/support/pi-scenario/saved-session-message-queue';

import { withDriver, type Driver, type Element } from './driver';
import checkExtensionSuccess from './extension-success-check';
import checkMac from './mac-check';
import checkMarkdown from './markdown-check';
import checkOptions from './options-check';
import checkPolish from './polish-check';
import checkSelection from './selection-check';
import checkTables from './table-check';
import checkUpdatePopover from './update-window-check';
import checkWorkflows from './workflow-check';

async function focusWithTab(
  run: Driver['run'],
  selector: string,
): Promise<void> {
  for (let i = 0; i < 20; i++) {
    await run('key tab');
    if ((await run('find ' + selector)).some((el) => el.focused)) return;
  }
  assert.fail('Not reachable by Tab: ' + selector);
}

async function withWindow(
  scenario: string,
  check: (driver: Driver) => Promise<void>,
): Promise<void> {
  const env = { ...process.env };
  delete env.TAU_GPUI_RUNTIME;
  if (scenario) env.TAU_GPUI_SCENARIO = scenario;
  else delete env.TAU_GPUI_SCENARIO;
  await withDriver(env, check);
  console.log(`ok window: ${scenario || 'sandbox'}`);
}

await withWindow('', async ({ run, expect }) => {
  await expect('id:composer', { focused: true });
  await expect('id:app-version role:label', { label: `v${appVersion}` });
  const [version] = await run('find id:app-version');
  const [settings] = await run('find id:settings');
  assert(version!.bounds.x > settings!.bounds.x + settings!.bounds.width);
  assert(version!.bounds.x + version!.bounds.width <= 260);
  const field = async (): Promise<Element['bounds']> =>
    (await run('find id:composer'))[0]!.bounds;
  const docked = await field();
  assert.equal(docked.x, 266);
  assert.equal(docked.width, 826);
  assert(Math.abs(docked.height - 82) <= 1);
  const [inbox] = await run('find role:button label:"Triage inbox"');
  assert.equal(inbox!.bounds.y, 190);
  const highlights = (): Promise<Element[]> => run('find id:row-highlight');
  await run('move role:button label:atlas');
  const [project, selected] = await highlights();
  assert(project!.visible && selected!.visible);
  assert.deepEqual(project!.bounds, { x: 8, y: 37, width: 243, height: 28 });
  assert.deepEqual(selected!.bounds, { x: 8, y: 68, width: 243, height: 27 });
  await run('move role:button label:"Navigation review"');
  const [previous, active, hovered] = await highlights();
  assert(!previous!.visible && active!.visible && hovered!.visible);
  assert.deepEqual(hovered!.bounds, { x: 8, y: 97, width: 243, height: 27 });
  assert.equal(inbox!.bounds.height, 29);
  await run('move id:composer');
  await expect('id:send', { disabled: true });
  await run('key tab');
  await expect('id:model', { focused: true });
  const model = (await run('find id:model'))[0]!.bounds;
  await run('key tab');
  await expect('id:effort', { focused: true });
  const effort = (await run('find id:effort'))[0]!.bounds;
  assert.equal(model.x, docked.x);
  assert.equal(effort.x, model.x + model.width + 2);
  assert.equal(model.height, 22);
  assert.equal(effort.height, model.height);
  await run('key enter');
  await expect('id:palette', {
    focused: true,
    label: 'Choose Thinking Effort',
  });
  await expect('id:search', null);
  const [menu] = await run('find id:palette');
  const labels = await run('find id:selector-label within=results');
  assert.equal(labels.length, 4);
  // A spacer after the label used to truncate “Medium” to “Med…”.
  for (const { bounds } of labels) {
    assert.equal(bounds.width, menu!.bounds.width - 26);
  }
  assert(Math.abs(menu!.bounds.x - effort.x) <= 2);
  assert(Math.abs(menu!.bounds.y + menu!.bounds.height + 5 - effort.y) <= 2);
  await run('key escape');
  await expect('id:effort', { focused: true });
  await run('click id:composer');
  await expect('id:composer', { focused: true });
  await run('type Draft π');
  await run('key shift-enter');
  await run('type second line');
  await run('click role:button label:"Navigation review"');
  await expect('id:session-title', { label: 'Navigation review' });
  await expect('id:composer', { value: '', focused: true });
  await run('type Separate draft');
  await run('key secondary-p');
  await expect('id:search', { focused: true });
  await run('type overview');
  await run('key enter');
  await expect('id:session-title', { label: 'Workspace overview' });
  await run('key secondary-z');
  await expect('id:composer', { value: 'Draft π\nsecond line', focused: true });
  await run('type !');
  await expect('id:composer', { value: 'Draft π\nsecond line!' });
  await run('click id:effort');
  await run('click label:High');
  await expect('id:effort', { label: 'High' });
  await run('key secondary-n');
  await expect('id:session-title', { label: 'New Session' });
  await expect('id:composer', { value: '', focused: true });
  const expanded = await field();
  assert.equal(expanded.y, 36);
  assert.equal(expanded.y + expanded.height, docked.y + docked.height);
  await run('type A new conversation');
  await run('click id:send');
  await expect('role:paragraph label:"A new conversation"');
  await expect('id:composer', { value: '' });
  await expect('id:stop', { label: 'Stop Pi' });
  assert.deepEqual(await field(), docked);
  await run('type **Next** `question`');
  await expect('id:send', { label: 'Queue Message' });
  await run('key secondary-enter');
  await expect('id:clear', { label: 'Clear All', disabled: null });
  await run('click id:stop');
  await expect('id:send', { label: 'Send Message' });
  await run('click id:composer');
  await run('type Clipboard sentinel');
  await run('key secondary-a secondary-c backspace');
  await run('move id:chip-0');
  await expect('id:queue-preview', { label: 'Follow Up: **Next** `question`' });
  const [preview] = await run('find id:queue-preview');
  const { x, y, width, height } = preview!.bounds;
  const line = y + height - 18;
  await run('move id:queue-preview');
  await run(`drag ${x + 10} ${line} ${x + width - 8} ${line} steps=10`);
  await run('key secondary-c');
  await run('click id:composer');
  await run('key secondary-v');
  await expect('id:composer', { value: 'Next question' });
  await run('key secondary-a backspace');
  await run('click id:clear');
  await expect('id:clear', null);
  await expect('id:composer', { value: '', focused: true });
  await run('type Please suggest the next step.');
  await run('key enter');
  await expect('id:stop');
  await expect('id:send', { label: 'Send Message' });
  const reply = (await run('find role:paragraph')).at(-1)!;
  assert(reply.label.includes('\n\n'));
  assert.equal(reply.bounds.height, 2 * 21 + 9);
});

await withWindow('', async ({ run, expect }) => {
  const nav = 'role:button label:"Navigation review"';
  const archive = 'role:button label:"Archive Navigation review"';
  const open = 'role:button label:"Open Navigation review"';
  const restore = 'role:button label:"Unarchive Navigation review"';
  await expect('id:composer', { focused: true });
  await run('move id:composer');
  await focusWithTab(run, 'role:button label:"Workspace overview"');
  await expect('role:button label:"Workspace overview"', { focused: true });
  await expect('role:button label:"Archive Workspace overview"');
  await run('key tab');
  await expect('role:button label:"Archive Workspace overview"', {
    focused: true,
  });
  await run('click id:composer');
  await run('type Keep my draft');
  await run('move id:composer');
  assert.equal((await run(`find ${archive}`))[0]?.visible, false);
  await run(`move ${nav}`);
  await expect(archive);
  const [row] = await run(`find ${nav}`);
  const [button] = await run(`find ${archive}`);
  assert.equal(button!.bounds.width, 24);
  assert.equal(
    button!.bounds.x + button!.bounds.width,
    row!.bounds.x + row!.bounds.width,
  );
  await run(`move ${archive}`);
  await run(`click ${archive}`);
  await expect(nav, null);
  await expect('id:session-title', { label: 'Workspace overview' });
  await expect('id:composer', { value: 'Keep my draft', focused: true });
  await run('click id:show-archive');
  await expect(open);
  await run(`click ${open}`);
  await expect('id:session-title', { label: 'Navigation review' });
  await expect('id:composer', { value: '', focused: true });
  await run(`move ${open}`);
  await expect(restore);
  await run(`click ${restore}`);
  await expect(open, null);
  await run('key secondary-shift-h');
  await expect(nav);
  await run('click role:button label:"Workspace overview"');
  await expect('id:composer', { value: 'Keep my draft', focused: true });
  await run('move id:composer');
  await run('key secondary-n');
  await expect('id:session-title', { label: 'New Session' });
  await expect('role:button label:"Archive New Session"', null);
});

await withWindow('', async ({ run, expect }) => {
  const shortcut = (mac: string, other: string): string =>
    process.platform === 'darwin' || process.env.TAU_GPUI_MAC_PREVIEW === '1'
      ? mac
      : other;
  const tip = async (
    label: string,
    binding?: string,
  ): Promise<Element['bounds']> => {
    await expect('id:tooltip', { label });
    await expect('id:tooltip-shortcut', binding ? { label: binding } : null);
    return (await run('find id:tooltip'))[0]!.bounds;
  };
  await expect('id:composer', { focused: true });
  await run('move id:commands');
  await run('wait 100');
  assert.equal((await run('find id:tooltip')).length, 0);
  const commands = await tip('Command Palette', shortcut('⌘K', 'Ctrl+K'));
  assert.equal(commands.height, 24);
  assert.equal(commands.x + commands.width, 1094);
  const [button] = await run('find id:commands');
  assert.equal(commands.y, button!.bounds.y + button!.bounds.height + 6);
  await run('click id:commands');
  await expect('id:tooltip', null);
  await expect('id:search', { focused: true });
  await run('key escape');
  const row = 'role:button label:"Navigation review"';
  const archive = 'role:button label:"Archive Navigation review"';
  await run(`move ${row}`);
  const preview = await tip('Navigation review');
  const [source] = await run(`find ${row}`);
  assert.equal(preview.x, source!.bounds.x);
  assert.equal(preview.y, source!.bounds.y + source!.bounds.height + 6);
  await run(`move ${archive}`);
  const action = await tip('Archive Session', shortcut('⌘⇧A', 'Ctrl+Shift+A'));
  const [trigger] = await run(`find ${archive}`);
  assert.equal(action.height, 24);
  assert(Math.abs(action.x + action.width / 2 - trigger!.bounds.x - 12) <= 1);
  assert.equal(action.y + action.height, trigger!.bounds.y - 6);
  await run(`move ${row}`);
  await tip('Navigation review');
  await run('move id:composer');
  await expect('id:tooltip', null);
  await run('key tab');
  await tip('Model', shortcut('⌘⇧M', 'Ctrl+Shift+M'));
  await run('key escape');
  await expect('id:tooltip', null);
  await run('key secondary-shift-e');
  await expect('id:search', {
    focused: true,
    label: 'Choose Thinking Effort',
  });
  await run('key escape');
  await focusWithTab(run, row);
  await expect(row, { focused: true });
  await run('key secondary-shift-a');
  await expect(row, null);
  await expect('id:session-title', { label: 'Workspace overview' });
  await run('click id:show-archive');
  await expect('role:button label:"Open Navigation review"');
});

await withWindow(
  'saved-session-message-queue',
  async ({ run, expect, until }) => {
    const steering = `role:button label:"Steering: ${steeringMessage}"`;
    const follow = `role:button label:"Follow Up 1: ${followUpMessage}"`;
    await expect('id:composer', { focused: true });
    await run(`type ${initialPrompt}`);
    await run('key enter');
    await expect('id:spinner', { label: 'Working' });
    const [spinner] = await run('find id:spinner');
    assert.equal(spinner!.bounds.width, 8);
    assert.equal(spinner!.bounds.height, 8);
    await run('move role:button label:Main');
    await expect('role:button label:"Archive Main"', null);
    await run('move id:composer');
    await run('key f8');
    await run(`type ${steeringMessage}`);
    await run('key enter');
    await expect(steering);
    await expect('id:clear', { disabled: null });
    await run(`type ${followUpMessage}`);
    await run('key secondary-enter');
    await expect(follow);
    await run('key f8');
    await expect('id:clear', { disabled: null });
    const [clear] = await run('find id:clear');
    const [first] = await run(`find ${steering}`);
    const [second] = await run(`find ${follow}`);
    assert.equal(clear!.bounds.width, 22);
    assert.equal(first!.bounds.y, second!.bounds.y);
    assert.equal(first!.bounds.width, 180);
    assert.equal(second!.bounds.x - first!.bounds.x - first!.bounds.width, 9);
    await run(`move ${steering}`);
    await expect('id:queue-preview', { label: `Steering: ${steeringMessage}` });
    const [preview] = await run('find id:queue-preview');
    assert.equal(preview!.bounds.x, first!.bounds.x);
    assert.equal(
      preview!.bounds.y + preview!.bounds.height,
      first!.bounds.y - 5,
    );
    await run('move id:queue-preview');
    await run('wait 100');
    await expect('id:queue-preview');
    await run('move id:composer');
    await expect('id:queue-preview', null);
    await run('resize 640 475');
    await until(async () => {
      const [rail] = await run('find id:pending');
      return !!rail && rail.bounds.width < 360;
    }, 'resized queue viewport');
    await run('key shift-tab');
    await expect(follow, { focused: true });
    await expect('id:queue-preview', {
      label: `Follow Up: ${followUpMessage}`,
    });
    await run('key escape');
    await expect('id:queue-preview', null);
    await expect(follow, { focused: true });
    const revealed = async (): Promise<boolean> => {
      const [rail] = await run('find id:pending');
      const [scrolled] = await run(`find ${follow}`);
      return (
        !!rail &&
        !!scrolled &&
        !!scrolled.focused &&
        scrolled.bounds.x < second!.bounds.x &&
        scrolled.bounds.x >= rail.bounds.x &&
        scrolled.bounds.x + scrolled.bounds.width <=
          Math.min(640, rail.bounds.x + rail.bounds.width)
      );
    };
    await until(revealed, 'focused follow-up revealed in the narrow rail');
    await run('resize 1100 740');
    await until(
      async () =>
        (await run(`find ${follow}`))[0]?.bounds.x === second!.bounds.x,
      'queue expanded',
    );
    await run('resize 640 475');
    await until(revealed, 'focused follow-up remains revealed after resize');
    await expect('id:queue-preview', null);
    await run('key shift-tab');
    await expect(steering, { focused: true });
    await expect('id:queue-preview', { label: `Steering: ${steeringMessage}` });
    await run('click id:clear');
    await expect('id:clear', { disabled: true });
    await expect('id:queue-status', { label: 'Clearing…' });
    await run('key f8');
    await expect('id:message-queue', null);
    await expect('id:composer', { focused: true });
    await run(`type ${stopMessage}`);
    await run('key enter');
    await expect('id:clear', { disabled: null });
    await run('key f8');
    await run('click id:stop');
    await expect('id:spinner', { label: 'Stopping' });
    await expect(`role:button label:"Steering: ${stopMessage}"`);
    await run('key f8');
  },
);

await withWindow('saved-session-queue-rejection', async ({ run, expect }) => {
  await expect('id:composer', { focused: true });
  await run('type Start held work');
  await run('key enter');
  await expect('id:spinner');
  await run('key f8');
  await run('type Restore me later');
  await run('key enter');
  await expect('id:composer', { value: '' });
  await run('type New draft stays');
  await run('key f8');
  await expect('id:queue-status', {
    label: 'Message was not queued. Try again.',
  });
  await expect('id:composer', { value: 'New draft stays' });
  await run('key shift-tab shift-tab');
  await expect('id:dismiss-queue', { focused: true });
  await run('key escape');
  await expect('id:queue-status', null);
  await run('key secondary-shift-d');
  await expect('id:queue-details', { focused: true });
  await expect('role:button label:"Restore Draft"', { disabled: true });
  await run('key escape');
  await expect('id:composer', { value: 'New draft stays', focused: true });
  await run('key secondary-a backspace');
  await expect('id:composer', { value: '' });
  await run('click id:review-queue');
  await expect('role:button label:"Restore Draft"', { disabled: null });
  await run('key tab');
  await expect('role:button label:"Restore Draft"', { focused: true });
  await run('key secondary-enter');
  await expect('id:composer', { value: 'Restore me later', focused: true });
  await expect('id:message-queue', null);
  await run('key f8');
});

await withWindow('saved-session-conversation', async ({ run, expect }) => {
  await expect('id:composer', { focused: true });
  await run('type Explain the fixture');
  await run('key enter');
  await expect('role:paragraph label:"Deterministic reply."');
  await expect('id:composer', { value: '', focused: true });
  assert.equal((await run('find role:paragraph')).length, 2);
});

await withWindow(
  'saved-session-prompt-process-exit',
  async ({ run, expect }) => {
    const partial = 'role:paragraph label:"Partial answer before failure."';
    await expect('id:composer', { focused: true });
    await run('click role:button label:Backup');
    await expect('id:session-title', { label: 'Backup' });
    await run('type Sibling draft');
    await run('click role:button label:Main');
    await expect('id:session-title', { label: 'Main' });
    await run('type Fail this fixture');
    await run('key enter');
    await expect(partial);
    await run('type Keep this newer draft');
    await run('key f8');
    await expect('id:retry', { disabled: true });
    await run('key f8');
    await expect('id:retry', { disabled: null });
    await run('key f8');
    await run('click role:button label:Backup');
    await expect('id:composer', { value: 'Sibling draft' });
    await expect('id:retry', null);
    await expect(partial, null);
    await run('click role:button label:Main');
    await expect('id:retry', { label: 'Retry', disabled: null });
    await run('click id:retry');
    await expect('id:retry', { label: 'Retrying…', disabled: true });
    await run('key f8');
    await expect('id:retry', null);
    await expect(partial);
    await expect('id:composer', {
      value: 'Keep this newer draft',
      focused: true,
    });
  },
);

await withWindow('plan-implement-replacement', async ({ run, expect }) => {
  const plan = 'docs · RHI-6267 · Plan';
  const implement = 'docs · RHI-6267 · Implement';
  const approved = 'role:paragraph label:"Approved implementation plan."';
  const select = async (label: string): Promise<void> => {
    await run(`click role:button label:"${label}"`);
    await expect('id:session-title', { label });
  };

  await expect('id:composer', { focused: true });
  await select('Backup');
  await expect('id:composer', { focused: true });
  await select('Main');
  await expect('id:composer', { focused: true });
  await run('type /mock-workflow');
  await run('key enter');
  await expect('id:session-title', { label: plan });
  await expect(approved);
  await run('key f8 f8');
  await expect('id:session-title', { label: implement });
  await run('key f8');
  await select('Backup');
  await select(plan);
  await expect(approved);
  await select(implement);
  await expect(approved, null);
});

await withWindow(
  'saved-session-extension-prompt-escape-cancellation',
  async ({ run, expect }) => {
    await expect('label:patch', { focused: true });
    await run('key space down');
    await expect('label:minor', { focused: true });
    await run('key escape');
    await expect('id:composer', { focused: true });
  },
);

await withWindow('', async ({ run, expect, until }) => {
  await expect('id:composer', { focused: true });
  await run('type Draft during reorder');
  const grips = (): Promise<Element[]> => run('find id:project-grip');
  const order = (first: string, last: string): Promise<void> =>
    until(async () => {
      const [a, b] = await grips();
      return (
        a?.label === 'Reorder ' + first &&
        b?.label === 'Reorder ' + last &&
        a.bounds.y < b.bounds.y
      );
    }, `Project order: ${first}, ${last}`);
  await order('atlas', 'notes');
  const [atlas, notes] = await grips();
  const { x, y, width, height } = atlas!.bounds;
  const left = Math.round(x + width / 2);
  const top = Math.round(y + height / 2);
  const bottom = notes!.bounds.y + 15;
  await run(`move ${left} ${top}`);
  await expect('id:tooltip', { label: 'Drag to Reorder' });
  await run(`drag ${left} ${top} 320 ${bottom} steps=12 duration=200`);
  await order('atlas', 'notes');
  await run(`drag ${left} ${top} ${left} ${bottom} steps=12 duration=200`);
  await order('notes', 'atlas');
  await expect('id:project-drag-preview', null);
  await expect('id:composer', { value: 'Draft during reorder', focused: true });
  await expect('id:session-title', { label: 'Workspace overview' });
  await run('click id:show-archive');
  await expect('id:archived');
  await expect('id:project-grip', null);
  await run('click id:show-archive');
  await order('notes', 'atlas');

  // A collapsed group must stay put after swapping with a taller neighbor.
  await run('click role:button label:notes');
  await expect('role:button label:"Triage inbox"', null);
  const below = (await grips())[1]!.bounds.y + 15;
  await run(`drag ${left} ${top} ${left} ${below} steps=12 duration=200`);
  await order('atlas', 'notes');
  await expect('role:button label:"Triage inbox"', null);
  const last = (await grips())[1]!.bounds.y + 15;
  await run(`drag ${left} ${last} ${left} ${top} steps=12 duration=200`);
  await order('notes', 'atlas');
  await expect('id:composer', { value: 'Draft during reorder' });
});

await withWindow('', async ({ run, expect, until }) => {
  await expect('id:composer', { focused: true });
  await run('type Local draft');
  await run('key secondary-shift-n');
  await expect('id:session-title', { label: 'Workspace overview' });
  await run('key secondary-k');
  await expect('id:search', { focused: true });
  await run('key secondary-n');
  await expect('id:search', { focused: true });
  await run('key secondary-k');
  await expect('id:search', null);
  await expect('id:composer', { value: 'Local draft', focused: true });
  await run('key secondary-shift-r');
  await expect('id:session-name-input', {
    value: 'Workspace overview',
    focused: true,
  });
  await run('type Discard me');
  await run('key escape');
  await expect('id:session-title', { label: 'Workspace overview' });
  await run('click id:rename-session');
  await run('type Updated title');
  await run('key enter');
  await expect('id:session-title', { label: 'Updated title' });
  await expect('id:composer', { value: 'Local draft', focused: true });
  await run('click role:button label:notes right');
  await expect('id:projects-dialog', { label: 'Project Actions' });
  const popup = (await run('find id:projects-dialog'))[0]!.bounds;
  assert(popup.x < 260 && popup.y < 200 && popup.y + popup.height < 740);
  await expect('id:project-action-down', null);
  await expect('id:project-action-up', null);
  await run('click id:project-action-rename');
  await expect('id:project-rename-name', { value: 'notes', focused: true });
  await run('type Inbox');
  await run('key enter');
  await expect('id:projects-dialog', null);
  await expect('role:button label:Inbox');
  await run('key secondary-k');
  await expect('id:search', { focused: true });
  await run('type Move Project');
  await expect('role:button label:"Move Project Up"', null);
  await run('click role:button label:"Move Project Down"');
  await expect('id:palette', null);
  await until(
    async () => (await run('find role:button label:Inbox'))[0]?.bounds.y === 36,
    'Moved atlas below Inbox',
  );
  await run('move id:sidebar-resize');
  const handle = (await run('find id:sidebar-resize'))[0]!.bounds;
  const highlight = async (): Promise<Element> =>
    (await run('find id:sidebar-resize-highlight'))[0]!;
  const line = await highlight();
  assert.equal(handle.width, 9);
  assert(line.visible);
  assert.deepEqual(line.bounds, {
    x: handle.x + 4,
    y: handle.y,
    width: 1,
    height: handle.height,
  });
  await run('drag id:sidebar-resize 380 320 steps=8 duration=200');
  assert.equal((await run('find id:composer'))[0]!.bounds.x, 386);
  await run('move id:composer');
  assert.equal((await highlight()).visible, false);
  await run('key left');
  assert.equal((await run('find id:composer'))[0]!.bounds.x, 376);
  assert((await highlight()).visible);
  await run('click id:sidebar-resize count=2');
  assert.equal((await run('find id:composer'))[0]!.bounds.x, 266);
  await expect('id:composer', { value: 'Local draft' });
});

await withWindow('', async ({ run, expect }) => {
  await expect('id:composer', { focused: true });
  await run('type /rel');
  await expect('id:command-menu');
  await run('key tab');
  await expect('id:composer', { value: '/reload ', focused: true });
  await expect('id:command-menu', null);
  await run('key secondary-a');
  await run('type ## First line');
  // Both keystrokes arrive in the same native dispatch batch.
  await run('key enter b');
  const submitted = 'role:paragraph label:"## First line"';
  await expect(submitted);
  // Unlike short plain prompts, structured messages get the full column.
  assert.equal((await run('find ' + submitted))[0]!.bounds.width, 700);
  await expect('id:composer', { value: 'b', focused: true });
  await expect('role:button label:"Review Unsent (1)"', null);
  await run('key secondary-q');
  await expect('id:quit-confirm', { focused: true });
  await run('key tab');
  await expect('id:quit-cancel', { focused: true });
  await run('key shift-tab');
  await expect('id:quit-confirm', { focused: true });
  await run('key secondary-w');
  await expect('id:quit-confirmation', { label: 'Quit Tau?' });
  await run('key escape');
  await expect('id:composer', { value: 'b', focused: true });
  await expect('id:quit-confirmation', null);
});

await withWindow('', async ({ run, expect }) => {
  await expect('id:composer', { focused: true });
  await run('appearance dark');
  await run('type Not sent');
  await run('key secondary-shift-p');
  await expect('id:palette', { label: 'Switch Project' });
  const [palette] = await run('find id:palette');
  assert.equal(palette!.bounds.y, 111);
  await run('key down enter');
  await expect('id:session-title', { label: 'Triage inbox' });
  await expect('id:composer', { value: '', focused: true });
  await run('key secondary-shift-p');
  await expect('id:search', { focused: true });
  await run('key up enter');
  const draft = { value: 'Not sent', focused: true };
  await expect('id:composer', draft);

  await run('key secondary-shift-u');
  await run('key secondary-k');
  await expect('role:button label:"Mark as Read"');
  await run('type Focus Sidebar');
  await run('key enter');
  await expect('role:button label:"Workspace overview"', { focused: true });
  await run('key secondary-shift-u');
  await run('key secondary-k');
  await expect('role:button label:"Mark as Unread"');
  await run('type Focus Composer');
  await run('key enter');
  await expect('id:composer', draft);
  for (const [command, title] of [
    ['Next Session', 'Navigation review'],
    ['Previous Session', 'Workspace overview'],
  ] as const) {
    await run('key secondary-k');
    await expect('id:search', { focused: true });
    await run('type ' + command);
    await run('key enter');
    await expect('id:session-title', { label: title });
  }
  await run('appearance light');
  await run('click role:button label:notes right');
  await run('click id:project-action-rename');
  await expect('id:project-rename-name', { focused: true });
  const [dialog] = await run('find id:projects-dialog');
  assert.equal(dialog!.bounds.y, 89);
  assert.equal(dialog!.bounds.width, 360);
  await run('key escape');
  await expect('id:composer', draft);
});

await withWindow('saved-session-steering-boundary', async ({ run, expect }) => {
  await expect('id:composer', { focused: true });
  await run('type Hold the tool turn');
  await run('key enter');
  await expect('id:tool-status');
  await run('key f8');
  for (const message of ['one', 'two', 'three']) {
    await run('type Steering message ' + message);
    await run('key enter');
    await expect('id:composer', { value: '', focused: true });
    await expect(`role:button label:"Steering: Steering message ${message}"`);
  }
  await run('key f8');
  await expect('id:tool-status', null);
  await run('click role:button label:wait');
  await expect('id:activity-details');
  await run('click role:button label:wait');
  await expect('id:activity-details', null);
});

await checkUpdatePopover();
await checkWorkflows(withWindow);
await checkPolish(withWindow);
await checkOptions(withWindow);
await checkMac(withWindow);
await checkMarkdown(withWindow);
await checkSelection(withWindow);
await checkTables(withWindow);
await checkExtensionSuccess(withWindow);
