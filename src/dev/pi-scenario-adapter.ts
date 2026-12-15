import type { InvokeArgs } from '@tauri-apps/api/core';
import { emit } from '@tauri-apps/api/event';
import { mockIPC, mockWindows } from '@tauri-apps/api/mocks';
import { nextTick } from 'vue';

import {
  PiScenarioEngine,
  type PiScenarioGateState,
  type PiScenarioMetadata,
  type PiScenarioTimelineEntry,
  type ResolvedPiOutput,
} from '../../tests/support/pi-scenario';
import {
  AttachmentTransferPeer,
  type AttachmentTransferSnapshot,
} from '../../tests/support/pi-scenario/attachment-transfer';
import {
  findPiScenario,
  piScenarioCatalogue,
} from '../../tests/support/pi-scenario/catalogue';
import { extensionSuccessCases } from '../../tests/support/pi-scenario/extension-success';
import {
  iosRemoteChild,
  iosRemoteHome,
  iosRemoteProjectName,
  iosRemoteRoot,
  iosSshOtherDestination,
  iosSshOtherFingerprint,
  iosSshSavedSetup,
  newRemoteSession,
} from '../../tests/support/pi-scenario/ios-remote-project';
import {
  manualRemoteConnection,
  manualRemoteDirectory,
  targetProjectPath,
  targetRemoteChild,
  targetRemoteConnection,
  targetRemoteDestination,
  targetRemoteDirectory,
} from '../../tests/support/pi-scenario/project-opening';
import {
  state,
  type RemoteDirectoryListing,
  type SshDestination,
  type WorkspaceSnapshot,
} from '../composables/state';
import isIosTarget from '../lib/native-target';
import type { PiBridgeEvent } from '../lib/pi/bridge';

import { createCloudCommandHandler } from './cloud-fixture';

interface ScenarioVerification {
  ok: boolean;
  error?: string;
  timeline: readonly PiScenarioTimelineEntry[];
}

interface BrowserPiScenarioApi {
  scenario(): PiScenarioMetadata;
  verify(): ScenarioVerification;
  timeline(): readonly PiScenarioTimelineEntry[];
  nativeInvocationCount(command: string): number;
  hasRegisteredSession(sessionId: string): boolean;
  gates(): readonly PiScenarioGateState[];
  waitForGate(name: string): Promise<void>;
  releaseGate(name: string): Promise<void>;
  attachments(): AttachmentTransferSnapshot | undefined;
  releaseAttachments(): Promise<void>;
}

interface StartPiArgs {
  runtimeId: string;
  projectPath: string;
  sessionPath: string | null;
}

interface StartPiRemoteArgs {
  runtimeId: string;
  connectionString: string;
  workingDirectory: string;
  sessionPath: string | null;
}

interface SendPiArgs {
  runtimeId: string;
  request: Record<string, unknown>;
}

interface RegisterSessionArgs {
  projectPath: string;
  sessionId: string;
  sessionPath: string;
  sessionName: string;
  adopted: boolean;
}

interface SetActiveSessionArgs {
  projectPath: string;
  sessionId: string;
}

interface NativeSessionIdentity {
  id: string;
  path: string;
  name: string;
  adopted?: boolean;
}

declare global {
  interface Window {
    __TAU_PI_SCENARIO__?: BrowserPiScenarioApi;
  }
}

const PROJECT_PATH = '/fixture/tau-project';
const OTHER_PROJECT_PATH = '/fixture/other-project';
const SECOND_PROJECT_PATH = OTHER_PROJECT_PATH;
const TARGET_PROJECT_PATH = targetProjectPath;
const REMOTE_CONNECTION = 'ssh fixture@example';
const REMOTE_WORKING_DIRECTORY = '/remote/tau-project';
const TARGET_REMOTE_HOST = 'resolved-target';
const TARGET_REMOTE_REPLAY = 'ssh -p 2222 target@example';
const SESSION_ID = 'session-main';
const SESSION_PATH = `${PROJECT_PATH}/session-main.jsonl`;
const MAIN_SESSION = { id: SESSION_ID, path: SESSION_PATH, name: 'Main' };
const BACKUP_SESSION = {
  id: 'session-backup',
  path: `${PROJECT_PATH}/session-backup.jsonl`,
  name: 'Backup',
};
const SECOND_PROJECT_SESSION = {
  id: 'session-other-main',
  path: `${SECOND_PROJECT_PATH}/session-other-main.jsonl`,
  name: 'Other Main',
};
const OTHER_PROJECT_SESSION = {
  id: 'session-other-project',
  path: `${OTHER_PROJECT_PATH}/session-other-project.jsonl`,
  name: 'Other project',
};
const TARGET_PROJECT_SESSION = {
  id: 'session-target',
  path: `${TARGET_PROJECT_PATH}/session-target.jsonl`,
  name: 'Target',
};
const SIDEBAR_METADATA_ARCHIVES = [
  { projectPath: PROJECT_PATH, session: BACKUP_SESSION },
  { projectPath: OTHER_PROJECT_PATH, session: OTHER_PROJECT_SESSION },
] as const;
const REPLACEMENT_SESSION = {
  id: 'session-plan-42',
  path: `${PROJECT_PATH}/session-plan-42.jsonl`,
  name: '42 • plan',
};
const PLAN_SESSION = {
  id: 'session-plan',
  path: `${PROJECT_PATH}/session-plan.jsonl`,
  name: 'docs · RHI-6267 · Plan',
};
const IMPLEMENT_SESSION = {
  id: 'session-implement',
  path: `${PROJECT_PATH}/session-implement.jsonl`,
  name: 'docs · RHI-6267 · Implement',
};
const COMMAND_SESSION = {
  id: 'session-mcp',
  path: '/fixture/mission/sessions/session-mcp.jsonl',
  name: 'MCP workflow',
};
const FIRST_PROMPT_SESSION = {
  id: 'session-first-prompt',
  path: `${PROJECT_PATH}/session-first-prompt.jsonl`,
  name: 'First prompt',
};
const ARCHIVED_SESSION = {
  id: 'session-archived',
  path: `${PROJECT_PATH}/session-archived.jsonl`,
  name: 'Older archived work',
};
const iosSshPublicKey =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const iosRemoteSession = {
  id: newRemoteSession.sessionId,
  path: newRemoteSession.sessionFile,
  name: newRemoteSession.sessionName,
};

