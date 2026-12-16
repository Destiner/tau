import assert from 'node:assert/strict';

import type { SettingsService } from '../src/lib/agent-settings/service';
import type {
  SettingsAuthState,
  SettingsError,
  SettingsReply,
} from '../src/lib/agent-settings/types';

import { createSettingsController, type SettingsAction } from './settings';
import { createSandboxSettings, settingsFixture } from './settings/sandbox';

type Controller = ReturnType<typeof createSettingsController>;
type Form = NonNullable<Controller['view']['value']['providerForm']>;
type AuthService = SettingsService & {
  openAuth(owner: string, operation: string, prompt: string): Promise<void>;
};
const target = 'fixture-target';
const key = 'synthetic-disposable-key';
const code = 'synthetic-disposable-code';
const option = 'synthetic-private-option';
const url = 'https://example.invalid/synthetic-auth?code=synthetic-private';

function action(
  controller: Controller,
  verb: SettingsAction['verb'],
  extra: Partial<SettingsAction> = {},
): Promise<void> {
  return controller.dispatch({
    type: 'settings',
    target,
    token: controller.view.value.token,
    verb,
    ...extra,
  });
}
function form(controller: Controller): Form {
  const value = controller.view.value.providerForm;
  assert(value, 'Expected provider form');
  return value;
}
function submit(
  controller: Controller,
  verb: 'provider-submit' | 'provider-browser' | 'provider-cancel',
  value?: string,
  token = form(controller).token,
  id = form(controller).provider,
): Promise<void> {
  return action(controller, verb, { id, formToken: token, value });
}
async function until(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 150; attempt++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail('Provider transition did not finish');
}
function redacted(controller: Controller): void {
  const serialized = JSON.stringify(controller.view.value);
  assert(
    [key, code, option, url, 'synthetic-private'].every(
      (value) => !serialized.includes(value),
    ),
    'Provider view exposed private synthetic content',
  );
}
function deferred<T>(): {
  promise: Promise<T>;
  resolve(value: T): void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function fixture(): {
  controller: Controller;
  sandbox: ReturnType<typeof createSandboxSettings>;
  calls: { writes: number; replies: number; opens: number; cancels: number };
  state(value: SettingsAuthState): void;
  failBrowser(value: boolean): void;
  holdPoll(value: Promise<SettingsAuthState> | undefined): void;
} {
  const sandbox = createSandboxSettings();
  const calls = { writes: 0, replies: 0, opens: 0, cancels: 0 };
  let state: SettingsAuthState = {
    state: 'waiting',
    interaction: {
      id: 'code',
      kind: 'input',
      label: `Continue at ${url}`,
      secret: true,
      url,
    },
  };
  let browserFails = false;
  let heldPoll: Promise<SettingsAuthState> | undefined;
  const service: AuthService = {
    ...sandbox.service,
    async request(owner, request): Promise<SettingsReply> {
      if (request.kind !== 'read') calls.writes++;
      if (request.kind === 'providerLogin') {
        if (request.method === 'account')
          return {
            kind: 'auth',
            operationId: 'synthetic-operation',
            auth: state,
          };
        assert(request.value === key, 'Unexpected synthetic key submission');
      }
      return sandbox.service.request(owner, request);
    },
    async poll() {
      return heldPoll ? await heldPoll : state;
    },
    async reply(_owner, _operation, prompt, value) {
      calls.replies++;
      if (prompt === 'code') {
        assert(value === code, 'Unexpected synthetic input submission');
        state = {
          state: 'waiting',
          interaction: {
            id: 'choice',
            kind: 'select',
            label: 'Choose an account',
            options: [{ label: 'Continue', value: option }],
          },
        };
      } else {
        assert(
          prompt === 'choice' && value === option,
          'Incorrect option mapping',
        );
        const snapshot = settingsFixture();
        const provider = snapshot.providers.find(
          (item) => item.id === 'sample',
        );
        assert(provider);
        provider.status = 'oauth';
        snapshot.revision = '2';
        state = { state: 'done', snapshot };
      }
    },
    async openAuth() {
      calls.opens++;
      if (browserFails) {
        const failure: SettingsError = { code: 'failed' };
        throw failure;
      }
    },
    async cancel() {
      calls.cancels++;
      state = { state: 'error', error: { code: 'cancelled' } };
    },
  };
  return {
    controller: createSettingsController(true, () => target, service),
    sandbox,
    calls,
    state: (value): void => {
      state = value;
    },
    failBrowser: (value): void => {
      browserFails = value;
    },
    holdPoll: (value): void => {
      heldPoll = value;
    },
  };
}

async function keyChecks(): Promise<void> {
  const { controller, sandbox, calls } = fixture();
  try {
    await action(controller, 'open');
    assert.equal(controller.view.value.providerManagement, true);
    const sample = controller.view.value.providers.find(
      (item) => item.id === 'sample',
    );
    assert(sample?.canUseApiKey && sample.canLogin);
    await action(controller, 'provider-key', { id: 'sample' });
    assert.equal(form(controller).kind, 'key');
    const original = form(controller).token;
    await submit(controller, 'provider-submit', key, 'stale');
    await submit(controller, 'provider-submit', key, original, 'external');
    assert.equal(calls.writes, 0);
    sandbox.failWrite();
    await submit(controller, 'provider-submit', key);
    assert.equal(calls.writes, 1);
    assert.equal(form(controller).kind, 'key');
    assert(form(controller).error);
    assert.notEqual(form(controller).token, original);
    redacted(controller);
    await submit(controller, 'provider-submit', key, original);
    await action(controller, 'retry', { id: 'provider:sample' });
    await action(controller, 'refresh');
    assert.equal(calls.writes, 1, 'Failed keys must never be replayed');
    await submit(controller, 'provider-cancel');
    assert.equal(controller.view.value.providerForm, null);
    await action(controller, 'provider-key', { id: 'sample' });
    await submit(controller, 'provider-submit', key, original);
    assert.equal(calls.writes, 1);
    await submit(controller, 'provider-submit', key);
    assert.equal(calls.writes, 2);
    assert.equal(controller.view.value.providerForm, null);
    assert.equal(
      controller.view.value.providers.find((item) => item.id === 'sample')
        ?.status,
      'apiKey',
    );
    redacted(controller);
    await action(controller, 'provider-logout', { id: 'sample' });
    assert.equal(controller.view.value.confirmation?.kind, 'provider-logout');
    await action(controller, 'confirm', {
      value: controller.view.value.confirmation?.token,
    });
    assert.equal(
      controller.view.value.providers.find((item) => item.id === 'sample')
        ?.status,
      'none',
    );
  } finally {
    await controller.dispose();
  }
}

async function oauthChecks(): Promise<void> {
  const { controller, calls, failBrowser } = fixture();
  let login: Promise<void> | undefined;
  try {
    await action(controller, 'open');
    login = action(controller, 'provider-login', { id: 'sample' });
    await until(() => controller.view.value.providerForm?.kind === 'input');
    assert.equal(form(controller).browser, true);
    assert.equal(calls.opens, 0, 'Browser must require an explicit action');
    redacted(controller);
    const inputToken = form(controller).token;
    await submit(controller, 'provider-browser', undefined, 'stale');
    assert.equal(calls.opens, 0);
    failBrowser(true);
    await submit(controller, 'provider-browser');
    assert.equal(calls.opens, 1);
    assert(form(controller).error);
    assert.equal(form(controller).kind, 'input');
    redacted(controller);
    failBrowser(false);
    await submit(controller, 'provider-browser');
    assert.equal(calls.opens, 2);
    await submit(controller, 'provider-submit', code);
    await until(() => controller.view.value.providerForm?.kind === 'select');
    assert.deepEqual(form(controller).options, ['Continue']);
    redacted(controller);
    const replies = calls.replies;
    await submit(controller, 'provider-submit', '0', inputToken);
    await submit(controller, 'provider-submit', option);
    await submit(controller, 'provider-submit', '-1');
    await submit(controller, 'provider-submit', '1');
    assert.equal(calls.replies, replies);
    await submit(controller, 'provider-submit', '0');
    await until(
      () =>
        controller.view.value.providerForm === null &&
        !controller.view.value.pending,
    );
    await login;
    assert.equal(calls.replies, 2);
    assert.equal(
      controller.view.value.providers.find((item) => item.id === 'sample')
        ?.status,
      'oauth',
    );
    redacted(controller);
  } finally {
    await controller.dispose();
    await login;
  }
}

async function cancellationChecks(): Promise<void> {
  const { controller, calls, holdPoll } = fixture();
  const late = deferred<SettingsAuthState>();
  let login: Promise<void> | undefined;
  try {
    await action(controller, 'open');
    holdPoll(late.promise);
    login = action(controller, 'provider-login', { id: 'sample' });
    await until(() => controller.view.value.providerForm?.kind === 'input');
    const stale = form(controller).token;
    await submit(controller, 'provider-cancel');
    assert.equal(controller.view.value.providerForm, null);
    await action(controller, 'provider-submit', {
      id: 'sample',
      formToken: stale,
      value: code,
    });
    await action(controller, 'provider-browser', {
      id: 'sample',
      formToken: stale,
    });
    assert.equal(calls.replies, 0);
    assert.equal(calls.opens, 0);
    assert(calls.cancels > 0);
    late.resolve({ state: 'done', snapshot: settingsFixture() });
    await login;
    assert.equal(controller.view.value.providerForm, null);
    redacted(controller);
  } finally {
    late.resolve({ state: 'error', error: { code: 'cancelled' } });
    await controller.dispose();
    await login;
  }
}

async function disposalChecks(): Promise<void> {
  const { controller, calls, holdPoll } = fixture();
  const late = deferred<SettingsAuthState>();
  await action(controller, 'open');
  holdPoll(late.promise);
  const login = action(controller, 'provider-login', { id: 'sample' });
  try {
    await until(() => controller.view.value.providerForm?.kind === 'input');
    const stale = form(controller).token;
    await controller.dispose();
    late.resolve({ state: 'done', snapshot: settingsFixture() });
    await login;
    await action(controller, 'provider-submit', {
      id: 'sample',
      formToken: stale,
      value: code,
    });
    await action(controller, 'provider-browser', {
      id: 'sample',
      formToken: stale,
    });
    assert.equal(calls.replies, 0);
    assert.equal(calls.opens, 0);
    assert.equal(controller.view.value.open, false);
    assert.equal(controller.view.value.providerForm, null);
    redacted(controller);
  } finally {
    late.resolve({ state: 'error', error: { code: 'cancelled' } });
    await controller.dispose();
    await login;
  }
}

async function terminalChecks(): Promise<void> {
  const { controller, state } = fixture();
  let login: Promise<void> | undefined;
  try {
    await action(controller, 'open');
    state({
      state: 'waiting',
      interaction: { id: 'browser', kind: 'browser', label: url, url },
    });
    login = action(controller, 'provider-login', { id: 'sample' });
    await until(() => controller.view.value.providerForm?.kind === 'browser');
    redacted(controller);
    state({ state: 'error', error: { code: 'failed' } });
    await until(
      () =>
        controller.view.value.providerForm === null &&
        !controller.view.value.pending,
    );
    await login;
    assert(controller.view.value.operations['provider:sample']?.error);
    redacted(controller);
  } finally {
    await controller.dispose();
    await login;
  }
}

const previousRuntime = process.env.TAU_GPUI_RUNTIME;
process.env.TAU_GPUI_RUNTIME = 'app';
try {
  await keyChecks();
  await oauthChecks();
  await cancellationChecks();
  await disposalChecks();
  await terminalChecks();
  console.log('ok provider controller: synthetic authorization and isolation');
} catch {
  // Assertion causes may contain synthetic input; never forward them.
  throw new Error('Provider controller checks failed');
} finally {
  if (previousRuntime === undefined) delete process.env.TAU_GPUI_RUNTIME;
  else process.env.TAU_GPUI_RUNTIME = previousRuntime;
}
