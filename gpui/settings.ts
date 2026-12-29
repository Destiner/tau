import { computed, ref, shallowRef, type ComputedRef } from '@vue/reactivity';

import { applyLocalModelScope } from '../src/composables/state';
import { useAgentSettings } from '../src/composables/useAgentSettings';
import {
  agentSettingsService,
  type SettingsMutation,
  type SettingsService,
} from '../src/lib/agent-settings/service';
import type { SettingsPackage } from '../src/lib/agent-settings/types';
import { watch } from '../src/lib/observation';
import { invalidateLocalSettingsResources } from '../src/lib/pi/settings-invalidation';

import {
  projectPackage,
  sameSource,
  sourcePrompt,
  standalone,
  updatable,
  type PackageRow,
  type SourceAction,
} from './settings/packages';
import { createProviderForms, type ProviderForm } from './settings/providers';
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
  | 'package-update-all'
  | 'retry'
  | 'refresh'
  | 'confirm'
  | 'cancel'
  | 'provider-key'
  | 'provider-submit'
  | 'provider-browser'
  | 'provider-cancel'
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
  formToken?: string;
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
    | 'provider-logout'
    | 'mcp-logout'
    | 'package-remove'
    | 'package-update';
  id: string;
  label: string;
  sources?: ReturnType<typeof sourcePrompt>['sources'];
  warning?: string;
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
  duplicates: boolean;
  modelsLocked: boolean;
  canSave: boolean;
  capabilityErrors: {
    providers: string;
    models: string;
    mcps: string;
    packages: string;
  };
  confirmation: Confirmation | null;
  providerManagement: boolean;
  providerForm: ProviderForm | null;
  operations: Record<string, OperationView>;
  providers: {
    id: string;
    name: string;
    status: string;
    configured: boolean;
    offersApiKey: boolean;
    canUseApiKey: boolean;
    loginLabel: string;
    canLogin: boolean;
    canLogout: boolean;
  }[];
  models: {
    id: string;
    name: string;
    provider: string;
    selected: boolean;
    canMoveUp: boolean;
    canMoveDown: boolean;
    known: boolean;
  }[];
  shortlist: SettingsView['models'];
  servers: {
    id: string;
    name: string;
    detail: string;
    auth: string;
    provider: string;
    enabled: boolean;
    status: string;
    canToggle: boolean;
    canLogin: boolean;
    canLogout: boolean;
  }[];
  packages: PackageRow[];
  canUpdateAll: boolean;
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
  dispose(): Promise<void>;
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
  const app = native && process.env.TAU_GPUI_RUNTIME === 'app';
  const sandbox = createSandboxSettings();
  const store = useAgentSettings(events, service ?? sandbox.service);
  const providers = createProviderForms(store, refresh);
  const open = ref(false);
  const token = ref('');
  const page = ref<SettingsPage>('providers');
  const modelQuery = ref('');
  const packageQuery = ref('');
  const query = computed(() =>
    page.value === 'packages'
      ? packageQuery.value
      : page.value === 'models'
        ? modelQuery.value
        : '',
  );
  // No API key or interactive answer can be retained for Retry.
  const retries = new Map<string, SettingsMutation & { value?: never }>();
  let sources: SettingsPackage[] = [];
  const updating = ref(false);
  const providerFilter = ref('');
  const modelsTab = ref<'shortlist' | 'available'>('shortlist');
  const saved = ref<string[]>([]);
  const draft = ref<string[]>([]);
  const draftTarget = ref('');
  const confirmation = shallowRef<Confirmation | null>(null);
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
  const duplicates = computed(
    () => new Set(draft.value).size !== draft.value.length,
  );
  const catalogue = computed(
    () => new Map(store.snapshot.value?.models.map((item) => [item.key, item])),
  );
  const pending = computed(
    () =>
      saving.value ||
      checking.value ||
      updating.value ||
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
      Object.values(store.operations).some((item) => item.uncertain) ||
      (pending.value && !saving.value) ||
      checking.value,
  );
  const locked = computed(() => blocked.value || duplicates.value);
  const stop = watch(
    store.snapshot,
    (snapshot) => {
      if (
        !snapshot ||
        saving.value ||
        checking.value ||
        dirty.value ||
        failed.value ||
        store.operations.models?.uncertain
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
    (!native || app) &&
    !!store.snapshot.value &&
    !store.loading.value &&
    !store.error.value &&
    store.snapshot.value.targetId === draftTarget.value &&
    !store.snapshot.value.errors[section] &&
    !pending.value &&
    !Object.values(store.operations).some((item) => item.uncertain);
  const view = computed<SettingsView>(() => {
    const snapshot = store.snapshot.value;
    const selected = new Set(draft.value);
    const model = (id: string, index = -1): SettingsView['models'][number] => {
      const item = catalogue.value.get(id);
      return {
        id,
        name: item?.name ?? id,
        provider: item?.provider ?? 'Not in catalogue',
        known: !!item,
        selected: selected.has(id),
        canMoveUp: !locked.value && index > 0,
        canMoveDown:
          !locked.value && index >= 0 && index + 1 < draft.value.length,
      };
    };
    const manageProviders = available('providers') && !providers.form.value;
    const manageServers = available('mcp');
    const managePackages = available('packages');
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
      duplicates: duplicates.value,
      modelsLocked: locked.value,
      canSave: dirty.value && !locked.value && !pending.value,
      capabilityErrors: {
        providers: snapshot?.errors.providers
          ? 'Provider connections could not be read.'
          : '',
        models:
          snapshot?.errors.models || snapshot?.errors.scope
            ? 'Models could not be read. Reopen Models to try again.'
            : '',
        mcps: snapshot?.errors.mcp ? 'MCP servers could not be read.' : '',
        packages: snapshot?.errors.packages
          ? 'Packages could not be read.'
          : '',
      },
      confirmation: confirmation.value,
      providerManagement: !native || app,
      providerForm: providers.form.value,
      operations: Object.fromEntries(
        Object.entries(store.operations).map(([key, value]) => [
          key,
          { ...value },
        ]),
      ),
      providers: (snapshot?.providers ?? [])
        .map((item) => {
          const oauth = item.methods.find((method) => method.kind === 'oauth');
          const offersApiKey =
            item.status !== 'oauth' &&
            item.status !== 'apiKey' &&
            item.methods.some((method) => method.kind === 'apiKey');
          return {
            id: item.id,
            name: item.name,
            status: item.status,
            configured: item.status !== 'none' && item.status !== 'unknown',
            offersApiKey,
            canUseApiKey: manageProviders && offersApiKey,
            loginLabel: item.status === 'external' ? '' : (oauth?.label ?? ''),
            canLogin:
              manageProviders &&
              (item.status === 'none' || item.status === 'unknown') &&
              !!oauth,
            canLogout:
              manageProviders &&
              (item.status === 'oauth' || item.status === 'apiKey'),
          };
        })
        .sort((a, b) => Number(b.configured) - Number(a.configured)),
      models: (snapshot?.models ?? [])
        .filter(
          (item) =>
            (!providerFilter.value || item.provider === providerFilter.value) &&
            matches(item.name, item.provider, item.id, item.key),
        )
        .map((item) => model(item.key)),
      shortlist: draft.value.map((id, index) => model(id, index)),
      servers: (snapshot?.servers ?? []).map((item) => {
        const transport =
          item.transport === 'http'
            ? 'HTTP'
            : item.transport === 'stdio'
              ? 'stdio'
              : 'Unknown transport';
        const status =
          item.auth === 'none'
            ? ''
            : item.auth === 'provider'
              ? (snapshot?.providers.find((p) => p.id === item.provider)
                  ?.name ?? 'Provider') + ' account'
              : item.auth === 'external'
                ? 'External'
                : item.auth === 'unsupported'
                  ? 'Sign-in unavailable'
                  : item.status === 'stored'
                    ? 'Account'
                    : item.status === 'unknown'
                      ? 'Unknown'
                      : 'Not signed in';
        const key = 'mcp:' + item.id;
        const pendingRequest = store.operations[key]?.pending
          ? retries.get(key)
          : undefined;
        return {
          id: item.id,
          name: item.name,
          detail: [transport, status].filter(Boolean).join(' · '),
          auth: item.auth,
          provider: item.provider ?? '',
          status: item.status,
          enabled:
            pendingRequest?.kind === 'setMcpEnabled'
              ? pendingRequest.enabled
              : item.enabled,
          canToggle: manageServers,
          canLogin:
            !native &&
            manageServers &&
            item.auth === 'oauth' &&
            item.status === 'none',
          canLogout:
            !native &&
            manageServers &&
            item.auth === 'oauth' &&
            item.status === 'stored',
        };
      }),
      packages: (snapshot?.packages ?? []).flatMap((item) => {
        const key = 'package:' + item.id;
        const op = store.operations[key];
        const request = retries.get(key);
        const toggle = request?.kind === 'setExtension' ? request : undefined;
        return projectPackage(
          item,
          packageQuery.value,
          !managePackages,
          op?.error || op?.uncertain ? (toggle?.extension ?? '') : undefined,
          op?.pending && toggle
            ? { id: toggle.extension, enabled: toggle.enabled }
            : undefined,
        );
      }),
      canUpdateAll: managePackages && !!snapshot?.packages.some(updatable),
      sandboxControls: !native,
    };
  });
  function finishClose(): Promise<void> {
    open.value = false;
    token.value = '';
    confirmation.value = null;
    providers.clear();
    retries.clear();
    sources = [];
    updating.value = false;
    return store.close();
  }
  async function save(): Promise<void> {
    if (!view.value.canSave) return;
    const opening = token.value;
    // Keep edits optimistic while a previous write is outstanding. Resolve the
    // latest order only after Pi confirms the preceding revision.
    do {
      const submitted = [...draft.value];
      saving.value = true;
      failed.value = false;
      const ok = await store.mutate('models', {
        kind: 'setModels',
        models: submitted,
      });
      if (token.value !== opening || !open.value) return;
      saving.value = false;
      if (!ok || store.snapshot.value?.targetId !== draftTarget.value) {
        failed.value = true;
        // A lost acknowledgement may still mean the write succeeded. Read once, never replay.
        if (store.operations.models?.uncertain) await refresh();
        return;
      }
      saved.value = submitted;
    } while (view.value.canSave);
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
  async function mutate(
    key: string,
    request: Exclude<SettingsMutation, { kind: 'providerLogin' }>,
  ): Promise<void> {
    if (
      (native && !app) ||
      (native && ['mcpLogin', 'mcpLogout'].includes(request.kind)) ||
      pending.value ||
      store.loading.value ||
      store.error.value
    )
      return;
    const opening = token.value;
    retries.set(key, request);
    await store.mutate(key, request);
    if (
      token.value === opening &&
      key.startsWith('provider:') &&
      store.operations[key]?.uncertain
    )
      await refresh();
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
      modelQuery.value = '';
      packageQuery.value = '';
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
    if (confirmation.value && action.verb !== 'close') {
      if (action.verb === 'cancel' || action.verb === 'escape') {
        confirmation.value = null;
        sources = [];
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
      if (
        choice.kind === 'package-update' ||
        choice.kind === 'package-remove'
      ) {
        await applySources(choice.kind, action.target);
        return;
      }
      // Revalidate IDs and capability flags after the confirmation, never trust its earlier row.
      await perform(choice.kind, choice.id, undefined, undefined, true);
      return;
    }
    if (
      providers.form.value &&
      action.verb !== 'close' &&
      action.verb !== 'fixture-write-failure'
    ) {
      if (action.verb === 'escape') return;
      await providers.dispatch(action);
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
          if (
            action.page === 'models' &&
            view.value.capabilityErrors.models &&
            !store.error.value
          )
            await refresh();
        }
        return;
      case 'search':
        if (page.value === 'models')
          modelQuery.value = (action.value ?? '').slice(0, 512);
        if (page.value === 'packages')
          packageQuery.value = (action.value ?? '').slice(0, 512);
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
      case 'package-update':
      case 'package-update-all':
      case 'package-remove':
        askSources(action.verb, id);
        return;
      case 'retry':
        await retry(id);
        return;
      case 'model-toggle':
      case 'model-up':
      case 'model-down': {
        if (
          locked.value ||
          !id ||
          (action.verb === 'model-toggle' && !catalogue.value.has(id))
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
        // Shortlist mutations save immediately; a failed draft remains retryable.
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
    if ((native && !app) || pending.value) return;
    const snapshot = store.snapshot.value;
    if (!snapshot) return;
    if (verb.startsWith('provider-') && page.value !== 'providers') return;
    const provider = view.value.providers.find((item) => item.id === id);
    const server = view.value.servers.find((item) => item.id === id);

    // These destructive actions require a top-layer confirmation on their first invocation.
    if (!confirmed && (verb === 'provider-logout' || verb === 'mcp-logout')) {
      const isProvider = verb === 'provider-logout';
      if (!(isProvider ? provider?.canLogout : server?.canLogout)) return;
      confirm({
        kind: verb,
        id,
        label:
          isProvider && provider?.status === 'apiKey'
            ? 'Remove API key?'
            : 'Sign out?',
      });
      return;
    }
    switch (verb) {
      case 'provider-key':
      case 'provider-login': {
        const key = verb === 'provider-key';
        if (!(key ? provider?.canUseApiKey : provider?.canLogin)) return;
        const method = snapshot.providers
          .find((item) => item.id === id)
          ?.methods.find((item) => item.kind === (key ? 'apiKey' : 'oauth'));
        if (!method) return;
        retries.set('provider:' + id, {
          kind: 'providerLogin',
          provider: id,
          method: method.id,
        });
        await providers.start(id, method);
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
        const pkg = snapshot.packages.find((item) => item.id === id);
        const extension = pkg?.extensions.find((item) => item.id === value);
        if (
          available('packages') &&
          pkg?.installed &&
          extension &&
          typeof enabled === 'boolean' &&
          enabled !== extension.enabled
        )
          await mutate('package:' + id, {
            kind: 'setExtension',
            package: id,
            extension: extension.id,
            enabled,
          });
        return;
      }
    }
  }
  function askSources(
    verb: SourceAction | 'package-update-all',
    id: string,
  ): void {
    if (!available('packages')) return;
    const kind = verb === 'package-update-all' ? 'package-update' : verb;
    sources = (store.snapshot.value?.packages ?? []).filter(
      (item) =>
        (verb === 'package-update-all' || item.id === id) &&
        (kind === 'package-update' ? updatable(item) : !standalone(item)),
    );
    if (!sources.length) return;
    confirm({ kind, id, ...sourcePrompt(kind, sources) });
  }
  async function applySources(
    kind: SourceAction,
    target: string,
  ): Promise<void> {
    if (!available('packages')) return;
    const opening = token.value;
    const items = sources;
    const settingsTarget = draftTarget.value;
    sources = [];
    updating.value = true;
    try {
      // Never replay an earlier success when a later source needs a retry.
      for (const before of items) {
        const snapshot = store.snapshot.value;
        if (
          !snapshot ||
          snapshot.targetId !== settingsTarget ||
          !open.value ||
          token.value !== opening ||
          target !== currentTarget() ||
          snapshot.errors.packages ||
          store.error.value ||
          Object.values(store.operations).some((item) => item.uncertain)
        )
          break;
        const item = snapshot.packages.find((item) => item.id === before.id);
        if (
          !item ||
          !sameSource(before, item) ||
          (kind === 'package-update' ? !updatable(item) : standalone(item))
        )
          continue;
        const key = 'package:' + item.id;
        const request: SettingsMutation =
          kind === 'package-update'
            ? { kind: 'updatePackages', packages: [item.id] }
            : { kind: 'removePackage', package: item.id };
        retries.set(key, request);
        await store.mutate(key, request);
      }
    } finally {
      if (token.value === opening) updating.value = false;
    }
  }
  async function retry(key: string): Promise<void> {
    if (
      (native && !app) ||
      pending.value ||
      !store.operations[key]?.error ||
      store.operations[key]?.uncertain
    )
      return;
    const request = retries.get(key);
    if (!request) return;
    switch (request.kind) {
      case 'updatePackages':
        askSources('package-update', request.packages[0] ?? '');
        break;
      case 'removePackage':
        askSources('package-remove', request.package);
        break;
      case 'setExtension':
        await perform(
          'extension-toggle',
          request.package,
          request.extension,
          request.enabled,
        );
        break;
      case 'providerLogin': {
        const method = store.snapshot.value?.providers
          .find((item) => item.id === request.provider)
          ?.methods.find((item) => item.id === request.method);
        if (method)
          await perform(
            method.kind === 'apiKey' ? 'provider-key' : 'provider-login',
            request.provider,
          );
        break;
      }
      case 'providerLogout':
        await perform('provider-logout', request.provider);
        break;
      case 'setMcpEnabled':
        await perform('mcp-toggle', request.server, undefined, request.enabled);
        break;
      case 'mcpLogin':
        await perform('mcp-login', request.server);
        break;
      case 'mcpLogout':
        await perform('mcp-logout', request.server);
        break;
    }
  }
  function dispose(): Promise<void> {
    disposed = true;
    stop();
    providers.stop();
    return finishClose();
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