const REQUIRED_NATIVE_COUNTS = {
  'extension-success': {
    load_workspace: 1,
    read_model_scope: 1,
    register_session: 1 + 2 * extensionSuccessCases.length,
    set_active_session: 0,
  },
  'reload-resources': {
    load_workspace: 1,
    read_model_scope: 2,
    register_session: 4,
    set_active_session: 8,
  },
  'reload-rejected': {
    load_workspace: 1,
    read_model_scope: 1,
    register_session: 1,
    set_active_session: 1,
  },
  'reload-busy': {
    load_workspace: 1,
    read_model_scope: 1,
    register_session: 2,
    set_active_session: 2,
  },
  'empty-workspace': {
    load_workspace: 1,
    'plugin:dialog|open': isIosTarget ? 0 : 1,
  },
  'project-opening': {
    load_workspace: 1,
  },
  'ios-remote-project': {
    load_workspace: 1,
  },
  'saved-session-bootstrap': {
    load_workspace: 1,
    read_model_scope: 1,
    register_session: 1,
    set_active_session: 1,
  },
  'palette-settings': {
    load_workspace: 1,
    read_model_scope: 1,
    register_session: 1,
    set_active_session: 1,
  },
  'palette-settings-off': {
    load_workspace: 1,
    read_model_scope: 1,
    register_session: 1,
    set_active_session: 1,
  },
  'palette-settings-unavailable': {
    load_workspace: 1,
    read_model_scope: 1,
    register_session: 1,
    set_active_session: 1,
  },
  'palette-settings-empty': {
    load_workspace: 1,
    read_model_scope: 1,
    register_session: 1,
    set_active_session: 1,
  },
  'palette-settings-confirm': {
    load_workspace: 1,
    read_model_scope: 1,
    register_session: 2,
    set_active_session: 1,
  },
  'palette-settings-sessions': {
    load_workspace: 1,
    read_model_scope: 2,
    register_session: 2,
    set_active_session: 3,
  },
  'command-list-scrolling': {
    load_workspace: 1,
    read_model_scope: 1,
    register_session: 1,
    set_active_session: 1,
  },
  'saved-session-message-queue': {
    load_workspace: 1,
    read_model_scope: 1,
    register_session: 2,
    set_active_session: 2,
  },
  'saved-session-queue-pills': {
    load_workspace: 1,
    read_model_scope: 1,
    register_session: 1,
    set_active_session: 1,
  },
  'saved-session-queue-rejection': {
    load_workspace: 1,
    read_model_scope: 1,
    register_session: 2,
    set_active_session: 2,
  },
  'saved-session-steering-boundary': {
    load_workspace: 1,
    read_model_scope: 1,
    register_session: 4,
    set_active_session: 4,
  },
  'saved-session-auto-retry': {
    load_workspace: 1,
    read_model_scope: 1,
    register_session: 1,
    set_active_session: 1,
  },
  'saved-session-history': {
    load_workspace: 1,
    read_model_scope: 1,
    register_session: 1,
    set_active_session: 1,
  },
  'saved-session-long-history': {
    load_workspace: 1,
    read_model_scope: 1,
    register_session: 1,
    set_active_session: 1,
  },
  'saved-session-short-history': {
    load_workspace: 1,
    read_model_scope: 1,
    register_session: 1,
    set_active_session: 1,
  },
  'saved-session-extension-prompt': {
    load_workspace: 1,
    read_model_scope: 1,
    register_session: 1,
    set_active_session: 1,
  },
  'saved-session-extension-prompt-project-switching': {
    load_workspace: 1,
    read_model_scope: 2,
    register_session: 2,
    set_active_session: 2,
  },
  'saved-session-notice-boundaries': {
    load_workspace: 1,
    read_model_scope: 2,
    register_session: 7,
    set_active_session: 3,
  },
  'saved-session-extension-select-while-typing': {
    load_workspace: 1,
    read_model_scope: 1,
    register_session: 1,
    set_active_session: 1,
  },
  'saved-session-extension-prompt-cycling': {
    load_workspace: 1,
    read_model_scope: 2,
    register_session: 2,
    set_active_session: 2,
  },
  'saved-session-extension-input': {
    load_workspace: 1,
    read_model_scope: 1,
    register_session: 1,
    set_active_session: 0,
  },
  'saved-session-extension-editor': {
    load_workspace: 1,
    read_model_scope: 1,
    register_session: 1,
    set_active_session: 0,
  },
  'saved-session-extension-input-navigation': {
    load_workspace: 1,
    read_model_scope: 1,
    register_session: 1,
    set_active_session: 1,
  },
  'saved-session-extension-editor-navigation': {
    load_workspace: 1,
    read_model_scope: 1,
    register_session: 1,
    set_active_session: 1,
  },
  'empty-session-extension-prompt': {
    load_workspace: 1,
    read_model_scope: 1,
    register_session: 1,
    set_active_session: 1,
  },
  'saved-session-extension-prompt-escape-cancellation': {
    load_workspace: 1,
    read_model_scope: 1,
    register_session: 1,
    set_active_session: 1,
  },
  'saved-session-conversation': {
    load_workspace: 1,
    read_model_scope: 1,
    register_session: 3,
    set_active_session: 3,
  },
  'saved-session-compaction': {
    load_workspace: 1,
    read_model_scope: 1,
    register_session: 5,
    set_active_session: 5,
  },
  'saved-session-compaction-notifications': {
    load_workspace: 1,
    read_model_scope: 1,
    register_session: 1,
    set_active_session: 1,
  },
  'saved-session-prompt-admission': {
    load_workspace: 1,
    read_model_scope: 1,
    register_session: 5,
    set_active_session: 5,
  },
  'saved-session-stale-generation': {
    load_workspace: 1,
    read_model_scope: 1,
    register_session: 2,
    set_active_session: 2,
  },
  'saved-session-command-replacement': {
    load_workspace: 1,
    read_model_scope: 2,
    register_session: 4,
    set_active_project: 1,
    set_active_session: 7,
  },
  'plan-implement-replacement': {
    load_workspace: 1,
    read_model_scope: 3,
    register_session: 5,
    set_active_project: 1,
    set_active_session: 9,
  },
  'delayed-successor-verification': {
    load_workspace: 1,
    read_model_scope: 2,
    register_session: 5,
    set_active_session: 10,
  },
  'phantom-command-registration': {
    load_workspace: 1,
    read_model_scope: 2,
    register_session: 3,
    set_active_project: 1,
    set_active_session: 3,
  },
  'phantom-first-prompt-registration': {
    load_workspace: 1,
    read_model_scope: 2,
    register_session: 3,
    set_active_project: 1,
    set_active_session: 3,
  },
  'phantom-command-replacement': {
    load_workspace: 1,
    read_model_scope: 2,
    register_session: 3,
    set_active_project: 1,
    set_active_session: 5,
  },
  'phantom-command-only': {
    load_workspace: 1,
    read_model_scope: 2,
    register_session: 1,
    set_active_project: 1,
    set_active_session: 2,
  },
  'cross-project-sidebar-metadata-actions': {
    load_workspace: 1,
    read_model_scope: 1,
    start_pi: 1,
    stop_pi: 0,
    register_session: 1,
    set_active_session: 1,
    archive_session: 2,
    unarchive_session: 1,
  },
  'archived-sessions-review': {
    load_workspace: 1,
    [isIosTarget ? 'read_remote_model_scope' : 'read_model_scope']: 2,
    register_session: 2,
    set_active_session: 3,
    unarchive_session: 1,
  },
  'saved-session-unacknowledged-abort': {
    load_workspace: 1,
    read_model_scope: 1,
    register_session: 3,
    set_active_session: 3,
  },
  'remote-phantom-prompt-process-exit': {
    load_workspace: 1,
    read_remote_model_scope: 3,
    start_pi_remote: 3,
    register_session: 1,
    set_active_project: 1,
    set_active_session: 2,
  },
  'remote-saved-session-process-exit': {
    load_workspace: 1,
    read_remote_model_scope: 2,
    start_pi_remote: 2,
    register_session: 2,
    set_active_session: 2,
  },
  'saved-session-bootstrap-process-exit': {
    load_workspace: 1,
    read_model_scope: 2,
    register_session: 1,
    set_active_session: 1,
  },
  'saved-session-prompt-process-exit': {
    load_workspace: 1,
    read_model_scope: 3,
    register_session: 4,
    set_active_session: 6,
  },
} as const;

const initialWorkspace: WorkspaceSnapshot = {
  activeProjectPath: PROJECT_PATH,
  piPath: '/fixture/bin/pi',
  recentSshDestinations: [],
  projects: [
    {
      path: PROJECT_PATH,
      name: 'Tau fixture',
      workingDirectory: PROJECT_PATH,
      collapsed: false,
      selected: true,
      sessions: [
        {
          id: SESSION_ID,
          path: SESSION_PATH,
          title: 'Main',
          lastActive: '2026-01-02T03:04:05.000Z',
          lastUserMessageAt: 0,
          sortAt: 1,
          archived: false,
          selected: true,
        },
      ],
    },
  ],
};

