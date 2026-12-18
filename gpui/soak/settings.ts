import type { Driver } from '../driver';

export default async function visitSettings(driver: Driver): Promise<void> {
  const { run, until, expect } = driver;
  const draft = 'Keep this draft through Settings';
  const present = async (id: string): Promise<boolean> => {
    const elements = await run(`find id:${id}`);
    return elements.length === 1 && elements[0]?.visible === true;
  };
  const absent = async (id: string): Promise<boolean> =>
    (await run(`find id:${id}`)).length === 0;
  const ready = async (): Promise<boolean> =>
    (await present('settings-dialog')) &&
    (await absent('settings-loading')) &&
    (await absent('settings-pending')) &&
    (await absent('settings-error')) &&
    (await absent('settings-capability-error'));
  const composer = async (): Promise<boolean> => {
    const elements = await run('find id:composer');
    const element = elements[0];
    return (
      elements.length === 1 &&
      element?.visible === true &&
      element.focused === true &&
      element.value === draft
    );
  };

  await expect('id:composer', { value: '', focused: true });
  await run('type ' + draft);
  await until(composer, 'Settings entry focus');
  await run('key ctrl-,');
  await until(() => present('settings-dialog'), 'Settings opened');
  await run('click id:settings-page-models');
  await until(async () => {
    const elements = await run('find id:settings-model-0');
    const element = elements[0];
    return (
      (await ready()) &&
      elements.length === 1 &&
      element?.visible === true &&
      element.label === 'Remove Tau Live · tau-replay' &&
      element.disabled !== true
    );
  }, 'Settings model loaded');
  await run('click id:settings-models-available');
  await until(() => present('settings-search'), 'Settings search ready');
  await run('click id:settings-search');
  await run('key secondary-a');
  await run('type tau-live');
  await until(async () => {
    const elements = await run('find id:settings-model-0');
    const element = elements[0];
    return (
      (await ready()) &&
      elements.length === 1 &&
      element?.visible === true &&
      element.label === 'Remove Tau Live · tau-replay' &&
      element.disabled !== true &&
      (await absent('settings-model-1'))
    );
  }, 'Settings available model identity');

  for (const [page, label] of [
    ['mcps', 'No MCP servers.'],
    ['packages', 'No packages.'],
  ] as const) {
    await run(`click id:settings-page-${page}`);
    await expect('id:settings-empty', { label });
    await until(ready, 'Settings page loaded');
  }
  await run('key escape');
  await until(
    async () => (await absent('settings-dialog')) && (await composer()),
    'Settings restored focus and draft',
  );
  await run('key secondary-a backspace');
  await expect('id:composer', { value: '', focused: true });
}
