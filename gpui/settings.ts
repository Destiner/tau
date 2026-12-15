import { computed, ref, watch, type ComputedRef } from 'vue';

import { applyLocalModelScope } from '../src/composables/state';
import { useAgentSettings } from '../src/composables/useAgentSettings';
import {
  agentSettingsService,
  type SettingsMutation,
  type SettingsService,
} from '../src/lib/agent-settings/service';
import { invalidateLocalSettingsResources } from '../src/lib/pi/settings-invalidation';

import { createSandboxSettings } from './settings/sandbox';

type SettingsPage = 'providers' | 'models' | 'mcps' | 'packages';
type SettingsVerb =
  | 'open'
  | 'close'
  | 'escape'
  | 'page'
  | 'search'
  | 'provider-filter'
  | 'models-tab'
  | 'model-toggle'
  | 'model-up'
  | 'model-down'
  | 'models-save'
  | 'models-reset'
  | 'refresh'
  | 'confirm'
  | 'cancel'
  | 'provider-login'
  | 'provider-logout'
  | 'mcp-toggle'
  | 'mcp-login'
  | 'mcp-logout'
  | 'extension-toggle'
  | 'package-update'
  | 'package-remove'
  | 'fixture-read-failure'
  | 'fixture-write-failure'
  | 'fixture-opaque';
type SettingsAction = {
  type: 'settings';
  target: string;
  verb: SettingsVerb;
  token?: string;
  id?: string;
  value?: string;
  page?: SettingsPage;
  enabled?: boolean;
};
interface OperationView {
  pending: boolean;
  error: string;
  uncertain: boolean;
}
interface Confirmation {
  kind:
    | 'close'
    | 'reset'
    | 'provider-logout'
    | 'mcp-logout'
    | 'package-remove'
    | 'package-update';
  id: string;
  label: string;
  token: string;
}
interface SettingsView {
  open: boolean;
  token: string;
  page: SettingsPage;
  native: boolean;
  loading: boolean;
  pending: boolean;
  error: string;
  version: string;
  query: string;
  providerFilter: string;
  modelsTab: 'shortlist' | 'available';
  dirty: boolean;
  opaque: boolean;
  modelsLocked: boolean;
  canSave: boolean;
  capabilityErrors: {
    providers: string;
    models: string;
    mcps: string;
    packages: string;
  };
  confirmation: Confirmation | null;
  operations: Record<string, OperationView>;
  providers: {
    id: string;
    name: string;
    status: string;
    canLogin: boolean;
    canLogout: boolean;
  }[];
  providerOptions: { id: string; name: string }[];
  models: {
    id: string;
    name: string;
    provider: string;
    selected: boolean;
    canMoveUp: boolean;
    canMoveDown: boolean;
  }[];
  shortlist: {
    id: string;
    name: string;
    provider: string;
    selected: boolean;
    canMoveUp: boolean;
    canMoveDown: boolean;
  }[];
  servers: {
    id: string;
    name: string;
    transport: string;
    enabled: boolean;
    status: string;
    canToggle: boolean;
    canLogin: boolean;
    canLogout: boolean;
  }[];
  packages: {
    id: string;
    name: string;
    version: string;
    pinned: boolean;
    canUpdate: boolean;
    canRemove: boolean;
    extensions: {
      id: string;
      name: string;
      enabled: boolean;
      canToggle: boolean;
    }[];
  }[];
  sandboxControls: boolean;
}
const pages: SettingsPage[] = ['providers', 'models', 'mcps', 'packages'];
let nextToken = 0;

function createSettings(
  native: boolean,
  currentTarget: () => string,
): {
  view: ComputedRef<SettingsView>;
  dispatch(action: SettingsAction): Promise<void>;
  dispose(): void;
} {
  return createSettingsController(
    native,
    currentTarget,
    native ? agentSettingsService : undefined,
    {
      scopeSaved: (models) => {
        if (native) applyLocalModelScope(models);
      },
      resourcesChanged: () => {
        if (native) invalidateLocalSettingsResources();
      },
    },
  );
}