function scenarioWorkspace(scenarioName: string): WorkspaceSnapshot {
  const workspace = structuredClone(initialWorkspace);
  if (
    scenarioName === 'empty-workspace' ||
    scenarioName === 'ios-remote-project'
  ) {
    if (isIosTarget || scenarioName === 'ios-remote-project')
      workspace.piPath = null;
    workspace.activeProjectPath = '';
    workspace.projects = [];
    return workspace;
  }
  if (scenarioName === 'project-opening') {
    const remote = projectOpeningMode() === 'remote';
    workspace.projects.push({
      path: TARGET_PROJECT_PATH,
      name: 'Target fixture',
      workingDirectory: remote ? targetRemoteDirectory : TARGET_PROJECT_PATH,
      connectionString: remote ? targetRemoteConnection : undefined,
      collapsed: true,
      selected: false,
      sessions: [
        {
          id: TARGET_PROJECT_SESSION.id,
          path: TARGET_PROJECT_SESSION.path,
          title: TARGET_PROJECT_SESSION.name,
          lastActive: '2026-01-02T03:04:03.000Z',
          lastUserMessageAt: 0,
          sortAt: 0,
          archived: false,
          selected: true,
        },
      ],
    });
  }
  if (scenarioName === 'saved-session-extension-prompt-project-switching') {
    workspace.projects.push({
      path: SECOND_PROJECT_PATH,
      name: 'Other fixture',
      workingDirectory: SECOND_PROJECT_PATH,
      collapsed: false,
      selected: false,
      sessions: [
        {
          id: SECOND_PROJECT_SESSION.id,
          path: SECOND_PROJECT_SESSION.path,
          title: SECOND_PROJECT_SESSION.name,
          lastActive: '2026-01-02T03:04:04.000Z',
          lastUserMessageAt: 0,
          sortAt: 0,
          archived: false,
          selected: false,
        },
      ],
    });
  }
  if (
    scenarioName === 'saved-session-prompt-process-exit' ||
    scenarioName === 'attachments-navigation' ||
    scenarioName === 'saved-session-extension-prompt-cycling' ||
    scenarioName === 'saved-session-notice-boundaries' ||
    scenarioName === 'cross-project-sidebar-metadata-actions' ||
    scenarioName === 'reload-resources' ||
    scenarioName === 'saved-session-command-replacement' ||
    scenarioName === 'plan-implement-replacement' ||
    scenarioName === 'delayed-successor-verification' ||
    scenarioName === 'palette-settings-sessions'
  ) {
    workspace.projects[0]?.sessions.push({
      id: BACKUP_SESSION.id,
      path: BACKUP_SESSION.path,
      title: BACKUP_SESSION.name,
      lastActive: '2026-01-02T03:04:04.000Z',
      lastUserMessageAt: 0,
      sortAt: 0,
      archived: false,
      selected: false,
    });
  }
  if (scenarioName === 'cross-project-sidebar-metadata-actions') {
    workspace.projects.push({
      path: OTHER_PROJECT_PATH,
      name: 'Other fixture',
      workingDirectory: OTHER_PROJECT_PATH,
      collapsed: false,
      selected: false,
      sessions: [
        {
          id: OTHER_PROJECT_SESSION.id,
          path: OTHER_PROJECT_SESSION.path,
          title: OTHER_PROJECT_SESSION.name,
          lastActive: '2026-01-02T03:04:03.000Z',
          lastUserMessageAt: 0,
          sortAt: 0,
          archived: false,
          selected: false,
        },
      ],
    });
  }
  if (
    scenarioName === 'remote-phantom-prompt-process-exit' ||
    scenarioName === 'remote-saved-session-process-exit' ||
    scenarioName === 'attachments-ssh'
  ) {
    const project = workspace.projects[0];
    if (!project) throw new Error('Remote scenario requires a project.');
    project.connectionString = REMOTE_CONNECTION;
    project.workingDirectory = REMOTE_WORKING_DIRECTORY;
    workspace.piPath = null;
  }
  if (scenarioName === 'archived-sessions-review') {
    const project = workspace.projects[0];
    if (isIosTarget && project) {
      project.connectionString = REMOTE_CONNECTION;
      project.workingDirectory = REMOTE_WORKING_DIRECTORY;
      workspace.piPath = null;
    }

    for (let index = 0; index < 60; index++) {
      project?.sessions.push({
        id: `archive-filler-${index}`,
        path: `${PROJECT_PATH}/archive-filler-${index}.jsonl`,
        title: `Archived fixture ${index}`,
        lastActive: 'recently',
        lastUserMessageAt: 0,
        sortAt: Date.now() + 61 - index,
        archived: true,
        selected: false,
      });
    }
    project?.sessions.push({
      id: ARCHIVED_SESSION.id,
      path: ARCHIVED_SESSION.path,
      title: ARCHIVED_SESSION.name,
      model: 'alpha',
      lastActive: '2026-01-02T03:04:03.000Z',
      lastUserMessageAt: 0,
      // Agent-only activity has no user-message timestamp, but must still
      // appear with its current effective activity time.
      sortAt: Date.now(),
      archived: true,
      selected: false,
    });
  }
  return workspace;
}

function projectOpeningMode(): 'local' | 'remote' {
  const mode = new URLSearchParams(globalThis.location.search).get(
    'project-opening',
  );
  if (mode === 'local' || mode === 'remote') return mode;
  throw new Error('Project opening fixture requires a local or remote mode.');
}

function projectOpeningTarget(
  workspace: WorkspaceSnapshot,
): WorkspaceSnapshot['projects'][number] {
  const target = workspace.projects.find(
    (project) => project.path === TARGET_PROJECT_PATH,
  );
  if (!target)
    throw new Error('Project opening fixture requires a target project.');
  return structuredClone({ ...target, selected: true });
}

function sameDestination(
  left: SshDestination,
  right: Record<string, unknown>,
): boolean {
  return (
    left.host === right.host &&
    left.user === right.user &&
    left.port === right.port
  );
}

function targetConnection(
  args: Record<string, unknown>,
  command: string,
): string {
  const connectionString = requiredString(args, 'connectionString', command);
  if (
    connectionString !== targetRemoteConnection &&
    connectionString !== TARGET_REMOTE_REPLAY
  ) {
    throw new Error(`${command} did not use the fixture destination and port.`);
  }
  return connectionString;
}

function iosRemoteListing(
  workingDirectory: string,
  connectionString = iosSshSavedSetup.connectionString,
): RemoteDirectoryListing {
  return {
    connectionString,
    host: 'build.example',
    workingDirectory,
    directories:
      workingDirectory === iosRemoteHome
        ? [{ name: iosRemoteProjectName, path: iosRemoteRoot }]
        : workingDirectory === iosRemoteRoot
          ? [{ name: 'src', path: iosRemoteChild }]
          : [],
  };
}

function requireIosRemoteConnection(
  args: Record<string, unknown>,
  command: string,
): void {
  requireEqual(
    requiredString(args, 'connectionString', command),
    iosSshSavedSetup.connectionString,
    `${command}.connectionString`,
  );
}

function iosRemoteRegistration(
  id: unknown,
  registeredIds: Set<string>,
): NativeSessionIdentity {
  if (id === MAIN_SESSION.id) return MAIN_SESSION;
  if (id === BACKUP_SESSION.id) return BACKUP_SESSION;
  if (id === iosRemoteSession.id)
    return {
      ...iosRemoteSession,
      adopted: !registeredIds.has(iosRemoteSession.id),
    };
  throw new Error('The iOS flow registered an unexpected session.');
}

