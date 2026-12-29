import workspaceSeed from '../../native/fixtures/workspace-seed.json';
import {
  expandedRelativeTime,
  relativeTimestamp,
  type ProjectSummary,
  type SessionSummary,
  type WorkspaceSnapshot,
} from '../composables/state';
import type { InvokeArgs, NativeTransport } from '../lib/native-transport';
import type { PiBridgeEvent } from '../lib/pi/bridge';
import { TAU_RELOAD_COMMAND } from '../lib/pi/extension-command';

type PiMessage =
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: { type: 'text'; text: string }[] };

interface SessionData {
  id: string;
  path: string;
  name: string;
  modelId: string;
  effort: string;
  messages: PiMessage[];
}

interface RuntimeSession {
  runtimeId: string;
  generation: number;
  projectPath: string;
  streaming: boolean;
  promptGeneration: number;
  steeringQueue: string[];
  followUpQueue: string[];
  steeringMode: 'all' | 'one-at-a-time';
  followUpMode: 'all' | 'one-at-a-time';
  session: SessionData;
}

type EmitPiEvent = (event: PiBridgeEvent) => Promise<void>;
type SandboxHandler = (command: string, args?: InvokeArgs) => Promise<unknown>;

interface SandboxOptions {
  streamDelayMs?: number;
}

const ROOT = '/sandbox/projects';
const SEED_AGES_MINUTES = [3, 5 * 60, 24 * 60, 2 * 24 * 60, 10 * 24 * 60];
const MODELS = [
  {
    provider: 'sandbox',
    id: 'tau-dev',
    name: 'Tau Dev',
    reasoning: true,
  },
];

type SeedSession = (typeof workspaceSeed)[number]['sessions'][number];

const seededMessages = new Map<string, PiMessage[]>(
  workspaceSeed.flatMap(({ sessions }) =>
    sessions.map(({ id, user, assistant }): [string, PiMessage[]] => [
      id,
      [
        { role: 'user', content: user },
        {
          role: 'assistant',
          content: [{ type: 'text', text: assistant }],
        },
      ],
    ]),
  ),
);

function session(
  project: string,
  seed: SeedSession,
  sortAt: number,
  selected = false,
): SessionSummary {
  return {
    id: seed.id,
    path: `${ROOT}/${project}/${seed.id}.jsonl`,
    title: seed.title,
    model: 'tau-dev',
    lastActive: expandedRelativeTime(relativeTimestamp(sortAt)),
    lastUserMessageAt: sortAt,
    sortAt,
    archived: false,
    selected,
  };
}

function createSandboxWorkspace(): WorkspaceSnapshot {
  // Use the same relative ages on every launch, not a permanently aging seed date.
  const now = Date.now();
  let index = 0;
  const workspace: WorkspaceSnapshot = {
    activeProjectPath: `${ROOT}/atlas`,
    piPath: '/sandbox/bin/pi',
    recentSshDestinations: [],
    projects: workspaceSeed.map((project, projectIndex) => ({
      path: `${ROOT}/${project.name}`,
      name: project.name,
      workingDirectory: `${ROOT}/${project.name}`,
      collapsed: false,
      selected: projectIndex === 0,
      sessions: project.sessions.map((seed, sessionIndex) =>
        session(
          project.name,
          seed,
          now - (SEED_AGES_MINUTES[index++] ?? index * 24 * 60) * 60_000,
          projectIndex === 0 && sessionIndex === 0,
        ),
      ),
    })),
  };
  return workspace;
}

function record(value: InvokeArgs | undefined): Record<string, unknown> {
  return (value ?? {}) as Record<string, unknown>;
}

function requiredString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== 'string' || !value) {
    throw new Error(`Sandbox expected ${key}.`);
  }
  return value;
}

function requiredQueueMode(
  args: Record<string, unknown>,
  key: string,
): 'all' | 'one-at-a-time' {
  const value = args[key];
  if (value !== 'all' && value !== 'one-at-a-time') {
    throw new Error(`Sandbox expected ${key}.`);
  }
  return value;
}