/** Injectable only for deterministic protocol checks; production uses createSettings. */
function createSettingsController(
  native: boolean,
  currentTarget: () => string,
  service?: SettingsService,
  events: {
    scopeSaved?: (models: string[]) => void;
    resourcesChanged?: () => void;
  } = {},
): ReturnType<typeof createSettings> {
  const sandbox = createSandboxSettings();
  const store = useAgentSettings(events, service ?? sandbox.service);
  const open = ref(false);
  const token = ref('');
  const page = ref<SettingsPage>('providers');
  const query = ref('');
  const providerFilter = ref('');
  const modelsTab = ref<'shortlist' | 'available'>('shortlist');
  const saved = ref<string[]>([]);
  const draft = ref<string[]>([]);
  const draftTarget = ref('');
  const confirmation = ref<Confirmation | null>(null);
  function confirm(choice: Omit<Confirmation, 'token'>): void {
    confirmation.value = { ...choice, token: String(++nextToken) };
  }
  const saving = ref(false);
  const failed = ref(false);
  const checking = ref(false);
  let disposed = false;
  let openTail = Promise.resolve();
  const dirty = computed(
    () => JSON.stringify(saved.value) !== JSON.stringify(draft.value),
  );
  const opaque = computed(() => {
    const keys = new Set(
      store.snapshot.value?.models.map((item) => item.key) ?? [],
    );
    return (
      new Set(draft.value).size !== draft.value.length ||
      draft.value.some((key) => !keys.has(key))
    );
  });
  const pending = computed(
    () =>
      saving.value ||
      checking.value ||
      Object.values(store.operations).some((item) => item.pending),
  );
  const blocked = computed(
    () =>
      !store.snapshot.value ||
      store.loading.value ||
      !!store.error.value ||
      !!store.snapshot.value.errors.models ||
      !!store.snapshot.value.errors.scope ||
      store.snapshot.value.targetId !== draftTarget.value ||
      !!store.operations.models?.uncertain ||
      checking.value,
  );
  const locked = computed(() => blocked.value || opaque.value);
  const stop = watch(
    store.snapshot,
    (snapshot) => {
      if (
        !snapshot ||
        saving.value ||
        checking.value ||
        dirty.value ||
        failed.value
      )
        return;
      saved.value = [...snapshot.enabledModels];
      draft.value = [...snapshot.enabledModels];
      draftTarget.value = snapshot.targetId;
    },
    { flush: 'sync' },
  );
  const matches = (...values: string[]): boolean =>
    values.join(' ').toLowerCase().includes(query.value.trim().toLowerCase());
  const available = (section: 'providers' | 'mcp' | 'packages'): boolean =>
    !native &&
    !!store.snapshot.value &&
    !store.loading.value &&
    !store.error.value &&
    !store.snapshot.value.errors[section] &&
    !pending.value &&
    !Object.values(store.operations).some((item) => item.uncertain);
  const view = computed<SettingsView>(() => {
    const snapshot = store.snapshot.value;
    const model = (id: string, index = -1): SettingsView['models'][number] => {
      const item = snapshot?.models.find((item) => item.key === id);
      return {
        id,
        name: item?.name ?? id,
        provider: item?.provider ?? 'Preserved rule',
        selected: draft.value.includes(id),
        canMoveUp: !locked.value && !saving.value && index > 0,
        canMoveDown:
          !locked.value &&
          !saving.value &&
          index >= 0 &&
          index + 1 < draft.value.length,
      };
    };
    return {
      open: open.value,
      token: token.value,
      page: page.value,
      native,
      loading: store.loading.value,
      pending: pending.value,
      error:
        store.error.value ||
        (snapshot && snapshot.targetId !== draftTarget.value
          ? 'The settings target changed. Close and reopen Settings before editing.'
          : ''),
      version: snapshot?.version ?? '',
      query: query.value,
      providerFilter: providerFilter.value,
      modelsTab: modelsTab.value,
      dirty: dirty.value,
      opaque: opaque.value,
      modelsLocked: locked.value || saving.value,
      canSave: dirty.value && !locked.value && !pending.value,
      capabilityErrors: {
        providers: snapshot?.errors.providers
          ? 'Providers could not be read. Check State to retry.'
          : '',
        models:
          snapshot?.errors.models || snapshot?.errors.scope
            ? 'Models could not be read. Check State before editing.'
            : '',
        mcps: snapshot?.errors.mcp
          ? 'Servers could not be read. Check State to retry.'
          : '',
        packages: snapshot?.errors.packages
          ? 'Packages could not be read. Check State to retry.'
          : '',
      },
      confirmation: confirmation.value,
      operations: Object.fromEntries(
        Object.entries(store.operations).map(([key, value]) => [
          key,
          { ...value },
        ]),
      ),
      providerOptions: (snapshot?.providers ?? []).map(({ id, name }) => ({
        id,
        name,
      })),
      providers: (snapshot?.providers ?? [])
        .filter((item) => matches(item.id, item.name))
        .map((item) => ({
          id: item.id,
          name: item.name,
          status: item.status,
          canLogin:
            available('providers') &&
            item.status === 'none' &&
            item.methods.some((method) => method.kind === 'oauth'),
          canLogout:
            available('providers') &&
            (item.status === 'oauth' || item.status === 'apiKey'),
        })),
      models: (snapshot?.models ?? [])
        .filter(
          (item) =>
            (!providerFilter.value || item.provider === providerFilter.value) &&
            matches(item.name, item.id, item.provider),
        )
        .map((item) => model(item.key)),
      shortlist: draft.value.map((id, index) => model(id, index)),
      servers: (snapshot?.servers ?? [])
        .filter((item) => matches(item.id, item.name))
        .map((item) => ({
          id: item.id,
          name: item.name,
          transport: item.transport,
          enabled: item.enabled,
          status: item.status,
          canToggle: available('mcp'),
          canLogin:
            available('mcp') && item.auth === 'oauth' && item.status === 'none',
          canLogout:
            available('mcp') &&
            item.auth === 'oauth' &&
            item.status === 'stored',
        })),
      packages: (snapshot?.packages ?? [])
        .filter((item) => matches(item.id, item.name))
        .map((item) => ({
          id: item.id,
          name: item.name,
          version: item.version ?? '',
          pinned: item.pinned,
          canUpdate:
            available('packages') &&
            item.installed &&
            !item.pinned &&
            item.kind !== 'local',
          canRemove: available('packages') && item.kind !== 'local',
          extensions: item.extensions.map((extension) => ({
            ...extension,
            canToggle: available('packages') && item.installed,
          })),
        })),
      sandboxControls: !native,
    };
  });
  function finishClose(): void {
    open.value = false;
    token.value = '';
    confirmation.value = null;
    store.close();
  }
  async function save(): Promise<void> {
    if (!view.value.canSave) return;
    const opening = token.value;
    const submitted = [...draft.value];
    saving.value = true;
    failed.value = false;
    const ok = await store.mutate('models', {
      kind: 'setModels',
      models: submitted,
    });
    if (token.value !== opening || !open.value) return;
    saving.value = false;
    failed.value = !ok;
    if (ok && store.snapshot.value?.targetId === draftTarget.value)
      saved.value = submitted;
  }
  async function refresh(): Promise<void> {
    if (pending.value || store.loading.value) return;
    const opening = token.value;
    const retained = dirty.value || failed.value ? [...draft.value] : null;
    checking.value = true;
    await store.refresh();
    if (opening !== token.value || !open.value) return;
    checking.value = false;
    const snapshot = store.snapshot.value;
    if (
      !snapshot ||
      store.error.value ||
      snapshot.errors.models ||
      snapshot.errors.scope ||
      (draftTarget.value && snapshot.targetId !== draftTarget.value)
    )
      return;
    saved.value = [...snapshot.enabledModels];
    draft.value = retained ?? [...snapshot.enabledModels];
    draftTarget.value = snapshot.targetId;
    failed.value = dirty.value;
  }
  async function mutate(key: string, request: SettingsMutation): Promise<void> {
    if (native || pending.value || store.loading.value || store.error.value)
      return;
    await store.mutate(key, request);
  }
  async function dispatch(action: SettingsAction): Promise<void> {
    // The dialog belongs to the app, not to a session generation. Check
    // each action against the live session, and the dialog by its own token.
    if (disposed || action.target !== currentTarget()) return;
    if (action.verb === 'open') {
      if (open.value) return;
      token.value = String(++nextToken);
      open.value = true;
      page.value = 'providers';
      query.value = '';
      providerFilter.value = '';
      modelsTab.value = 'shortlist';
      saved.value = [];
      draft.value = [];
      draftTarget.value = '';
      confirmation.value = null;
      saving.value = false;
      checking.value = false;
      failed.value = false;
      const opening = token.value;
      openTail = openTail.then(async () => {
        if (!open.value || disposed || token.value !== opening) return;
        await store.open();
        if (!open.value || disposed || token.value !== opening) store.close();
      });
      await openTail;
      return;
    }
    if (!open.value || action.token !== token.value) return;
    const id = action.id ?? '';
    if (confirmation.value) {
      if (action.verb === 'cancel' || action.verb === 'escape') {
        confirmation.value = null;
        return;
      }
      if (
        action.verb !== 'confirm' ||
        action.value !== confirmation.value.token
      )
        return;
      const choice = confirmation.value;
      confirmation.value = null;
      if (choice.kind === 'close') {
        finishClose();
        return;
      }
      if (choice.kind === 'reset') {
        if (blocked.value || pending.value) return;
        draft.value = [];
        await save();
        return;
      }
      // Revalidate IDs and capability flags after the confirmation, never trust its earlier row.
      await perform(choice.kind, choice.id, undefined, undefined, true);
      return;
    }
    switch (action.verb) {
      case 'close':
      case 'escape':
        if (dirty.value || pending.value)
          confirm({
            kind: 'close',
            id: '',
            label:
              'Discard unsaved changes and close? Pending changes may still finish.',
          });
        else finishClose();
        return;
      case 'cancel':
      case 'confirm':
        return;
      case 'page':
        if (action.page && pages.includes(action.page)) {
          page.value = action.page;
          query.value = '';
        }
        return;
      case 'search':
        query.value = (action.value ?? '').slice(0, 512);
        return;
      case 'provider-filter':
        if (
          !action.value ||
          store.snapshot.value?.models.some(
            (item) => item.provider === action.value,
          )
        )
          providerFilter.value = action.value ?? '';
        return;
      case 'models-tab':
        if (action.value === 'available' || action.value === 'shortlist')
          modelsTab.value = action.value;
        return;
      case 'refresh':
        await refresh();
        return;
      case 'models-save':
        await save();
        return;
      case 'models-reset':
        if (!blocked.value && !pending.value)
          confirm({
            kind: 'reset',
            id: '',
            label: opaque.value
              ? 'Remove preserved rules and use all available models?'
              : 'Clear the shortlist and use all available models?',
          });
        return;
      case 'model-toggle':
      case 'model-up':
      case 'model-down': {
        if (
          locked.value ||
          pending.value ||
          !store.snapshot.value?.models.some((item) => item.key === id)
        )
          return;
        const index = draft.value.indexOf(id);
        if (action.verb === 'model-toggle')
          draft.value =
            index < 0
              ? [...draft.value, id]
              : draft.value.filter((key) => key !== id);
        else {
          const destination = index + (action.verb === 'model-up' ? -1 : 1);
          if (index < 0 || destination < 0 || destination >= draft.value.length)
            return;
          const next = [...draft.value];
          next.splice(index, 1);
          next.splice(destination, 0, id);
          draft.value = next;
        }
        // Match Vue: shortlist mutations save immediately; a failed draft remains retryable.
        if (!failed.value) await save();
        return;
      }
      case 'fixture-read-failure':
        if (!native && !service) {
          sandbox.failRead();
          await refresh();
        }
        return;
      case 'fixture-write-failure':
        if (!native && !service) sandbox.failWrite();
        return;
      case 'fixture-opaque':
        if (!native && !service && !dirty.value && !pending.value) {
          sandbox.opaque();
          await refresh();
        }
        return;
      default:
        await perform(action.verb, id, action.value, action.enabled);
        return;
    }
  }
  async function perform(
    verb: string,
    id: string,
    value?: string,
    enabled?: boolean,
    confirmed = false,
  ): Promise<void> {
    if (native || pending.value) return;
    const snapshot = store.snapshot.value;
    if (!snapshot) return;
    const provider = view.value.providers.find((item) => item.id === id);
    const server = view.value.servers.find((item) => item.id === id);
    const pkg = view.value.packages.find((item) => item.id === id);
    // These destructive actions require a top-layer confirmation on their first invocation.
    if (
      [
        'provider-logout',
        'mcp-logout',
        'package-remove',
        'package-update',
      ].includes(verb) &&
      !confirmed
    ) {
      const allowed =
        verb === 'provider-logout'
          ? provider?.canLogout
          : verb === 'mcp-logout'
            ? server?.canLogout
            : verb === 'package-remove'
              ? pkg?.canRemove
              : pkg?.canUpdate;
      if (!allowed) return;
      confirm({
        kind: verb as Confirmation['kind'],
        id,
        label:
          verb === 'package-update'
            ? 'Update this package?'
            : verb === 'package-remove'
              ? 'Remove this package?'
              : 'Disconnect this account?',
      });
      return;
    }
    switch (verb) {
      case 'provider-login': {
        if (!provider?.canLogin) return;
        const method = snapshot.providers
          .find((item) => item.id === id)
          ?.methods.find((item) => item.kind === 'oauth');
        if (method)
          await mutate(`provider:${id}`, {
            kind: 'providerLogin',
            provider: id,
            method: method.id,
          });
        return;
      }
      case 'provider-logout':
        if (provider?.canLogout)
          await mutate(`provider:${id}`, {
            kind: 'providerLogout',
            provider: id,
          });
        return;
      case 'mcp-toggle':
        if (
          server?.canToggle &&
          typeof enabled === 'boolean' &&
          server.enabled !== enabled
        )
          await mutate(`mcp:${id}`, {
            kind: 'setMcpEnabled',
            server: id,
            enabled,
          });
        return;
      case 'mcp-login':
        if (server?.canLogin)
          await mutate(`mcp:${id}`, { kind: 'mcpLogin', server: id });
        return;
      case 'mcp-logout':
        if (server?.canLogout)
          await mutate(`mcp:${id}`, { kind: 'mcpLogout', server: id });
        return;
      case 'extension-toggle': {
        const extension = pkg?.extensions.find((item) => item.id === value);
        if (
          extension?.canToggle &&
          typeof enabled === 'boolean' &&
          enabled !== extension.enabled
        )
          await mutate(`package:${id}`, {
            kind: 'setExtension',
            package: id,
            extension: extension.id,
            enabled,
          });
        return;
      }
      case 'package-update':
        if (pkg?.canUpdate)
          await mutate(`package:${id}`, {
            kind: 'updatePackages',
            packages: [id],
          });
        return;
      case 'package-remove':
        if (pkg?.canRemove)
          await mutate(`package:${id}`, { kind: 'removePackage', package: id });
        return;
    }
  }
  function dispose(): void {
    disposed = true;
    stop();
    finishClose();
  }
  return { view, dispatch, dispose };
}

export {
  type SettingsPage,
  type SettingsVerb,
  type SettingsAction,
  type SettingsView,
  createSettings,
  createSettingsController,
};