function installPiScenarioAdapter(scenarioName: string): void {
  const cloudCommand = createCloudCommandHandler(true);
  const scenario = findPiScenario(scenarioName);
  const search = new URLSearchParams(globalThis.location.search);
  const ownershipDelay = Number(search.get('ownership-delay') ?? 0);
  const recentSshFixture = search.get('recent-ssh');
  if (!scenario) {
    throw new Error(
      `Unknown browser Pi scenario ${JSON.stringify(scenarioName)}. Available: ${piScenarioCatalogue()
        .map(({ name }) => name)
        .join(', ')}.`,
    );
  }

  const iosRemoteFlow = scenarioName === 'ios-remote-project';
  const iosSshSetupMode = search.get('ios-ssh-setup');
  const iosSshFailure = search.get('ios-ssh-failure');
  const iosTrustedHosts = new Map<string, string>();
  let iosSshSetup = iosRemoteFlow || iosSshSetupMode ? iosSshSavedSetup : null;
  if (iosSshSetup) {
    iosTrustedHosts.set(
      iosSshSetup.connectionString,
      iosSshSetup.hostFingerprint,
    );
  }
  const engine = new PiScenarioEngine(scenario);
  const attachmentGenerations = new Map<string, number>();
  const attachmentPeer = scenarioName.startsWith('attachments-')
    ? new AttachmentTransferPeer(scenarioName, async (runtimeId, frame) => {
        const generation = attachmentGenerations.get(runtimeId);
        if (generation === undefined)
          throw new Error('Unknown attachment runtime.');
        await emit<PiBridgeEvent>('pi-event', {
          runtimeId,
          generation,
          kind: 'rpc',
          line: JSON.stringify(frame),
        });
        await yieldToRenderedState();
      })
    : undefined;
  const nativeCounts = new Map<string, number>();
  const registeredSessionIds = new Set<string>();
  let workspace = scenarioWorkspace(scenarioName);
  if (recentSshFixture === 'overflow') {
    workspace.recentSshDestinations = [
      { host: `${'long-alias-'.repeat(12)}example` },
      ...Array.from({ length: 23 }, (_, index) => ({
        host: `build-${index + 1}.example`,
      })),
    ];
  } else if (
    recentSshFixture === 'forget-failure' ||
    recentSshFixture === 'seeded'
  ) {
    workspace.recentSshDestinations = [
      targetRemoteDestination,
      { host: 'build.example' },
    ];
  }
  const boundRuntimeIds = new Set<string>();
  const startCounts = new Map<string, number>();
  let ownershipRevision = 0;
  let activeOwner = '';
  let adapterFailure: Error | undefined;

  function iosHostFingerprint(connectionString: string): string | undefined {
    if (connectionString === iosSshOtherDestination)
      return iosSshOtherFingerprint;
    if (connectionString === iosSshSavedSetup.connectionString) {
      return iosSshFailure === 'changed-key'
        ? iosSshOtherFingerprint
        : iosSshSavedSetup.hostFingerprint;
    }
    return undefined;
  }

  function count(command: string): number {
    const next = (nativeCounts.get(command) ?? 0) + 1;
    nativeCounts.set(command, next);
    return next;
  }

  function rememberFailure(error: unknown): Error {
    const failure =
      error instanceof Error ? error : new Error('Browser Pi adapter failed.');
    adapterFailure ??= failure;
    return failure;
  }

  async function drainOutputs(): Promise<void> {
    let output: ResolvedPiOutput | undefined;
    while ((output = engine.takeOutput())) {
      await emit<PiBridgeEvent>('pi-event', bridgeEvent(output));
      await yieldToRenderedState();
    }
  }

  async function yieldToRenderedState(): Promise<void> {
    // Event listeners are asynchronous; flush one task and Vue update so each
    // ordered fake output is independently observable without a timer.
    await new Promise<void>((resolve) => {
      const channel = new MessageChannel();
      channel.port1.onmessage = (): void => {
        channel.port1.close();
        channel.port2.close();
        resolve();
      };
      channel.port2.postMessage(null);
    });
    await nextTick();
  }

  async function handleCommand(
    command: string,
    rawArgs?: InvokeArgs,
  ): Promise<unknown> {
    try {
      if (rawArgs !== undefined && !isRecord(rawArgs)) {
        throw new Error(`${command} arguments must be an object.`);
      }
      const args = rawArgs ?? {};
      if (command === 'read_pi_frontend_revision') {
        return ownershipRevision;
      }
      if (command === 'claim_pi_frontend') {
        if (ownershipDelay > 0) {
          await new Promise((resolve) => setTimeout(resolve, ownershipDelay));
        }
        const ownerId = requiredString(args, 'ownerId', command);
        if (activeOwner === ownerId) return null;
        if (args.expectedRevision !== ownershipRevision) {
          throw new Error('claim_pi_frontend received a stale revision.');
        }
        ownershipRevision += 1;
        activeOwner = ownerId;
        boundRuntimeIds.clear();
        count(command);
        return null;
      }
      if (command === 'load_workspace') {
        count(command);
        return structuredClone(workspace);
      }
      if (
        command === 'read_model_scope' ||
        (command === 'read_remote_model_scope' &&
          (scenarioName === 'remote-phantom-prompt-process-exit' ||
            scenarioName === 'remote-saved-session-process-exit' ||
            scenarioName === 'attachments-ssh' ||
            scenarioName === 'project-opening' ||
            (isIosTarget && scenarioName === 'archived-sessions-review') ||
            iosRemoteFlow))
      ) {
        count(command);
        return [];
      }
      if (command === 'plugin:dialog|open') {
        if (scenarioName === 'empty-workspace') {
          count(command);
          return null;
        }
        if (
          scenarioName === 'project-opening' &&
          projectOpeningMode() === 'local'
        ) {
          count(command);
          return TARGET_PROJECT_PATH;
        }
      }
      if (command === 'import_project' && scenarioName === 'project-opening') {
        if (projectOpeningMode() !== 'local') {
          throw new Error(
            'Local import ran during the remote opening fixture.',
          );
        }
        requireEqual(
          requiredString(args, 'path', command),
          TARGET_PROJECT_PATH,
          'import_project.path',
        );
        count(command);
        return projectOpeningTarget(workspace);
      }
      if (
        isIosTarget &&
        (scenarioName === 'empty-workspace' || iosRemoteFlow)
      ) {
        if (command === 'ios_ssh_setup') {
          count(command);
          const setup = iosSshSetup;
          if (iosSshSetupMode === 'delayed')
            await new Promise((resolve) => setTimeout(resolve, 5_000));
          return structuredClone(setup);
        }
        if (command === 'ios_ssh_host') {
          const connectionString = requiredString(
            args,
            'connectionString',
            command,
          );
          if (
            Object.keys(args).some(
              (key) => !['connectionString', 'telemetryContext'].includes(key),
            )
          )
            throw new Error(`${command} only accepts a connection string.`);
          count(command);
          const pin = iosTrustedHosts.get(connectionString);
          const fingerprint = pin ?? iosHostFingerprint(connectionString);
          if (!fingerprint) return Promise.reject('ios_ssh_destination');
          return { fingerprint, trusted: pin !== undefined };
        }
        if (command === 'ios_ssh_public_key') {
          count(command);
          return iosSshPublicKey;
        }
        if (command === 'plugin:clipboard-manager|write_text') {
          requireEqual(
            requiredString(args, 'text', command),
            iosSshPublicKey,
            command,
          );
          count(command);
          return null;
        }
        if (command === 'probe_remote_project') {
          const connectionString = requiredString(
            args,
            'connectionString',
            command,
          );
          if (
            Object.keys(args).some(
              (key) =>
                ![
                  'connectionString',
                  'hostFingerprint',
                  'telemetryContext',
                ].includes(key),
            )
          )
            throw new Error(
              `${command} only accepts a connection string and host fingerprint on iOS.`,
            );
          const hostFingerprint = requiredString(
            args,
            'hostFingerprint',
            command,
          );
          const presentedFingerprint = iosHostFingerprint(connectionString);
          if (!presentedFingerprint)
            throw new Error(`${command} used an unknown fixture destination.`);
          requireEqual(
            hostFingerprint,
            iosTrustedHosts.get(connectionString) ?? presentedFingerprint,
            `${command}.hostFingerprint`,
          );
          const attempt = count(command);
          if (hostFingerprint !== presentedFingerprint) {
            return Promise.reject('ios_ssh_host_key');
          }
          if (iosSshFailure === 'auth' && attempt === 1) {
            return Promise.reject('ios_ssh_auth');
          }
          if (iosSshFailure === 'probe') {
            if (attempt === 1) {
              await new Promise((resolve) => setTimeout(resolve, 5_000));
              return Promise.reject('invalid args: fixture framework detail');
            }
            if (attempt === 2) return Promise.reject('ios_ssh_directory_size');
          }
          iosTrustedHosts.set(connectionString, hostFingerprint);
          iosSshSetup = {
            connectionString,
            hostFingerprint,
            workingDirectory: iosRemoteHome,
          };
          return iosRemoteListing(iosRemoteHome, connectionString);
        }
        if (iosRemoteFlow && command === 'list_remote_directories') {
          requireIosRemoteConnection(args, command);
          const path = requiredString(args, 'workingDirectory', command);
          if (
            path !== iosRemoteHome &&
            path !== iosRemoteChild &&
            path !== iosRemoteRoot
          )
            throw new Error('The iOS picker browsed an unknown directory.');
          count(command);
          return iosRemoteListing(path);
        }
        if (iosRemoteFlow && command === 'import_remote_project') {
          requireIosRemoteConnection(args, command);
          requireEqual(
            requiredString(args, 'workingDirectory', command),
            iosRemoteRoot,
            `${command}.workingDirectory`,
          );
          requireEqual(
            requiredString(args, 'host', command),
            'build.example',
            `${command}.host`,
          );
          count(command);
          if (workspace.projects.length === 0) {
            workspace.projects = structuredClone(initialWorkspace.projects);
            const project = workspace.projects[0]!;
            project.name = iosRemoteProjectName;
            project.workingDirectory = iosRemoteRoot;
            project.connectionString = iosSshSavedSetup.connectionString;
            workspace = upsertSessionWorkspace(workspace, BACKUP_SESSION);
            selectWorkspaceSession(workspace, MAIN_SESSION.id);
          }
          return structuredClone({
            project: workspace.projects[0],
            recentSshDestinations: [],
          });
        }
      }
      if (
        (command === 'probe_remote_project' ||
          command === 'list_remote_directories') &&
        scenarioName === 'project-opening'
      ) {
        if (projectOpeningMode() !== 'remote') {
          throw new Error(
            'Remote browsing ran during the local opening fixture.',
          );
        }
        if (
          command === 'probe_remote_project' &&
          args.connectionString === manualRemoteConnection
        ) {
          count(command);
          return {
            connectionString: manualRemoteConnection,
            host: 'manual-host',
            workingDirectory: manualRemoteDirectory,
            directories: [],
          };
        }
        const connectionString = targetConnection(args, command);
        const workingDirectory =
          command === 'probe_remote_project'
            ? targetRemoteDirectory
            : requiredString(args, 'workingDirectory', command);
        if (
          workingDirectory !== targetRemoteDirectory &&
          workingDirectory !== targetRemoteChild
        ) {
          throw new Error(`${command} used an unknown fixture directory.`);
        }
        count(command);
        return {
          connectionString,
          host: TARGET_REMOTE_HOST,
          workingDirectory,
          directories:
            workingDirectory === targetRemoteDirectory
              ? [{ name: 'child', path: targetRemoteChild }]
              : [],
        };
      }
      if (
        command === 'import_remote_project' &&
        scenarioName === 'project-opening'
      ) {
        if (projectOpeningMode() !== 'remote') {
          throw new Error(
            'Remote import ran during the local opening fixture.',
          );
        }
        targetConnection(args, command);
        requireEqual(
          requiredString(args, 'workingDirectory', command),
          targetRemoteDirectory,
          'import_remote_project.workingDirectory',
        );
        requireEqual(
          requiredString(args, 'host', command),
          TARGET_REMOTE_HOST,
          'import_remote_project.host',
        );
        const project = projectOpeningTarget(workspace);
        count(command);
        const recentSshDestinations = [
          targetRemoteDestination,
          ...(workspace.recentSshDestinations ?? []).filter(
            (destination) =>
              !sameDestination(destination, targetRemoteDestination),
          ),
        ];
        workspace.recentSshDestinations = recentSshDestinations;
        return structuredClone({ project, recentSshDestinations });
      }
      if (command === 'forget_ssh_destination') {
        const { destination } = args;
        if (
          !isRecord(destination) ||
          typeof destination.host !== 'string' ||
          (destination.user !== undefined &&
            typeof destination.user !== 'string') ||
          (destination.port !== undefined &&
            !Number.isInteger(destination.port))
        ) {
          throw new Error(
            'forget_ssh_destination requires a structured destination.',
          );
        }
        if (count(command) === 1 && recentSshFixture === 'forget-failure') {
          return Promise.reject(
            new Error('Injected SSH history write failure.'),
          );
        }
        workspace.recentSshDestinations = (
          workspace.recentSshDestinations ?? []
        ).filter((recent) => !sameDestination(recent, destination));
        return structuredClone(workspace.recentSshDestinations);
      }
      if (command === 'start_pi' || command === 'start_pi_remote') {
        requireOwner(args, activeOwner, command);
        const value =
          command === 'start_pi'
            ? startPiArgs(args)
            : startPiRemoteArgs(args, iosRemoteFlow);
        count(command);
        const runtimeKey = scenarioRuntimeKey(
          scenarioName,
          value.sessionPath,
          startCounts,
        );
        boundRuntimeIds.add(value.runtimeId);
        const generation = engine.bindRuntime(runtimeKey, value.runtimeId);
        attachmentGenerations.set(value.runtimeId, generation);
        await drainOutputs();
        return generation;
      }
      if (command === 'send_pi') {
        requireOwner(args, activeOwner, command);
        const value = sendPiArgs(args);
        count(command);
        requireBoundRuntime(value.runtimeId, boundRuntimeIds, command);
        const transfer = await attachmentPeer?.consume(
          value.runtimeId,
          value.request,
        );
        if (!transfer?.handled)
          engine.consumeRequest(
            value.runtimeId,
            transfer?.request ?? value.request,
          );
        await drainOutputs();
        return null;
      }
      if (command === 'stop_pi') {
        requireOwner(args, activeOwner, command);
        const runtimeId = requiredString(args, 'runtimeId', command);
        count(command);
        requireBoundRuntime(runtimeId, boundRuntimeIds, command);
        return null;
      }
      if (command === 'read_saved_transcript') {
        // Scenario fixtures exercise RPC hydration unless they explicitly
        // provide a saved-content transport.
        return { messages: null };
      }
      if (command === 'cancel_saved_transcript') return null;
      if (command === 'register_session') {
        const invocation = count(command);
        const expected = iosRemoteFlow
          ? iosRemoteRegistration(args.sessionId, registeredSessionIds)
          : scenarioName === 'phantom-command-registration' ||
              scenarioName === 'phantom-first-prompt-registration' ||
              scenarioName === 'delayed-successor-verification' ||
              scenarioName === 'saved-session-notice-boundaries'
            ? ((): NativeSessionIdentity => {
                if (scenarioName === 'saved-session-notice-boundaries') {
                  const session =
                    [MAIN_SESSION, BACKUP_SESSION].find(
                      (candidate) => candidate.id === args.sessionId,
                    ) ?? MAIN_SESSION;
                  return { ...session, adopted: false };
                }
                const candidates =
                  scenarioName === 'delayed-successor-verification'
                    ? [
                        MAIN_SESSION,
                        BACKUP_SESSION,
                        PLAN_SESSION,
                        IMPLEMENT_SESSION,
                      ]
                    : [MAIN_SESSION, COMMAND_SESSION, FIRST_PROMPT_SESSION];
                const session =
                  candidates.find(
                    (candidate) => candidate.id === args.sessionId,
                  ) ?? MAIN_SESSION;
                return {
                  ...session,
                  adopted:
                    scenarioName === 'delayed-successor-verification'
                      ? (session.id === PLAN_SESSION.id ||
                          session.id === IMPLEMENT_SESSION.id) &&
                        !registeredSessionIds.has(session.id)
                      : session.id !== MAIN_SESSION.id &&
                        !registeredSessionIds.has(session.id),
                };
              })()
            : expectedRegisteredSession(scenarioName, invocation);
        const value = registerSessionArgs(args, expected);
        registeredSessionIds.add(value.sessionId);
        if (expected.id === REPLACEMENT_SESSION.id) {
          workspace = replacementWorkspace();
        } else if (expected.id === PLAN_SESSION.id) {
          workspace = upsertSessionWorkspace(workspace, PLAN_SESSION);
        } else if (expected.id === IMPLEMENT_SESSION.id) {
          workspace = upsertSessionWorkspace(workspace, IMPLEMENT_SESSION);
        } else if (expected.id === COMMAND_SESSION.id) {
          workspace = commandSessionWorkspace();
        } else if (expected.id === iosRemoteSession.id) {
          workspace = upsertSessionWorkspace(workspace, iosRemoteSession);
        } else if (expected.id === FIRST_PROMPT_SESSION.id) {
          workspace = upsertSessionWorkspace(workspace, FIRST_PROMPT_SESSION);
        }
        return structuredClone(
          workspace.projects
            .find((project) => project.path === value.projectPath)
            ?.sessions.find((session) => session.id === value.sessionId) ??
            null,
        );
      }
      if (command === 'set_project_collapsed') {
        const projectPath = requiredString(args, 'path', command);
        if (typeof args.collapsed !== 'boolean') {
          throw new Error('set_project_collapsed.collapsed must be a boolean.');
        }
        const project = workspace.projects.find(
          (candidate) => candidate.path === projectPath,
        );
        if (!project)
          throw new Error('set_project_collapsed used an unknown project.');
        if (scenarioName === 'project-opening') {
          if (projectPath !== TARGET_PROJECT_PATH) {
            throw new Error('Project opening unfolded an unexpected project.');
          }
          if (args.collapsed) {
            throw new Error('Project opening must unfold the imported target.');
          }
        }
        count(command);
        project.collapsed = args.collapsed;
        return null;
      }
      if (command === 'rename_project') {
        const path = requiredString(args, 'path', command);
        const name = requiredString(args, 'name', command).trim();
        if (!name || name.length > 240) {
          throw new Error(
            'rename_project.name must contain 1–240 UTF-16 code units.',
          );
        }
        const project = workspace.projects.find(
          (candidate) => candidate.path === path,
        );
        if (!project)
          throw new Error('rename_project used an unknown project.');
        count(command);
        project.name = name;
        return name;
      }
      if (command === 'remove_project' && scenarioName === 'project-opening') {
        const path = requiredString(args, 'path', command);
        requireEqual(path, TARGET_PROJECT_PATH, 'remove_project.path');
        workspace.projects = workspace.projects.filter(
          (project) => project.path !== path,
        );
        if (workspace.activeProjectPath === path)
          workspace.activeProjectPath = '';
        count(command);
        return null;
      }
      if (command === 'set_active_project') {
        count(command);
        const projectPath = requiredString(args, 'path', command);
        if (!workspace.projects.some((project) => project.path === projectPath))
          throw new Error('set_active_project used an unknown project.');
        selectWorkspaceSession(workspace, '', projectPath);
        return null;
      }
      if (command === 'set_active_session') {
        count(command);
        // Optimistic navigation coalesces superseded selections and no longer
        // reselects every registration. Validate the selected identity against
        // the current registry instead of a historical call index.
        const requested = workspace.projects
          .flatMap((project) => project.sessions)
          .find((session) => session.id === args.sessionId);
        if (!requested) {
          throw new Error('set_active_session used an unknown session.');
        }
        const value = setActiveSessionArgs(args, {
          id: requested.id,
          path: requested.path,
          name: requested.title,
        });
        const registered = workspace.projects
          .find((project) => project.path === value.projectPath)
          ?.sessions.some((session) => session.id === value.sessionId);
        if (!registered) {
          throw new Error('set_active_session used an unknown session.');
        }
        selectWorkspaceSession(workspace, value.sessionId, value.projectPath);
        return null;
      }
      if (command === 'archive_session') {
        const invocation = count(command);
        if (scenarioName !== 'cross-project-sidebar-metadata-actions') {
          throw new Error('Archived a session outside its scenario.');
        }
        const expected = SIDEBAR_METADATA_ARCHIVES[invocation - 1];
        if (!expected) throw new Error('archive_session ran too many times.');
        const projectPath = requiredString(args, 'projectPath', command);
        const sessionId = requiredString(args, 'sessionId', command);
        requireEqual(
          projectPath,
          expected.projectPath,
          'archive_session.projectPath',
        );
        requireEqual(
          sessionId,
          expected.session.id,
          'archive_session.sessionId',
        );
        const session = workspace.projects
          .find((project) => project.path === projectPath)
          ?.sessions.find((candidate) => candidate.id === sessionId);
        if (!session) throw new Error(`Archived unknown session ${sessionId}.`);
        session.archived = true;
        session.selected = false;
        return null;
      }
      if (command === 'unarchive_session') {
        count(command);
        const sessionId = requiredString(args, 'sessionId', command);
        if (scenarioName === 'cross-project-sidebar-metadata-actions') {
          requireEqual(
            requiredString(args, 'projectPath', command),
            OTHER_PROJECT_PATH,
            'unarchive_session.projectPath',
          );
          requireEqual(
            sessionId,
            OTHER_PROJECT_SESSION.id,
            'unarchive_session.sessionId',
          );
        }
        const session = workspace.projects
          .flatMap((project) => project.sessions)
          .find((candidate) => candidate.id === sessionId);
        if (!session) {
          throw new Error(`Unarchived unknown session ${sessionId}.`);
        }
        session.archived = false;
        return {
          sessionId,
          archived: false,
          activeSessionId:
            workspace.projects
              .find((project) => project.path === PROJECT_PATH)
              ?.sessions.find((candidate) => candidate.selected)?.id ?? '',
        };
      }
      const cloudReply = cloudCommand(command, args);
      if (cloudReply !== undefined) {
        count(command);
        return await cloudReply;
      }
      if (command === 'pending_quit_request') {
        count(command);
        return null;
      }
      if (command === 'get_dismissed_update_version') {
        count(command);
        return null;
      }
      if (command === 'set_check_for_updates_menu_enabled') {
        count(command);
        return null;
      }
      if (command === 'update_snapshot') {
        count(command);
        if (
          scenarioName === 'empty-workspace' &&
          new URLSearchParams(window.location.search).get('test-update') ===
            'first-run-failure'
        ) {
          return {
            supported: true,
            status: 'failed',
            error: { category: 'checkFailed' },
          };
        }
        return { supported: false, status: 'idle' };
      }
      if (command === 'check_for_update') {
        count(command);
        return { status: 'unavailable' };
      }
      if (command === 'ingest_telemetry') {
        if (!Array.isArray(args.records)) {
          throw new Error('ingest_telemetry records must be an array.');
        }
        count(command);
        return null;
      }
      if (command === 'plugin:window|show') {
        if (args.label !== 'main') {
          throw new Error('Window show must target the main window.');
        }
        count(command);
        return null;
      }
      throw new Error(`Unexpected Tauri command ${JSON.stringify(command)}.`);
    } catch (error) {
      throw rememberFailure(error);
    }
  }

  function verification(): ScenarioVerification {
    try {
      if (adapterFailure) throw adapterFailure;
      engine.verifyComplete();
      attachmentPeer?.verify();
      if (iosRemoteFlow && !registeredSessionIds.has(iosRemoteSession.id)) {
        throw new Error('The completed iOS tool turn was not registered.');
      }
      if (
        scenarioName.startsWith('saved-session-extension-') &&
        (nativeCounts.get('stop_pi') ?? 0) !== 0
      ) {
        throw new Error('Navigating an extension prompt stopped its runtime.');
      }
      for (const [command, expected] of Object.entries(
        REQUIRED_NATIVE_COUNTS[
          scenarioName as keyof typeof REQUIRED_NATIVE_COUNTS
        ] ?? {},
      )) {
        const actual = nativeCounts.get(command) ?? 0;
        // Selection is persisted on navigation and registration only when it
        // changes; older scenarios counted redundant reselections as well.
        if (
          command === 'set_active_session' &&
          ![
            'saved-session-extension-prompt-project-switching',
            'saved-session-extension-prompt-cycling',
            'saved-session-extension-input',
            'saved-session-extension-editor',
            'saved-session-extension-input-navigation',
            'saved-session-extension-editor-navigation',
          ].includes(scenarioName)
            ? actual > expected
            : actual !== expected
        ) {
          throw new Error(
            `${command} invocation count: expected ${expected}, received ${actual}.`,
          );
        }
      }
      return { ok: true, timeline: engine.timeline() };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : 'Scenario failed.',
        timeline: engine.timeline(),
      };
    }
  }

  mockWindows('main');
  mockIPC(handleCommand, { shouldMockEvents: true });
  window.__TAU_PI_SCENARIO__ = {
    scenario: (): PiScenarioMetadata => structuredClone(scenario.metadata),
    verify: verification,
    timeline: (): readonly PiScenarioTimelineEntry[] => engine.timeline(),
    nativeInvocationCount: (command: string): number =>
      nativeCounts.get(command) ?? 0,
    hasRegisteredSession: (sessionId: string): boolean =>
      Boolean(
        state.workspace?.projects.some((project) =>
          project.sessions.some((session) => session.id === sessionId),
        ),
      ) && !state.ephemeralSessions.some((session) => session.id === sessionId),
    attachments: (): AttachmentTransferSnapshot | undefined =>
      attachmentPeer?.snapshot(),
    releaseAttachments: async (): Promise<void> => {
      try {
        if (!attachmentPeer) throw new Error('Not an attachment scenario.');
        await attachmentPeer.release();
      } catch (error) {
        throw rememberFailure(error);
      }
    },
    gates: (): readonly PiScenarioGateState[] => engine.gates(),
    waitForGate: async (name: string): Promise<void> => {
      try {
        await engine.waitForGateReached(name);
      } catch (error) {
        throw rememberFailure(error);
      }
    },
    releaseGate: async (name: string): Promise<void> => {
      try {
        engine.releaseGate(name);
        await drainOutputs();
      } catch (error) {
        throw rememberFailure(error);
      }
    },
  };
}