function requireOwner(
  args: Record<string, unknown>,
  activeOwner: string,
): void {
  if (!activeOwner || args.ownerId !== activeOwner) {
    throw new Error('Sandbox rejected a stale Pi frontend owner.');
  }
}

function createSandboxHandler(
  emitEvent: EmitPiEvent,
  options: SandboxOptions = {},
): SandboxHandler {
  const workspace = createSandboxWorkspace();
  let generation = 1;
  let nextSession = 1;
  let ownershipRevision = 0;
  let activeOwner = '';
  const runtimes = new Map<string, RuntimeSession>();
  const sessions = new Map<string, SessionData>(
    workspace.projects.flatMap((project) =>
      project.sessions.map((summary) => [
        summary.id,
        {
          id: summary.id,
          path: summary.path,
          name: summary.title,
          modelId: 'tau-dev',
          effort: 'medium',
          messages: structuredClone(seededMessages.get(summary.id) ?? []),
        },
      ]),
    ),
  );

  const cloneWorkspace = (): WorkspaceSnapshot => structuredClone(workspace);

  function select(projectPath: string, sessionId = ''): void {
    workspace.activeProjectPath = projectPath;
    for (const project of workspace.projects) {
      project.selected = project.path === projectPath;
      for (const candidate of project.sessions) {
        candidate.selected =
          project.path === projectPath && candidate.id === sessionId;
      }
    }
  }

  function runtimeIsActive(
    runtime: RuntimeSession,
    promptGeneration?: number,
  ): boolean {
    return (
      runtimes.get(runtime.runtimeId) === runtime &&
      (promptGeneration === undefined ||
        runtime.promptGeneration === promptGeneration)
    );
  }

  async function bridge(
    runtime: RuntimeSession,
    value: unknown,
  ): Promise<void> {
    await emitEvent({
      runtimeId: runtime.runtimeId,
      generation: runtime.generation,
      kind: 'rpc',
      line: JSON.stringify(value),
    });
  }

  function response(
    runtime: RuntimeSession,
    request: Record<string, unknown>,
    data?: unknown,
  ): Promise<void> {
    return bridge(runtime, {
      type: 'response',
      id: request.id,
      command: request.type,
      success: true,
      ...(data === undefined ? {} : { data }),
    });
  }

  function stateFor(runtime: RuntimeSession): Record<string, unknown> {
    return {
      sessionId: runtime.session.id,
      sessionFile: runtime.session.path,
      sessionName: runtime.session.name,
      model: {
        provider: 'sandbox',
        id: runtime.session.modelId,
        name: 'Tau Dev',
      },
      thinkingLevel: runtime.session.effort,
      isStreaming: runtime.streaming,
      isCompacting: false,
      steeringMode: runtime.steeringMode,
      followUpMode: runtime.followUpMode,
      pendingMessageCount:
        runtime.steeringQueue.length + runtime.followUpQueue.length,
    };
  }

  async function runPrompt(
    runtime: RuntimeSession,
    request: Record<string, unknown>,
  ): Promise<void> {
    const message = requiredString(request, 'message');
    const promptGeneration = ++runtime.promptGeneration;
    const isActive = (): boolean => runtimeIsActive(runtime, promptGeneration);

    runtime.streaming = true;
    runtime.session.messages.push({ role: 'user', content: message });
    await bridge(runtime, { type: 'agent_start' });
    if (!isActive()) return;
    await bridge(runtime, {
      type: 'message_start',
      message: { role: 'user', content: message },
    });
    if (!isActive()) return;
    await response(runtime, request);
    if (!isActive()) return;
    const reply = `Sandbox received: “${message}”\n\nThis reply is generated locally and the workspace will reset on reload.`;
    await bridge(runtime, {
      type: 'message_start',
      message: { role: 'assistant', content: [] },
    });
    if (!isActive()) return;
    const chars = [...reply];
    const chunkSize = options.streamDelayMs
      ? Math.ceil(chars.length / 16)
      : chars.length;
    for (let offset = 0; offset < chars.length; offset += chunkSize) {
      const delta = chars.slice(offset, offset + chunkSize).join('');
      if (options.streamDelayMs) {
        await new Promise((resolve) =>
          setTimeout(resolve, options.streamDelayMs),
        );
        if (!isActive()) return;
      }
      await bridge(runtime, {
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', delta },
      });
    }
    if (!isActive()) return;
    const assistant: PiMessage = {
      role: 'assistant',
      content: [{ type: 'text', text: reply }],
    };
    runtime.session.messages.push(assistant);
    await bridge(runtime, { type: 'message_end', message: assistant });
    if (!isActive()) return;
    runtime.streaming = false;
    await bridge(runtime, { type: 'agent_settled' });
  }

  async function queuePrompt(
    runtime: RuntimeSession,
    request: Record<string, unknown>,
  ): Promise<void> {
    const message = requiredString(request, 'message');
    const behavior = request.streamingBehavior;
    if (behavior !== 'steer' && behavior !== 'followUp') {
      throw new Error('Sandbox expected streamingBehavior.');
    }
    const queue =
      behavior === 'steer' ? runtime.steeringQueue : runtime.followUpQueue;
    queue.push(message);
    await bridge(runtime, {
      type: 'queue_update',
      steering: runtime.steeringQueue,
      followUp: runtime.followUpQueue,
    });
    await response(runtime, request);
  }

  async function handlePiRequest(
    runtime: RuntimeSession,
    request: Record<string, unknown>,
  ): Promise<void> {
    switch (request.type) {
      case 'get_available_models':
        await response(runtime, request, { models: MODELS });
        return;
      case 'get_commands':
        await response(runtime, request, {
          commands: [{ name: TAU_RELOAD_COMMAND, source: 'extension' }],
        });
        return;
      case 'get_state':
        await response(runtime, request, stateFor(runtime));
        return;
      case 'get_available_thinking_levels':
        await response(runtime, request, {
          levels: ['off', 'low', 'medium', 'high'],
        });
        return;
      case 'get_messages':
        await response(runtime, request, {
          messages: structuredClone(runtime.session.messages),
        });
        return;
      case 'get_entries':
        await response(runtime, request, { entries: [], leafId: '' });
        return;
      case 'set_model':
        runtime.session.modelId = requiredString(request, 'modelId');
        await response(runtime, request);
        return;
      case 'set_thinking_level':
        runtime.session.effort = requiredString(request, 'level');
        await response(runtime, request);
        return;
      case 'set_steering_mode':
        runtime.steeringMode = requiredQueueMode(request, 'mode');
        await response(runtime, request);
        return;
      case 'set_follow_up_mode':
        runtime.followUpMode = requiredQueueMode(request, 'mode');
        await response(runtime, request);
        return;
      case 'clear_queue': {
        const data = {
          steering: runtime.steeringQueue.splice(0),
          followUp: runtime.followUpQueue.splice(0),
        };
        await bridge(runtime, {
          type: 'queue_update',
          steering: runtime.steeringQueue,
          followUp: runtime.followUpQueue,
        });
        await response(runtime, request, data);
        return;
      }
      case 'set_session_name':
        runtime.session.name = requiredString(request, 'name');
        await response(runtime, request);
        if (!runtimeIsActive(runtime)) return;
        await bridge(runtime, {
          type: 'session_info_changed',
          name: runtime.session.name,
        });
        return;
      case 'prompt':
        if (request.message === `/${TAU_RELOAD_COMMAND}`) {
          if (runtime.streaming) {
            await bridge(runtime, {
              type: 'response',
              id: request.id,
              command: 'prompt',
              success: false,
              error: 'Wait for Pi to finish before reloading.',
            });
          } else {
            // Resource reload preserves the runtime, identity, history and queues.
            await response(runtime, request, { disposition: 'handled' });
          }
          return;
        }
        if (runtime.streaming && request.streamingBehavior !== undefined) {
          await queuePrompt(runtime, request);
        } else {
          await runPrompt(runtime, request);
        }
        return;
      case 'abort':
        runtime.promptGeneration += 1;
        runtime.streaming = false;
        await response(runtime, request);
        if (!runtimeIsActive(runtime)) return;
        await bridge(runtime, { type: 'agent_settled' });
        return;
      case 'extension_ui_response':
        return;
      default:
        throw new Error(
          `Unsupported sandbox Pi request ${String(request.type)}.`,
        );
    }
  }

  async function handleCommand(
    command: string,
    rawArgs?: InvokeArgs,
  ): Promise<unknown> {
    const args = record(rawArgs);
    if (command === 'read_pi_frontend_revision') return ownershipRevision;
    if (command === 'claim_pi_frontend') {
      const ownerId = requiredString(args, 'ownerId');
      if (activeOwner === ownerId) return null;
      if (args.expectedRevision !== ownershipRevision) {
        throw new Error('Stale Pi frontend ownership revision.');
      }
      ownershipRevision += 1;
      activeOwner = ownerId;
      runtimes.clear();
      return null;
    }
    if (command === 'load_workspace') return cloneWorkspace();
    if (command === 'read_model_scope') return [];
    if (command === 'start_pi' || command === 'start_pi_remote') {
      requireOwner(args, activeOwner);
      const runtimeId = requiredString(args, 'runtimeId');
      const projectPath = requiredString(
        args,
        command === 'start_pi_remote' ? 'workingDirectory' : 'projectPath',
      );
      const sessionPath =
        typeof args.sessionPath === 'string' ? args.sessionPath : '';
      const existing = workspace.projects
        .flatMap((project) => project.sessions)
        .find((candidate) => candidate.path === sessionPath);
      const id = existing?.id ?? `sandbox-session-${nextSession++}`;
      let sessionData = sessions.get(id);
      if (!sessionData) {
        sessionData = {
          id,
          path: existing?.path ?? `${projectPath}/${id}.jsonl`,
          name: existing?.title ?? 'New Session',
          modelId: 'tau-dev',
          effort: 'medium',
          messages: [],
        };
        sessions.set(id, sessionData);
      }
      const runtime: RuntimeSession = {
        runtimeId,
        generation: generation++,
        projectPath,
        streaming: false,
        promptGeneration: 0,
        steeringQueue: [],
        followUpQueue: [],
        steeringMode: 'all',
        followUpMode: 'all',
        session: sessionData,
      };
      const replaced = runtimes.get(runtimeId);
      if (replaced) replaced.promptGeneration += 1;
      runtimes.set(runtimeId, runtime);
      await emitEvent({
        runtimeId,
        generation: runtime.generation,
        kind: 'started',
      });
      return runtime.generation;
    }
    if (command === 'send_pi') {
      requireOwner(args, activeOwner);
      const runtime = runtimes.get(requiredString(args, 'runtimeId'));
      if (!runtime) throw new Error('Sandbox runtime is not running.');
      const request = args.request;
      if (!request || typeof request !== 'object' || Array.isArray(request)) {
        throw new Error('Sandbox expected a Pi request.');
      }
      await handlePiRequest(runtime, request as Record<string, unknown>);
      return null;
    }
    if (command === 'stop_pi') {
      requireOwner(args, activeOwner);
      const runtimeId = requiredString(args, 'runtimeId');
      const runtime = runtimes.get(runtimeId);
      if (runtime) {
        runtime.promptGeneration += 1;
        runtime.streaming = false;
        runtimes.delete(runtimeId);
      }
      return null;
    }
    if (command === 'set_active_project') {
      select(requiredString(args, 'path'));
      return null;
    }
    if (command === 'set_active_session') {
      select(
        requiredString(args, 'projectPath'),
        requiredString(args, 'sessionId'),
      );
      return null;
    }
    if (command === 'rename_project') {
      const path = requiredString(args, 'path');
      const name = requiredString(args, 'name').trim();
      if (!name || name.length > 240) {
        throw new Error(
          'Sandbox expected a project name of 1–240 UTF-16 code units.',
        );
      }
      const project = workspace.projects.find(
        (candidate) => candidate.path === path,
      );
      if (!project)
        throw new Error('Sandbox cannot rename an unknown project.');
      project.name = name;
      return name;
    }
    if (command === 'set_project_collapsed') {
      const project = workspace.projects.find(
        (candidate) => candidate.path === requiredString(args, 'path'),
      );
      if (project) project.collapsed = args.collapsed === true;
      return null;
    }
    if (command === 'reorder_projects') {
      const paths = Array.isArray(args.projectPaths) ? args.projectPaths : [];
      workspace.projects.sort(
        (a, b) => paths.indexOf(a.path) - paths.indexOf(b.path),
      );
      return null;
    }
    if (command === 'import_project') {
      const path = requiredString(args, 'path');
      let project = workspace.projects.find((item) => item.path === path);
      if (!project) {
        project = {
          path,
          name: path.split('/').at(-1) || 'project',
          workingDirectory: path,
          collapsed: false,
          selected: false,
          sessions: [],
        };
        workspace.projects.push(project);
      }
      return structuredClone(project) satisfies ProjectSummary;
    }
    if (command === 'remove_project') {
      const path = requiredString(args, 'path');
      workspace.projects = workspace.projects.filter(
        (project) => project.path !== path,
      );
      if (workspace.activeProjectPath === path) {
        workspace.activeProjectPath = '';
        for (const project of workspace.projects) project.selected = false;
      }
      return null;
    }
    if (command === 'register_session') {
      const projectPath = requiredString(args, 'projectPath');
      const project = workspace.projects.find(
        (candidate) => candidate.path === projectPath,
      );
      if (!project) return null;
      const id = requiredString(args, 'sessionId');
      let registered = project.sessions.find(
        (candidate) => candidate.id === id,
      );
      if (!registered) {
        registered = {
          id,
          path: requiredString(args, 'sessionPath'),
          title: requiredString(args, 'sessionName'),
          model: 'tau-dev',
          lastActive: 'now',
          lastUserMessageAt:
            typeof args.lastUserMessageAt === 'number'
              ? args.lastUserMessageAt
              : Date.now(),
          sortAt: Date.now(),
          archived: false,
          selected: false,
        };
        project.sessions.push(registered);
      } else {
        registered.title = requiredString(args, 'sessionName');
        if (args.adopted === true) registered.archived = false;
      }
      return structuredClone(registered) satisfies SessionSummary;
    }
    if (command === 'archive_session' || command === 'unarchive_session') {
      const project = workspace.projects.find(
        (candidate) => candidate.path === requiredString(args, 'projectPath'),
      );
      const sessionId = requiredString(args, 'sessionId');
      const candidate = project?.sessions.find((item) => item.id === sessionId);
      const archived = command === 'archive_session';
      if (candidate) {
        candidate.archived = archived;
        if (archived && candidate.selected) select(project!.path);
      }
      return {
        sessionId,
        archived,
        activeSessionId:
          project?.sessions.find((session) => session.selected)?.id ?? '',
      };
    }
    if (command === 'read_saved_transcript') return { messages: null };
    if (command === 'cancel_saved_transcript') return undefined;
    throw new Error(`Unsupported sandbox command ${JSON.stringify(command)}.`);
  }

  return handleCommand;
}

function createSandboxTransport(streamDelayMs?: number): NativeTransport {
  const listeners = new Set<(event: PiBridgeEvent) => void>();
  const handleCommand = createSandboxHandler(
    async (event) => {
      for (const handler of listeners) handler(event);
    },
    { streamDelayMs },
  );
  return {
    invoke: async <T>(command: string, args?: InvokeArgs): Promise<T> =>
      (await handleCommand(command, args)) as T,
    listen(handler) {
      listeners.add(handler);
      return () => {
        listeners.delete(handler);
      };
    },
  };
}

export default createSandboxTransport;