function bridgeEvent(output: ResolvedPiOutput): PiBridgeEvent {
  const base = {
    runtimeId: output.runtime.id,
    generation: output.runtime.generation,
  };
  if (output.kind === 'runtime-event') {
    return { ...base, ...output.value };
  }
  return { ...base, kind: 'rpc', line: JSON.stringify(output.value) };
}

function startPiArgs(args: Record<string, unknown>): StartPiArgs {
  const sessionPath = args.sessionPath;
  if (sessionPath !== null && typeof sessionPath !== 'string') {
    throw new Error('start_pi.sessionPath must be a string or null.');
  }
  const value = {
    runtimeId: requiredString(args, 'runtimeId', 'start_pi'),
    projectPath: requiredString(args, 'projectPath', 'start_pi'),
    sessionPath,
  };
  if (
    value.projectPath !== PROJECT_PATH &&
    value.projectPath !== SECOND_PROJECT_PATH &&
    value.projectPath !== TARGET_PROJECT_PATH
  ) {
    throw new Error('start_pi.projectPath must identify a fixture project.');
  }
  if (
    value.sessionPath !== null &&
    value.sessionPath !== SESSION_PATH &&
    value.sessionPath !== BACKUP_SESSION.path &&
    value.sessionPath !== SECOND_PROJECT_SESSION.path &&
    value.sessionPath !== TARGET_PROJECT_SESSION.path &&
    value.sessionPath !== ARCHIVED_SESSION.path &&
    value.sessionPath !== PLAN_SESSION.path
  ) {
    throw new Error('start_pi.sessionPath must identify a fixture session.');
  }
  return value;
}

function startPiRemoteArgs(
  args: Record<string, unknown>,
  iosRemoteFlow: boolean,
): StartPiRemoteArgs {
  const sessionPath = args.sessionPath;
  if (sessionPath !== null && typeof sessionPath !== 'string') {
    throw new Error('start_pi_remote.sessionPath must be a string or null.');
  }
  const value = {
    runtimeId: requiredString(args, 'runtimeId', 'start_pi_remote'),
    connectionString: requiredString(
      args,
      'connectionString',
      'start_pi_remote',
    ),
    workingDirectory: requiredString(
      args,
      'workingDirectory',
      'start_pi_remote',
    ),
    sessionPath,
  };
  if (iosRemoteFlow) {
    requireIosRemoteConnection(args, 'start_pi_remote');
    requireEqual(
      value.workingDirectory,
      iosRemoteRoot,
      'start_pi_remote.workingDirectory',
    );
    return value;
  }
  const targetProject = value.sessionPath === TARGET_PROJECT_SESSION.path;
  requireEqual(
    value.connectionString,
    targetProject ? targetRemoteConnection : REMOTE_CONNECTION,
    'start_pi_remote.connectionString',
  );
  requireEqual(
    value.workingDirectory,
    targetProject ? targetRemoteDirectory : REMOTE_WORKING_DIRECTORY,
    'start_pi_remote.workingDirectory',
  );
  return value;
}

function sendPiArgs(args: Record<string, unknown>): SendPiArgs {
  const runtimeId = requiredString(args, 'runtimeId', 'send_pi');
  const request = args.request;
  if (!isRecord(request)) throw new Error('send_pi.request must be an object.');
  return { runtimeId, request };
}

function registerSessionArgs(
  args: Record<string, unknown>,
  expected: NativeSessionIdentity,
): RegisterSessionArgs {
  const adopted = args.adopted;
  if (typeof adopted !== 'boolean') {
    throw new Error('register_session.adopted must be a boolean.');
  }
  const value = {
    projectPath: requiredString(args, 'projectPath', 'register_session'),
    sessionId: requiredString(args, 'sessionId', 'register_session'),
    sessionPath: requiredString(args, 'sessionPath', 'register_session'),
    sessionName: requiredString(args, 'sessionName', 'register_session'),
    adopted,
  };
  requireEqual(
    value.projectPath,
    expected.id === SECOND_PROJECT_SESSION.id
      ? SECOND_PROJECT_PATH
      : expected.id === TARGET_PROJECT_SESSION.id
        ? TARGET_PROJECT_PATH
        : PROJECT_PATH,
    'register_session.projectPath',
  );
  requireEqual(value.sessionId, expected.id, 'register_session.sessionId');
  requireEqual(
    value.sessionPath,
    expected.path,
    'register_session.sessionPath',
  );
  requireEqual(
    value.sessionName,
    expected.name,
    'register_session.sessionName',
  );
  // A session Pi hands over must be registered as adopted, or Tau cannot show
  // a phase session again once its row has been archived. Opening an already
  // archived session is the exception: browsing must not resurrect it.
  requireEqual(
    String(value.adopted),
    String(
      expected.adopted ??
        (expected.id !== SESSION_ID &&
          expected.id !== BACKUP_SESSION.id &&
          expected.id !== ARCHIVED_SESSION.id),
    ),
    'register_session.adopted',
  );
  return value;
}

function setActiveSessionArgs(
  args: Record<string, unknown>,
  expected: NativeSessionIdentity,
): SetActiveSessionArgs {
  const value = {
    projectPath: requiredString(args, 'projectPath', 'set_active_session'),
    sessionId: requiredString(args, 'sessionId', 'set_active_session'),
  };
  requireEqual(
    value.projectPath,
    expected.id === SECOND_PROJECT_SESSION.id
      ? SECOND_PROJECT_PATH
      : expected.id === TARGET_PROJECT_SESSION.id
        ? TARGET_PROJECT_PATH
        : PROJECT_PATH,
    'set_active_session.projectPath',
  );
  requireEqual(value.sessionId, expected.id, 'set_active_session.sessionId');
  return value;
}

function expectedRegisteredSession(
  scenarioName: string,
  invocation: number,
): NativeSessionIdentity {
  if (scenarioName === 'extension-success' && invocation > 1) {
    const item = extensionSuccessCases[Math.floor((invocation - 2) / 2)];
    if (!item) throw new Error('Unexpected extension registration');
    return {
      ...MAIN_SESSION,
      name: `${invocation % 2 === 0 ? 'Ready' : 'Answered'} ${item.key}`,
    };
  }
  if (scenarioName === 'attachments-command' && invocation === 2)
    return { ...MAIN_SESSION, adopted: true };
  if (scenarioName === 'attachments-navigation' && invocation === 2)
    return BACKUP_SESSION;
  if (scenarioName === 'reload-resources') {
    const expected = [MAIN_SESSION, MAIN_SESSION, BACKUP_SESSION, MAIN_SESSION][
      invocation - 1
    ];
    if (!expected) throw new Error('register_session ran too many times.');
    return expected;
  }
  if (scenarioName === 'project-opening') {
    const expected =
      invocation === 1
        ? MAIN_SESSION
        : { ...TARGET_PROJECT_SESSION, adopted: false };
    if (invocation > 2) throw new Error('register_session ran too many times.');
    return expected;
  }
  if (scenarioName === 'phantom-command-replacement') {
    const expected = [
      MAIN_SESSION,
      REPLACEMENT_SESSION,
      { ...REPLACEMENT_SESSION, adopted: false },
    ][invocation - 1];
    if (!expected) throw new Error('register_session ran too many times.');
    return expected;
  }
  if (scenarioName === 'saved-session-command-replacement') {
    const sequence = [
      MAIN_SESSION,
      BACKUP_SESSION,
      REPLACEMENT_SESSION,
      { ...REPLACEMENT_SESSION, adopted: false },
    ];
    const expected = sequence[invocation - 1];
    if (!expected) throw new Error('register_session ran too many times.');
    return expected;
  }
  if (scenarioName === 'plan-implement-replacement') {
    const sequence = [
      MAIN_SESSION,
      BACKUP_SESSION,
      PLAN_SESSION,
      { ...PLAN_SESSION, adopted: false },
      { ...PLAN_SESSION, adopted: false },
    ];
    const expected = sequence[invocation - 1];
    if (!expected) throw new Error('register_session ran too many times.');
    return expected;
  }
  if (scenarioName === 'saved-session-prompt-process-exit') {
    const sequence = [MAIN_SESSION, BACKUP_SESSION, MAIN_SESSION, MAIN_SESSION];
    const expected = sequence[invocation - 1];
    if (!expected) throw new Error('register_session ran too many times.');
    return expected;
  }
  if (scenarioName === 'saved-session-extension-prompt-project-switching') {
    return invocation === 2
      ? { ...SECOND_PROJECT_SESSION, adopted: false }
      : MAIN_SESSION;
  }
  if (scenarioName === 'palette-settings-sessions') {
    const expected = [MAIN_SESSION, BACKUP_SESSION][invocation - 1];
    if (!expected) throw new Error('register_session ran too many times.');
    return expected;
  }
  if (scenarioName === 'saved-session-extension-prompt-cycling') {
    const expected = [MAIN_SESSION, BACKUP_SESSION][invocation - 1];
    if (!expected) throw new Error('register_session ran too many times.');
    return expected;
  }
  if (scenarioName === 'archived-sessions-review') {
    // Opening the archived session selects its record without adopting it.
    return invocation >= 2 ? ARCHIVED_SESSION : MAIN_SESSION;
  }
  return MAIN_SESSION;
}

function scenarioRuntimeKey(
  scenarioName: string,
  sessionPath: string | null,
  startCounts: Map<string, number>,
): string {
  if (scenarioName === 'project-opening') {
    if (sessionPath === SESSION_PATH) return 'main';
    if (sessionPath === TARGET_PROJECT_SESSION.path) return 'target';
    throw new Error('Project opening started an unexpected session.');
  }
  if (
    scenarioName === 'attachments-navigation' &&
    sessionPath === BACKUP_SESSION.path
  )
    return 'backup';
  const pathKey = sessionPath ?? '<new-session>';
  const count = (startCounts.get(pathKey) ?? 0) + 1;
  startCounts.set(pathKey, count);
  if (scenarioName === 'ios-remote-project') {
    if (sessionPath === SESSION_PATH && count === 1) return 'main';
    if (sessionPath === null && count === 1) return 'new';
    if (sessionPath === BACKUP_SESSION.path && count <= 2)
      return count === 1 ? 'backup' : 'reconnected-backup';
    throw new Error('The iOS flow started an unexpected remote session.');
  }
  if (scenarioName === 'remote-phantom-prompt-process-exit') {
    if (sessionPath === SESSION_PATH) return 'main';
    if (sessionPath !== null || count > 2) {
      throw new Error(
        'Remote phantom recovery used an unexpected runtime start.',
      );
    }
    return count === 1 ? 'failed-phantom' : 'recovered-phantom';
  }
  if (scenarioName === 'remote-saved-session-process-exit') {
    if (sessionPath !== SESSION_PATH || count > 2) {
      throw new Error(
        'Remote saved-session recovery used an unexpected runtime start.',
      );
    }
    return count === 1 ? 'main' : 'reconnected-main';
  }
  if (scenarioName === 'saved-session-bootstrap-process-exit') {
    if (sessionPath !== SESSION_PATH || count > 2) {
      throw new Error('Bootstrap recovery used an unexpected runtime start.');
    }
    return count === 1 ? 'failed-bootstrap' : 'recovered-main';
  }
  if (scenarioName === 'saved-session-prompt-process-exit') {
    if (sessionPath === SESSION_PATH && count <= 2) {
      return count === 1 ? 'main' : 'recovered-main';
    }
    if (sessionPath === BACKUP_SESSION.path && count === 1) return 'backup';
    throw new Error('Prompt recovery used an unexpected runtime start.');
  }
  if (scenarioName === 'saved-session-extension-prompt-project-switching') {
    if (count > 1) throw new Error('A scenario session started twice.');
    return sessionPath === SECOND_PROJECT_SESSION.path
      ? 'second-project'
      : 'main';
  }
  if (
    scenarioName === 'saved-session-extension-prompt-cycling' ||
    scenarioName === 'saved-session-notice-boundaries' ||
    scenarioName === 'reload-resources' ||
    scenarioName === 'saved-session-command-replacement' ||
    scenarioName === 'plan-implement-replacement' ||
    scenarioName === 'delayed-successor-verification' ||
    scenarioName === 'palette-settings-sessions'
  ) {
    if (count > 1) throw new Error('A scenario session started twice.');
    if (sessionPath === BACKUP_SESSION.path) return 'backup';
    if (
      scenarioName === 'plan-implement-replacement' &&
      sessionPath === PLAN_SESSION.path
    ) {
      return 'reopened-plan';
    }
    return scenarioName === 'plan-implement-replacement' ||
      scenarioName === 'delayed-successor-verification'
      ? 'workflow'
      : sessionPath === BACKUP_SESSION.path
        ? 'backup'
        : 'main';
  }
  if (
    scenarioName === 'phantom-command-registration' ||
    scenarioName === 'phantom-first-prompt-registration' ||
    scenarioName === 'phantom-command-only' ||
    scenarioName === 'phantom-command-replacement'
  ) {
    if (count > 1) throw new Error('A command session started twice.');
    return sessionPath === null ? 'phantom' : 'main';
  }
  if (count > 1) throw new Error('start_pi may only run once per session.');
  if (
    scenarioName === 'archived-sessions-review' &&
    sessionPath === '/fixture/tau-project/session-archived.jsonl'
  ) {
    return 'archived';
  }
  return 'main';
}

function selectWorkspaceSession(
  workspace: WorkspaceSnapshot,
  sessionId: string,
  projectPath = PROJECT_PATH,
): void {
  for (const project of workspace.projects) {
    project.selected = project.path === projectPath;
    for (const session of project.sessions) {
      session.selected = session.id === sessionId;
    }
  }
  workspace.activeProjectPath = projectPath;
}

function commandSessionWorkspace(): WorkspaceSnapshot {
  const workspace = structuredClone(initialWorkspace);
  const project = workspace.projects[0];
  const oldSession = project?.sessions[0];
  if (!project || !oldSession) {
    throw new Error('Command fixture requires the initial saved session.');
  }
  oldSession.selected = false;
  project.sessions.push({
    id: COMMAND_SESSION.id,
    path: COMMAND_SESSION.path,
    title: COMMAND_SESSION.name,
    lastActive: '2026-01-02T03:04:06.000Z',
    lastUserMessageAt: 0,
    sortAt: 2,
    archived: false,
    selected: true,
  });
  return workspace;
}

function upsertSessionWorkspace(
  source: WorkspaceSnapshot,
  identity: NativeSessionIdentity,
): WorkspaceSnapshot {
  const workspace = structuredClone(source);
  const project = workspace.projects[0];
  if (!project) throw new Error('Session fixture requires a project.');
  const existing = project.sessions.find(
    (session) => session.id === identity.id,
  );
  if (existing) {
    existing.path = identity.path;
    existing.title = identity.name;
    return workspace;
  }
  for (const session of project.sessions) session.selected = false;
  project.sessions.push({
    id: identity.id,
    path: identity.path,
    title: identity.name,
    lastActive: '2026-01-02T03:04:06.000Z',
    lastUserMessageAt: 0,
    sortAt: 2,
    archived: false,
    selected: true,
  });
  return workspace;
}

function replacementWorkspace(): WorkspaceSnapshot {
  const workspace = structuredClone(initialWorkspace);
  const project = workspace.projects[0];
  const oldSession = project?.sessions[0];
  if (!project || !oldSession) {
    throw new Error('Replacement fixture requires the initial saved session.');
  }
  oldSession.selected = false;
  project.sessions.push({
    id: REPLACEMENT_SESSION.id,
    path: REPLACEMENT_SESSION.path,
    title: REPLACEMENT_SESSION.name,
    lastActive: '2026-01-02T03:04:06.000Z',
    lastUserMessageAt: 0,
    sortAt: 2,
    archived: false,
    selected: true,
  });
  return workspace;
}

function requiredString(
  args: Record<string, unknown>,
  field: string,
  command: string,
): string {
  const value = args[field];
  if (typeof value !== 'string' || !value) {
    throw new Error(`${command}.${field} must be a non-empty string.`);
  }
  return value;
}

function requireOwner(
  args: Record<string, unknown>,
  activeOwner: string,
  command: string,
): void {
  if (!activeOwner || args.ownerId !== activeOwner) {
    throw new Error(`${command} rejected a stale Pi frontend owner.`);
  }
}

function requireEqual(actual: string, expected: string, label: string): void {
  if (actual !== expected) {
    throw new Error(
      `${label}: expected ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}.`,
    );
  }
}

function requireBoundRuntime(
  runtimeId: string,
  boundRuntimeIds: ReadonlySet<string>,
  command: string,
): void {
  if (!boundRuntimeIds.has(runtimeId)) {
    throw new Error(`${command} used an unbound runtime.`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export default installPiScenarioAdapter;
