import { invoke } from '@tauri-apps/api/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { PiBridgeEvent } from '../../lib/pi/bridge';
import { TAU_RELOAD_COMMAND } from '../../lib/pi/extension-command';
import { frontendOwnership, OwnershipClaimError } from '../../lib/pi/ownership';
import { recoverReload, startReload } from '../../lib/pi/runtime/reload';
import { nextRequestId, state } from '../state';
import type {
  ProjectSummary,
  SessionController,
  SessionSummary,
  WorkspaceSnapshot,
} from '../state';

import useTau from './index';

type Tau = ReturnType<typeof useTau>;

function feedbackMessage(controller: SessionController): string {
  return (
    [...controller.feedback]
      .reverse()
      .find((incident) => !incident.acknowledged)?.message ?? ''
  );
}

const mocks = vi.hoisted(() => ({
  workspace: null as WorkspaceSnapshot | null,
  modelScope: [] as string[],
  generation: 0,
  listener: undefined as
    | ((event: { payload: PiBridgeEvent }) => void)
    | undefined,
  projectSelection: null as string | null,
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(
    async (
      command: string,
      args?: { sessionId?: string; projectPath?: string; path?: string },
    ) => {
      if (command === 'read_pi_frontend_revision') return 0;
      if (command === 'claim_pi_frontend') return undefined;
      if (command.startsWith('start_pi')) {
        mocks.generation += 1;
        return mocks.generation;
      }
      if (command.endsWith('model_scope')) {
        return mocks.modelScope;
      }
      if (command === 'import_project' || command === 'import_remote_project') {
        const project =
          mocks.workspace?.projects.find(
            (candidate) => candidate.path === args?.path,
          ) ?? mocks.workspace?.projects[0];
        return command === 'import_remote_project'
          ? { project, recentSshDestinations: [] }
          : project;
      }
      if (command === 'register_session') {
        return (
          mocks.workspace?.projects
            .find((project) => project.path === args?.projectPath)
            ?.sessions.find((session) => session.id === args?.sessionId) ?? null
        );
      }
      if (command === 'archive_session' || command === 'unarchive_session') {
        const project = mocks.workspace?.projects.find(
          (project) => project.path === args?.projectPath,
        );
        const session = project?.sessions.find(
          (session) => session.id === args?.sessionId,
        );
        if (session) session.archived = command === 'archive_session';
        return {
          sessionId: args?.sessionId,
          archived: command === 'archive_session',
          activeSessionId: '',
        };
      }
      return mocks.workspace;
    },
  ),
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(
    async (
      _event: string,
      listener: (event: { payload: PiBridgeEvent }) => void,
    ) => {
      mocks.listener = listener;
      return vi.fn();
    },
  ),
}));

vi.mock('@tauri-apps/plugin-dialog', () => ({
  open: vi.fn(async () => mocks.projectSelection),
}));

beforeEach(() => {
  state.workspaceFeedback = [];
  state.projectRemoval = null;
});

describe('project ordering', () => {
  it('restores the persisted order when its write fails', async () => {
    const projects = ['alpha', 'beta'].map((name): ProjectSummary => ({
      path: `/tmp/${name}`,
      name,
      workingDirectory: `/tmp/${name}`,
      collapsed: false,
      selected: name === 'alpha',
      sessions: [],
    }));
    const tau = useTau();
    tau.state.workspace = {
      activeProjectPath: projects[0]!.path,
      piPath: '/usr/bin/pi',
      projects,
    };
    const original = vi.mocked(invoke).getMockImplementation();
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (command === 'reorder_projects') throw new Error('disk failure');
      return original?.(command, args);
    });
    try {
      await tau.reorderProjects(0, 1);
      expect(
        tau.state.workspace?.projects.map((project) => project.name),
      ).toEqual(['alpha', 'beta']);
    } finally {
      if (original) vi.mocked(invoke).mockImplementation(original);
      tau.dispose();
    }
  });

  it('persists the complete reordered project path list', async () => {
    const projects = ['alpha', 'beta', 'gamma'].map(
      (name, index): ProjectSummary => ({
        path: `/tmp/${name}`,
        name,
        workingDirectory: `/tmp/${name}`,
        collapsed: false,
        selected: index === 0,
        sessions: [],
      }),
    );
    const workspace: WorkspaceSnapshot = {
      activeProjectPath: projects[0]?.path ?? '',
      piPath: '/usr/local/bin/pi',
      projects,
    };
    const reordered = {
      ...workspace,
      projects: [projects[1], projects[2], projects[0]].filter(
        (project): project is ProjectSummary => Boolean(project),
      ),
    };
    mocks.workspace = workspace;
    const tau = useTau();
    tau.state.workspace = workspace;
    vi.mocked(invoke).mockClear();
    vi.mocked(invoke).mockResolvedValueOnce(reordered);

    await tau.reorderProjects(0, 2);

    expect(
      tau.state.workspace?.projects.map((project) => project.name),
    ).toEqual(['beta', 'gamma', 'alpha']);
    expect(invoke).toHaveBeenCalledWith(
      'reorder_projects',
      expect.objectContaining({
        projectPaths: ['/tmp/beta', '/tmp/gamma', '/tmp/alpha'],
      }),
    );
  });
});

describe('model scope', () => {
  it("keeps the scope on a session that inherits a warm runtime's models", async () => {
    const project: ProjectSummary = {
      path: '/tmp/tau-model-scope-inherit-test',
      name: 'tau-model-scope-inherit-test',
      workingDirectory: '/tmp/tau-model-scope-inherit-test',
      collapsed: false,
      selected: true,
      sessions: [],
    };
    const workspace: WorkspaceSnapshot = {
      activeProjectPath: project.path,
      piPath: '/usr/local/bin/pi',
      projects: [project],
    };
    mocks.workspace = workspace;
    mocks.modelScope = ['provider/beta'];

    const { state, initialize, models, newSession } = useTau();
    await initialize();
    state.activeControllerKey = '';
    state.activeSessionId = '';
    state.controllers.splice(0);
    state.ephemeralSessions.splice(0);

    await newSession(project);
    const first = state.controllers[0];
    if (!first) throw new Error('Expected a pending controller');

    const modelsRequest = sentRequests(first, 'get_available_models')[0];
    emitRpc(first, {
      id: modelsRequest?.id,
      type: 'response',
      command: 'get_available_models',
      success: true,
      data: {
        models: [
          { provider: 'provider', id: 'alpha', name: 'Alpha', reasoning: true },
          { provider: 'provider', id: 'beta', name: 'Beta', reasoning: true },
        ],
      },
    });
    await vi.waitFor(() =>
      expect(models.value.map((model) => model.id)).toEqual(['beta']),
    );

    // A session that has been used carries everything the next one inherits,
    // which is what lets the next one open without starting a runtime.
    first.draft = 'Keep this session';
    first.efforts = ['off'];
    first.commandsLoaded = true;
    first.currentModelProvider = 'provider';
    first.currentModelId = 'beta';
    first.currentModelName = 'Beta';

    await newSession(project);
    expect(state.controllers).toHaveLength(2);
    expect(models.value.map((model) => model.id)).toEqual(['beta']);

    mocks.modelScope = [];
  });
});

describe('transcript continuity', () => {
  it('keeps streamed row ids when a settled turn rehydrates', async () => {
    const session = savedSession('continuity');
    const project: ProjectSummary = {
      path: '/tmp/tau-continuity-test',
      name: 'tau-continuity-test',
      workingDirectory: '/tmp/tau-continuity-test',
      collapsed: false,
      selected: true,
      sessions: [session],
    };
    const workspace: WorkspaceSnapshot = {
      activeProjectPath: project.path,
      piPath: '/usr/local/bin/pi',
      projects: [project],
    };
    mocks.workspace = workspace;
    const { state, initialize, selectSession } = useTau();
    await initialize();
    state.activeControllerKey = '';
    state.activeSessionId = '';
    state.controllers.splice(0);
    state.ephemeralSessions.splice(0);

    await selectSession(project, session);
    const controller = state.controllers[0];
    if (!controller) throw new Error('Expected a controller');
    const sessionState = (isStreaming: boolean): Record<string, unknown> => ({
      model: { provider: 'provider', id: 'alpha', name: 'Alpha' },
      thinkingLevel: 'high',
      sessionId: session.id,
      sessionFile: session.path,
      sessionName: '',
      isStreaming,
    });

    emitRpc(controller, {
      id: controller.bootstrapStateRequestId,
      type: 'response',
      command: 'get_state',
      success: true,
      data: sessionState(false),
    });
    await vi.waitFor(() => {
      expect(controller.startMessagesRequestId).not.toBe('');
      expect(
        sentRequests(controller, 'get_messages').some(
          (request) => request.id === controller.startMessagesRequestId,
        ),
      ).toBe(true);
    });
    emitRpc(controller, {
      id: controller.startMessagesRequestId,
      type: 'response',
      command: 'get_messages',
      success: true,
      data: { messages: [{ role: 'user', content: 'Inspect the project' }] },
    });
    await vi.waitFor(() => {
      expect(controller.messages).toHaveLength(1);
    });

    emitRpc(controller, { type: 'agent_start' });
    await vi.waitFor(() => {
      expect(sentRequests(controller, 'get_state')).toHaveLength(2);
    });
    emitRpc(controller, {
      id: sentRequests(controller, 'get_state')[1]?.id,
      type: 'response',
      command: 'get_state',
      success: true,
      data: sessionState(true),
    });
    emitTextDelta(controller, 'Partial');
    await vi.waitFor(() => {
      expect(controller.messages).toHaveLength(2);
    });
    const streamed = controller.messages.map((message) => message.id);

    emitRpc(controller, { type: 'agent_settled' });
    await vi.waitFor(() => {
      expect(sentRequests(controller, 'get_state')).toHaveLength(3);
    });
    emitRpc(controller, {
      id: sentRequests(controller, 'get_state')[2]?.id,
      type: 'response',
      command: 'get_state',
      success: true,
      data: sessionState(false),
    });
    await vi.waitFor(() => {
      expect(sentRequests(controller, 'get_messages')).toHaveLength(2);
    });
    emitRpc(controller, {
      id: sentRequests(controller, 'get_messages')[1]?.id,
      type: 'response',
      command: 'get_messages',
      success: true,
      data: {
        messages: [
          { role: 'user', content: 'Inspect the project' },
          {
            role: 'assistant',
            content: [{ type: 'text', text: 'Partial reply, completed.' }],
          },
        ],
      },
    });

    // A settled turn rewrites rows the reader may be scrolled into, so the
    // virtualizer has to recognize them or it loses their measured heights.
    await vi.waitFor(() => {
      expect(controller.messages[1]?.text).toBe('Partial reply, completed.');
    });
    expect(controller.messages.map((message) => message.id)).toEqual(streamed);
  });
});

describe('interrupting a run', () => {
  it('reopens a session Pi never acknowledged stopping', async () => {
    vi.useFakeTimers();
    try {
      const { tau, controller, session } = await setupNamedSession();
      controller.streaming = true;
      controller.working = true;
      emitRpc(controller, {
        type: 'tool_execution_start',
        toolCallId: 'call-1',
        toolName: 'bash',
        args: { command: 'sleep 600' },
      });

      await tau.stop();
      expect(sentRequests(controller, 'abort')).toHaveLength(1);
      expect(tau.stopping.value).toBe(true);

      // Pi answers the abort only once the agent is idle, so a tool call that
      // outlives it must not hold the session in a stop that never lands.
      await vi.advanceTimersByTimeAsync(2_000);
      const probe = sentRequests(controller, 'get_state')[0];
      expect(probe).toBeDefined();
      emitRpc(controller, {
        id: probe?.id,
        type: 'response',
        command: 'get_state',
        success: true,
        data: {
          model: { provider: 'provider', id: 'alpha', name: 'Alpha' },
          thinkingLevel: 'high',
          sessionId: session.id,
          sessionFile: session.path,
          sessionName: session.title,
          isStreaming: true,
        },
      });

      await vi.waitFor(() => {
        expect(tau.stopping.value).toBe(false);
      });
      expect(tau.streaming.value).toBe(true);
      expect(tau.activeFeedback.value?.message ?? '').toBe('');
      // Rehydrating mid-run would drop the deltas the run is still streaming.
      expect(sentRequests(controller, 'get_messages')).toEqual([]);

      // The stop the user asked for still arrives normally.
      emitRpc(controller, { type: 'agent_settled' });
      await vi.waitFor(() => {
        expect(tau.streaming.value).toBe(false);
      });
      expect(tau.activeFeedback.value?.message ?? '').toBe('');
      tau.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('unlocks a session whose settle event never reached Tau', async () => {
    vi.useFakeTimers();
    try {
      const { tau, controller, session } = await setupNamedSession();
      controller.streaming = true;
      controller.working = true;

      await tau.stop();
      await vi.advanceTimersByTimeAsync(2_000);
      const probe = sentRequests(controller, 'get_state')[0];
      emitRpc(controller, {
        id: probe?.id,
        type: 'response',
        command: 'get_state',
        success: true,
        data: {
          model: { provider: 'provider', id: 'alpha', name: 'Alpha' },
          thinkingLevel: 'high',
          sessionId: session.id,
          sessionFile: session.path,
          sessionName: session.title,
          isStreaming: false,
        },
      });

      await vi.waitFor(() => {
        expect(tau.streaming.value).toBe(false);
      });
      expect(tau.stopping.value).toBe(false);
      expect(tau.activeFeedback.value?.message ?? '').toBe('');
      await vi.waitFor(() => {
        expect(sentRequests(controller, 'get_messages')).toHaveLength(1);
      });
      tau.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('reconciles a delayed abort acknowledgement when settle was missed', async () => {
    vi.useFakeTimers();
    try {
      const { tau, controller, session } = await setupNamedSession();
      controller.streaming = true;
      controller.working = true;

      await tau.stop();
      const abort = sentRequests(controller, 'abort')[0];
      await vi.advanceTimersByTimeAsync(2_000);
      const probe = sentRequests(controller, 'get_state')[0];
      emitRpc(controller, {
        id: probe?.id,
        type: 'response',
        command: 'get_state',
        success: true,
        data: {
          model: { provider: 'provider', id: 'alpha', name: 'Alpha' },
          thinkingLevel: 'high',
          sessionId: session.id,
          sessionFile: session.path,
          sessionName: session.title,
          isStreaming: true,
        },
      });
      await vi.waitFor(() => expect(tau.stopping.value).toBe(false));

      const stateCount = sentRequests(controller, 'get_state').length;
      emitRpc(controller, {
        id: abort?.id,
        type: 'response',
        command: 'abort',
        success: true,
      });
      await vi.waitFor(() => {
        expect(sentRequests(controller, 'get_state')).toHaveLength(
          stateCount + 1,
        );
      });
      const settledState = sentRequests(controller, 'get_state').at(-1);
      emitRpc(controller, {
        id: settledState?.id,
        type: 'response',
        command: 'get_state',
        success: true,
        data: {
          model: { provider: 'provider', id: 'alpha', name: 'Alpha' },
          thinkingLevel: 'high',
          sessionId: session.id,
          sessionFile: session.path,
          sessionName: session.title,
          isStreaming: false,
        },
      });
      await vi.waitFor(() => {
        expect(controller.materializationMessagesRequestId).not.toBe('');
      });
      emitRpc(controller, {
        id: controller.materializationMessagesRequestId,
        type: 'response',
        command: 'get_messages',
        success: true,
        data: {
          messages: [
            { role: 'user', content: 'Stop this' },
            {
              role: 'assistant',
              content: [{ type: 'text', text: 'Stopped reply.' }],
            },
          ],
        },
      });

      await vi.waitFor(() => {
        expect(tau.streaming.value).toBe(false);
        expect(controller.messages.map((message) => message.text)).toEqual([
          'Stop this',
          'Stopped reply.',
        ]);
      });
      tau.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not resync an abort acknowledgement after agent_settled', async () => {
    vi.useFakeTimers();
    try {
      const { tau, controller } = await setupNamedSession();
      controller.streaming = true;
      controller.working = true;

      await tau.stop();
      const abort = sentRequests(controller, 'abort')[0];
      emitRpc(controller, { type: 'agent_settled' });
      await vi.waitFor(() => {
        expect(tau.stopping.value).toBe(false);
        expect(sentRequests(controller, 'get_state')).toHaveLength(1);
      });

      emitRpc(controller, {
        id: abort?.id,
        type: 'response',
        command: 'abort',
        success: true,
      });
      await Promise.resolve();
      expect(sentRequests(controller, 'get_state')).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(
        sentRequests(controller, 'get_state').filter((request) =>
          String(request.id).includes('abort-probe'),
        ),
      ).toEqual([]);
      tau.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops an abort acknowledgement from a replaced session', async () => {
    const { tau, controller } = await setupNamedSession();
    controller.streaming = true;
    controller.working = true;

    await tau.stop();
    const abort = sentRequests(controller, 'abort')[0];
    controller.sessionId = 'replacement-session';
    controller.sessionPath = '/tmp/replacement-session.jsonl';

    emitRpc(controller, {
      id: abort?.id,
      type: 'response',
      command: 'abort',
      success: true,
    });
    await Promise.resolve();

    expect(sentRequests(controller, 'get_state')).toEqual([]);
    expect(controller.streaming).toBe(true);
    tau.dispose();
  });

  it('drops an abort acknowledgement from a replaced generation', async () => {
    const { tau, controller } = await setupNamedSession();
    controller.streaming = true;
    controller.working = true;

    await tau.stop();
    const abort = sentRequests(controller, 'abort')[0];
    const previousGeneration = controller.generation;
    controller.generation += 1;

    mocks.listener?.({
      payload: {
        runtimeId: controller.runtimeId,
        generation: previousGeneration,
        kind: 'rpc',
        line: JSON.stringify({
          id: abort?.id,
          type: 'response',
          command: 'abort',
          success: true,
        }),
      },
    });
    await Promise.resolve();

    expect(sentRequests(controller, 'get_state')).toEqual([]);
    expect(controller.streaming).toBe(true);
    tau.dispose();
  });
});

describe('turn failures', () => {
  const credits = `402: {"message":"This request requires more credits.","code":402}`;

  /** Settling from Pi's messages costs a round trip, and a retry can delay it. */
  it('shows a failed turn as soon as Pi reports it', async () => {
    const { tau, controller } = await setupNamedSession();

    emitRpc(controller, {
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [],
        stopReason: 'error',
        errorMessage: credits,
      },
    });

    await vi.waitFor(() => {
      expect(controller.messages).toHaveLength(1);
    });
    expect(controller.messages[0]).toMatchObject({
      kind: 'error',
      errorLabel: 'Reply Failed',
      text: 'The account has no available credit for this request. Add credit or choose another model, then try again.',
    });
    expect(JSON.stringify(controller.messages[0])).not.toContain(credits);
    tau.dispose();
  });

  it('restores rejected prompt text without exposing the RPC error', async () => {
    const { tau, controller } = await setupNamedSession();
    controller.draft = 'Keep this prompt';

    await tau.sendMessage();
    const request = sentRequests(controller, 'prompt')[0];
    expect(controller.draft).toBe('');
    controller.draft = 'Keep this newer draft';

    emitRpc(controller, {
      id: request?.id,
      type: 'response',
      command: 'prompt',
      success: false,
      error: {
        message: 'RAW_PROMPT_REJECTION_CANARY /Users/tau/project stack trace',
      },
    });

    await vi.waitFor(() => {
      expect(feedbackMessage(controller)).toBe(
        'The message could not be sent. Reopen the session and try again.',
      );
    });
    expect(controller.draft).toBe('Keep this prompt\n\nKeep this newer draft');
    expect(controller.messages).toEqual([]);
    expect(feedbackMessage(controller)).not.toContain(
      'RAW_PROMPT_REJECTION_CANARY',
    );
    tau.dispose();
  });

  it('holds one failure through the settle that rewrites the turn', async () => {
    const { tau, controller, session } = await setupNamedSession();

    emitRpc(controller, {
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [],
        stopReason: 'error',
        errorMessage: credits,
      },
    });
    await vi.waitFor(() => {
      expect(controller.messages).toHaveLength(1);
    });

    await settleWith(controller, session, [
      { role: 'user', content: 'hello' },
      {
        role: 'assistant',
        content: [],
        stopReason: 'error',
        errorMessage: credits,
      },
    ]);

    expect(controller.messages.map((entry) => entry.kind)).toEqual([
      'user',
      'error',
    ]);
    tau.dispose();
  });

  it("keeps a failed compaction, which Pi's messages never carry", async () => {
    const { tau, controller, session } = await setupNamedSession();

    // Compaction runs inside a turn, so the prompt that started it is already
    // on the transcript and the failure belongs under it rather than above.
    await settleWith(controller, session, [{ role: 'user', content: 'hello' }]);
    emitRpc(controller, {
      type: 'compaction_end',
      reason: 'threshold',
      aborted: false,
      willRetry: false,
      errorMessage: 'Auto-compaction failed: overloaded',
    });
    await vi.waitFor(() => {
      expect(controller.messages).toHaveLength(2);
    });

    const raised = controller.messages[1]?.id;
    await settleWith(controller, session, [{ role: 'user', content: 'hello' }]);

    expect(controller.messages.map((entry) => entry.kind)).toEqual([
      'user',
      'error',
    ]);
    expect(controller.messages[1]).toMatchObject({
      errorLabel: 'Conversation Not Shortened',
      text: 'The conversation could not be shortened. Start a new session or choose a model with a larger context window.',
    });
    // The row shown while the turn ran and the one merged back are the same
    // row, so the height the virtualizer measured for it still applies.
    expect(controller.messages[1]?.id).toBe(raised);
    tau.dispose();
  });

  it('leaves an extension notice where it was raised as the turn goes on', async () => {
    const { tau, controller, session } = await setupNamedSession();

    await settleWith(controller, session, [{ role: 'user', content: 'hello' }]);
    emitRpc(controller, {
      type: 'extension_ui_request',
      id: 'notify-warning',
      method: 'notify',
      message: 'Approval is ready',
      notifyType: 'warning',
    });
    await vi.waitFor(() => {
      expect(controller.messages).toHaveLength(2);
    });

    await settleWith(controller, session, [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: [{ type: 'text', text: 'a reply' }] },
      { role: 'user', content: 'and again' },
    ]);

    expect(
      controller.messages.map((message) => [message.kind, message.text]),
    ).toEqual([
      ['user', 'hello'],
      ['notice', 'Approval is ready'],
      ['assistant', 'a reply'],
      ['user', 'and again'],
    ]);
    tau.dispose();
  });

  it('clears old feedback at compaction and keeps fresh notice order through settlement', async () => {
    const { tau, controller, session } = await setupNamedSession();
    const retained = { role: 'user', content: 'retained question' };

    await settleWith(controller, session, [retained]);
    emitRpc(controller, {
      type: 'extension_ui_request',
      id: 'old-warning',
      method: 'notify',
      message: 'old warning',
      notifyType: 'warning',
    });
    emitRpc(controller, {
      type: 'compaction_end',
      errorMessage: 'Auto-compaction failed: overloaded',
    });
    await vi.waitFor(() => {
      expect(controller.messages.map((entry) => entry.kind)).toEqual([
        'user',
        'notice',
        'error',
      ]);
    });

    const messagesBefore = sentRequests(controller, 'get_messages').length;
    emitRpc(controller, {
      type: 'compaction_end',
      result: { summary: 'short' },
    });
    await vi.waitFor(() => {
      expect(controller.messages.map((entry) => entry.kind)).toEqual(['user']);
      expect(sentRequests(controller, 'get_messages')).toHaveLength(
        messagesBefore + 1,
      );
    });

    emitTextDelta(controller, 'first output');
    emitRpc(controller, {
      type: 'extension_ui_request',
      id: 'fresh-info',
      method: 'notify',
      message: 'fresh notice',
      notifyType: 'info',
    });
    emitRpc(controller, {
      id: sentRequests(controller, 'get_messages')[messagesBefore]?.id,
      type: 'response',
      command: 'get_messages',
      success: true,
      data: {
        messages: [
          { role: 'compactionSummary', summary: 'short' },
          retained,
          {
            role: 'assistant',
            content: [{ type: 'text', text: 'first output' }],
          },
        ],
      },
    });
    await vi.waitFor(() => {
      expect(controller.messages.map((entry) => entry.text)).toEqual([
        '',
        'retained question',
        'first output',
        'fresh notice',
      ]);
    });

    emitRpc(controller, {
      type: 'tool_execution_start',
      toolCallId: 'later-tool',
      toolName: 'bash',
      args: { command: 'true' },
    });
    emitRpc(controller, {
      type: 'tool_execution_end',
      toolCallId: 'later-tool',
      result: { content: [{ type: 'text', text: 'done' }] },
      isError: false,
    });
    await settleWith(controller, session, [
      { role: 'compactionSummary', summary: 'short' },
      retained,
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'first output' },
          {
            type: 'toolCall',
            id: 'later-tool',
            name: 'bash',
            arguments: { command: 'true' },
          },
        ],
      },
      {
        role: 'toolResult',
        toolCallId: 'later-tool',
        toolName: 'bash',
        content: [{ type: 'text', text: 'done' }],
        isError: false,
      },
    ]);

    expect(controller.messages.map((entry) => entry.text)).toEqual([
      '',
      'retained question',
      'first output',
      'fresh notice',
      'true',
    ]);
    expect(
      controller.messages.filter((entry) => entry.text === 'old warning'),
    ).toEqual([]);
    tau.dispose();
  });

  it('leaves a notice raised before the first turn above it', async () => {
    const { tau, controller, session } = await setupNamedSession();

    // A session opened with no history: the notice belongs at the top, and the
    // transcript having loaded empty is not the same as its not having loaded.
    await settleWith(controller, session, []);
    emitRpc(controller, {
      type: 'extension_ui_request',
      id: 'notify-info',
      method: 'notify',
      message: 'Extension loaded',
      notifyType: 'info',
    });
    await vi.waitFor(() => {
      expect(controller.messages).toHaveLength(1);
    });

    await settleWith(controller, session, [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: [{ type: 'text', text: 'a reply' }] },
    ]);

    expect(
      controller.messages.map((message) => [message.kind, message.text]),
    ).toEqual([
      ['notice', 'Extension loaded'],
      ['user', 'hello'],
      ['assistant', 'a reply'],
    ]);
    tau.dispose();
  });

  it('keeps reviewed retry state until Pi ends the retry lifecycle', async () => {
    const { tau, controller } = await setupNamedSession();

    emitRpc(controller, {
      type: 'auto_retry_start',
      attempt: 1,
      maxAttempts: 3,
      delayMs: 1_000,
      errorMessage: `529 {"type":"error","error":{"message":"Overloaded"}}`,
    });

    await vi.waitFor(() => {
      expect(controller.retry).toEqual({
        generation: controller.generation,
        attempt: 1,
        reason: 'The model provider is temporarily unavailable.',
      });
    });

    emitRpc(controller, { type: 'agent_start' });
    await vi.waitFor(() => expect(controller.streaming).toBe(true));
    expect(controller.retry?.reason).toBe(
      'The model provider is temporarily unavailable.',
    );

    emitRpc(controller, {
      type: 'auto_retry_start',
      attempt: 2,
      maxAttempts: 3,
      delayMs: 2_000,
      errorMessage: 'fetch failed: RAW_RETRY_PROVIDER_PAYLOAD',
    });
    expect(controller.retry).toEqual({
      generation: controller.generation,
      attempt: 2,
      reason: 'The model provider could not be reached.',
    });
    expect(JSON.stringify(controller.retry)).not.toContain('RAW_RETRY');

    emitRpc(controller, {
      type: 'auto_retry_end',
      success: true,
      attempt: 2,
    });
    expect(controller.retry).toBeUndefined();
    tau.dispose();
  });

  it('clears retry state at settlement when Pi omits its end event', async () => {
    const { tau, controller } = await setupNamedSession();

    emitRpc(controller, {
      type: 'auto_retry_start',
      attempt: 1,
      maxAttempts: 3,
      delayMs: 1_000,
      errorMessage: '429 too many requests',
    });
    expect(controller.retry?.reason).toBe(
      'The model provider is receiving too many requests.',
    );

    emitRpc(controller, { type: 'agent_settled' });
    expect(controller.retry).toBeUndefined();
    tau.dispose();
  });
});

describe('prompt submission', () => {
  it.each([
    'Message was not queued. Try again.',
    'Pending messages were lost when Pi disconnected. They were not resent.',
  ])('clears stale queue status on an ordinary send: %s', async (feedback) => {
    const { tau, controller } = await setupNamedSession();
    controller.queueFeedback = feedback;
    tau.draft.value = 'Continue normally';

    await tau.sendMessage();

    expect(sentRequests(controller, 'prompt')).toHaveLength(1);
    expect(tau.queueFeedback.value).toBe('');
    tau.dispose();
  });

  it('exposes extension command eligibility and dismisses queue status', async () => {
    const { tau, controller } = await setupNamedSession();
    controller.queueFeedback = 'Message was not queued. Try again.';
    tau.dismissQueueFeedback();
    expect(tau.queueFeedback.value).toBe('');
    expect(tau.extensionCommandDraft.value).toBe(false);
    tau.dispose();
  });

  it('keeps ordinary prompt admission locked across a stale idle state response', async () => {
    const { tau, controller } = await setupNamedSession();

    tau.draft.value = 'First prompt';
    await tau.sendMessage();
    const firstRequest = sentRequests(controller, 'prompt')[0];
    const optimistic = controller.messages.find(
      (entry) => entry.text === 'First prompt',
    );
    expect(optimistic?.pending).toBe(true);
    expect(controller.submittedPrompt?.requestId).toBe(firstRequest?.id);

    tau.draft.value = 'Second prompt';
    emitRpc(controller, {
      id: 'older-idle-state',
      type: 'response',
      command: 'get_state',
      success: true,
      data: {
        sessionId: controller.sessionId,
        sessionFile: controller.sessionPath,
        sessionName: 'Main',
        model: { provider: 'fixture', id: 'model', name: 'Model' },
        thinkingLevel: 'off',
        isStreaming: false,
      },
    });
    await vi.waitFor(() => expect(controller.working).toBe(true));

    await tau.sendMessage();
    expect(sentRequests(controller, 'prompt')).toHaveLength(1);
    expect(tau.draft.value).toBe('Second prompt');

    emitRpc(controller, { type: 'agent_start' });
    await vi.waitFor(() => {
      expect(controller.submittedPrompt).toBeUndefined();
      expect(optimistic?.pending).toBeUndefined();
    });
  });

  it('keeps admission locked when its fallback state finds Pi streaming', async () => {
    const { tau, controller } = await setupNamedSession();

    tau.draft.value = 'Wait for the run';
    await tau.sendMessage();
    const promptRequest = sentRequests(controller, 'prompt')[0];
    emitRpc(controller, {
      id: promptRequest?.id,
      type: 'response',
      command: 'prompt',
      success: true,
    });

    await vi.waitFor(() => {
      expect(controller.submittedPrompt?.admissionStateRequestId).toBeTruthy();
    });
    const stateRequest = sentRequests(controller, 'get_state').at(-1);
    const messageRequestCount = sentRequests(controller, 'get_messages').length;
    emitRpc(controller, {
      id: stateRequest?.id,
      type: 'response',
      command: 'get_state',
      success: true,
      data: {
        sessionId: controller.sessionId,
        sessionFile: controller.sessionPath,
        sessionName: 'Main',
        model: { provider: 'fixture', id: 'model', name: 'Model' },
        thinkingLevel: 'off',
        isStreaming: true,
      },
    });

    await vi.waitFor(() => expect(controller.streaming).toBe(true));
    expect(controller.submittedPrompt).toBeDefined();
    expect(sentRequests(controller, 'get_messages')).toHaveLength(
      messageRequestCount,
    );

    emitRpc(controller, { type: 'agent_start' });
    await vi.waitFor(() => {
      expect(controller.submittedPrompt).toBeUndefined();
    });
  });

  it('ignores an admission probe confirmed by agent start', async () => {
    const { tau, controller } = await setupNamedSession();

    tau.draft.value = 'Start before the probe answers';
    await tau.sendMessage();
    const promptRequest = sentRequests(controller, 'prompt')[0];
    emitRpc(controller, {
      id: promptRequest?.id,
      type: 'response',
      command: 'prompt',
      success: true,
    });

    await vi.waitFor(() => {
      expect(controller.submittedPrompt?.admissionStateRequestId).toBeTruthy();
    });
    const admissionStateRequest = sentRequests(controller, 'get_state').at(-1);
    emitRpc(controller, { type: 'agent_start' });
    await vi.waitFor(() => {
      expect(controller.submittedPrompt).toBeUndefined();
    });
    const messageRequestCount = sentRequests(controller, 'get_messages').length;

    emitRpc(controller, {
      id: admissionStateRequest?.id,
      type: 'response',
      command: 'get_state',
      success: true,
      data: {
        sessionId: controller.sessionId,
        sessionFile: controller.sessionPath,
        sessionName: 'Main',
        model: { provider: 'fixture', id: 'model', name: 'Model' },
        thinkingLevel: 'off',
        isStreaming: true,
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(sentRequests(controller, 'get_messages')).toHaveLength(
      messageRequestCount,
    );
  });

  it('releases admission when its reconciliation request fails', async () => {
    const { tau, controller } = await setupNamedSession();

    tau.draft.value = 'Probe failure';
    await tau.sendMessage();
    const promptRequest = sentRequests(controller, 'prompt')[0];
    emitRpc(controller, {
      id: promptRequest?.id,
      type: 'response',
      command: 'prompt',
      success: true,
    });

    await vi.waitFor(() => {
      expect(controller.submittedPrompt?.admissionStateRequestId).toBeTruthy();
    });
    const stateRequest = sentRequests(controller, 'get_state').at(-1);
    emitRpc(controller, {
      id: stateRequest?.id,
      type: 'response',
      command: 'get_state',
      success: false,
    });

    await vi.waitFor(() => {
      expect(controller.submittedPrompt).toBeUndefined();
      expect(tau.canCompose.value).toBe(true);
    });
    expect(controller.messages[0]?.pending).toBe(true);
  });

  it('drops an absent optimistic row after post-preflight ground-truth hydration', async () => {
    const { tau, controller } = await setupNamedSession();

    tau.draft.value = 'Prompt Pi did not record';
    await tau.sendMessage();
    const promptRequest = sentRequests(controller, 'prompt')[0];
    emitRpc(controller, {
      id: promptRequest?.id,
      type: 'response',
      command: 'prompt',
      success: true,
    });

    await vi.waitFor(() => {
      expect(controller.submittedPrompt?.admissionStateRequestId).toBeTruthy();
    });
    const stateRequest = sentRequests(controller, 'get_state').at(-1);
    emitRpc(controller, {
      id: stateRequest?.id,
      type: 'response',
      command: 'get_state',
      success: true,
      data: {
        sessionId: controller.sessionId,
        sessionFile: controller.sessionPath,
        sessionName: 'Main',
        model: { provider: 'fixture', id: 'model', name: 'Model' },
        thinkingLevel: 'off',
        isStreaming: false,
      },
    });

    await vi.waitFor(() => {
      expect(
        controller.submittedPrompt?.admissionMessagesRequestId,
      ).toBeTruthy();
    });
    const messagesRequest = sentRequests(controller, 'get_messages').at(-1);
    emitRpc(controller, {
      id: messagesRequest?.id,
      type: 'response',
      command: 'get_messages',
      success: true,
      data: { messages: [] },
    });

    await vi.waitFor(() => {
      expect(controller.submittedPrompt).toBeUndefined();
      expect(controller.messages).toEqual([]);
    });
    expect(tau.canCompose.value).toBe(true);
  });

  it('does not restore a send Pi accepted before delivery reports failure', async () => {
    const { tau, controller } = await setupNamedSession();
    const defaultInvoke = vi.mocked(invoke).getMockImplementation();
    let rejectSend: ((error: Error) => void) | undefined;
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      const request = (args as { request?: { type?: string } })?.request;
      if (command === 'send_pi' && request?.type === 'prompt') {
        await new Promise<never>((_resolve, reject) => {
          rejectSend = reject;
        });
      }
      return defaultInvoke?.(command, args);
    });

    try {
      tau.draft.value = 'Already accepted';
      const submission = tau.sendMessage();
      await vi.waitFor(() => {
        expect(controller.submittedPrompt).toBeDefined();
      });
      tau.draft.value = 'A newer draft';

      emitRpc(controller, { type: 'agent_start' });
      await vi.waitFor(() => {
        expect(controller.submittedPrompt).toBeUndefined();
      });
      rejectSend?.(new Error('Late delivery failure'));
      await submission;

      expect(controller.submittedPrompt).toBeUndefined();
      expect(controller.promptSubmitting).toBe(false);
      expect(controller.streaming).toBe(true);
      expect(controller.working).toBe(true);
      expect(tau.draft.value).toBe('A newer draft');
      expect(
        controller.messages.some(
          (entry) => entry.kind === 'user' && entry.text === 'Already accepted',
        ),
      ).toBe(true);
    } finally {
      if (defaultInvoke) vi.mocked(invoke).mockImplementation(defaultInvoke);
    }
  });

  it('restores a failed send to its session without disturbing later edits', async () => {
    const { tau, controller, project, session } = await setupNamedSession();
    const defaultInvoke = vi.mocked(invoke).getMockImplementation();
    let rejectSend: ((error: Error) => void) | undefined;
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      const request = (args as { request?: { type?: string } })?.request;
      if (command === 'send_pi' && request?.type === 'prompt') {
        await new Promise<never>((_resolve, reject) => {
          rejectSend = reject;
        });
      }
      return defaultInvoke?.(command, args);
    });

    try {
      tau.draft.value = '  Keep this after failure  ';
      const submission = tau.sendMessage();
      await vi.waitFor(() => {
        expect(controller.promptSubmitting).toBe(true);
      });
      expect(tau.draft.value).toBe('');
      const failedRequestId = controller.submittedPrompt?.requestId;
      if (!failedRequestId) throw new Error('Expected a submitted prompt');
      tau.draft.value = 'Keep this newer draft';
      await tau.newSession(project);
      tau.draft.value = 'Other session draft';

      rejectSend?.(new Error('Pi is unavailable'));
      await submission;

      expect(controller.promptSubmitting).toBe(false);
      expect(tau.draft.value).toBe('Other session draft');
      await tau.selectSession(project, session);
      expect(tau.canCompose.value).toBe(true);
      expect(tau.draft.value).toBe(
        '  Keep this after failure  \n\nKeep this newer draft',
      );

      tau.draft.value = 'Edited after recovery';
      const failureStatus = feedbackMessage(controller);
      emitRpc(controller, {
        id: failedRequestId,
        type: 'response',
        command: 'prompt',
        success: false,
      });
      await vi.waitFor(() => {
        expect(tau.draft.value).toBe('Edited after recovery');
      });
      expect(feedbackMessage(controller)).toBe(failureStatus);
      expect(
        controller.messages.some(
          (entry) =>
            entry.kind === 'user' && entry.text === 'Keep this after failure',
        ),
      ).toBe(false);
    } finally {
      if (defaultInvoke) vi.mocked(invoke).mockImplementation(defaultInvoke);
    }
  });
});

describe('session naming', () => {
  it('renames the selected session optimistically and stores the echoed name', async () => {
    const { tau, project, controller } = await setupNamedSession();
    expect(tau.canRenameSession.value).toBe(true);

    const rename = tau.renameSession('  Migration   plan  ');
    expect(tau.sessionTitle.value).toBe('Migration plan');
    expect(tau.projectSessions(project)[0]?.titleMarkdown).toBe(
      'Migration plan',
    );
    expect(tau.projectSessions(project)[0]?.title).toBe('Migration plan');
    await rename;
    expect(sentRequests(controller, 'set_session_name')).toEqual([
      {
        id: expect.any(String),
        type: 'set_session_name',
        name: 'Migration plan',
      },
    ]);

    emitRpc(controller, {
      id: sentRequests(controller, 'set_session_name')[0]?.id,
      type: 'response',
      command: 'set_session_name',
      success: true,
    });
    emitRpc(controller, {
      type: 'session_info_changed',
      name: 'Migration plan',
    });
    await answerSessionNameRefresh(controller, 'Migration plan');
    await vi.waitFor(() => {
      expect(invoke).toHaveBeenCalledWith(
        'register_session',
        expect.objectContaining({ sessionName: 'Migration plan' }),
      );
      expect(tau.canRenameSession.value).toBe(true);
    });
  });

  it('does not let an older state read roll back an optimistic rename', async () => {
    const { tau, controller } = await setupNamedSession();
    const { rpc } = await import('../../lib/pi/runtime');
    const staleRequestId = nextRequestId('stale-name-state');
    await rpc(controller, { id: staleRequestId, type: 'get_state' });

    await tau.renameSession('Optimistic name');
    emitRpc(controller, {
      id: staleRequestId,
      type: 'response',
      command: 'get_state',
      success: true,
      data: {
        sessionId: controller.sessionId,
        sessionFile: controller.sessionPath,
        sessionName: 'naming-target',
        isStreaming: false,
      },
    });

    await vi.waitFor(() => {
      expect(tau.sessionTitle.value).toBe('Optimistic name');
    });
  });

  it('rechecks Pi after a rename send fails during a concurrent invalidation', async () => {
    const { tau, controller } = await setupNamedSession();
    const defaultInvoke = vi.mocked(invoke).getMockImplementation();
    let rejectRename!: (error: unknown) => void;
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      const request = (args as { request?: { type?: string } })?.request;
      if (command === 'send_pi' && request?.type === 'set_session_name') {
        return await new Promise((_resolve, reject) => {
          rejectRename = reject;
        });
      }
      return defaultInvoke?.(command, args);
    });

    try {
      const rename = tau.renameSession('Optimistic name');
      await vi.waitFor(() => {
        expect(controller.pendingSessionRename).toBeDefined();
      });
      emitRpc(controller, {
        type: 'session_info_changed',
        name: 'Untrusted concurrent payload',
      });
      await answerSessionNameRefresh(controller, 'Extension name');
      expect(tau.sessionTitle.value).toBe('Optimistic name');

      rejectRename(new Error('Pi is unavailable'));
      await rename;
      await vi.waitFor(() => {
        expect(sentRequests(controller, 'get_state')).toHaveLength(2);
      });
      await answerSessionNameRefresh(controller, 'Extension name');
      await vi.waitFor(() => {
        expect(tau.sessionTitle.value).toBe('Extension name');
      });
    } finally {
      if (defaultInvoke) vi.mocked(invoke).mockImplementation(defaultInvoke);
    }
  });

  it('adopts a name Pi reports without being asked', async () => {
    const { tau, project, controller } = await setupNamedSession();

    emitRpc(controller, {
      type: 'session_info_changed',
      name: 'Untrusted event payload',
    });
    await vi.waitFor(() => {
      expect(sentRequests(controller, 'get_state')).toHaveLength(1);
    });
    expect(tau.sessionTitle.value).toBe('naming-target');
    await answerSessionNameRefresh(controller, 'Named by an extension');

    await vi.waitFor(() => {
      expect(tau.sessionTitle.value).toBe('Named by an extension');
      expect(tau.projectSessions(project)[0]?.title).toBe(
        'Named by an extension',
      );
    });
    expect(invoke).toHaveBeenCalledWith(
      'register_session',
      expect.objectContaining({ sessionName: 'Named by an extension' }),
    );
  });

  it('coalesces repeated notifications and applies only the latest confirmed name', async () => {
    const { tau, controller } = await setupNamedSession();
    controller.currentModelName = 'Keep this model';
    controller.messages = [{ id: 'keep-row', kind: 'assistant', text: 'Keep' }];
    controller.streaming = true;

    emitRpc(controller, {
      type: 'session_info_changed',
      name: 'First untrusted payload',
    });
    await vi.waitFor(() => {
      expect(controller.sessionNameStateRequestId).not.toBe('');
    });
    const firstRequestId = controller.sessionNameStateRequestId;
    emitRpc(controller, {
      type: 'session_info_changed',
      name: 'Second untrusted payload',
    });
    expect(sentRequests(controller, 'get_state')).toHaveLength(1);

    emitRpc(controller, {
      id: firstRequestId,
      type: 'response',
      command: 'get_state',
      success: true,
      data: {
        sessionId: controller.sessionId,
        sessionFile: controller.sessionPath,
        sessionName: 'Stale confirmed name',
        isStreaming: false,
      },
    });
    await vi.waitFor(() => {
      expect(sentRequests(controller, 'get_state')).toHaveLength(2);
    });
    expect(tau.sessionTitle.value).toBe('naming-target');

    await answerSessionNameRefresh(controller, 'Latest confirmed name');
    await vi.waitFor(() => {
      expect(tau.sessionTitle.value).toBe('Latest confirmed name');
    });
    expect(controller.currentModelName).toBe('Keep this model');
    expect(controller.messages).toEqual([
      { id: 'keep-row', kind: 'assistant', text: 'Keep' },
    ]);
    expect(controller.streaming).toBe(true);
  });

  it('reads the name back from Pi when it rejects a rename', async () => {
    const { tau, project, controller, session } = await setupNamedSession();
    emitRpc(controller, { type: 'session_info_changed', name: 'Named in Pi' });
    await answerSessionNameRefresh(controller, 'Named in Pi');
    await vi.waitFor(() => {
      expect(controller.sessionName).toBe('Named in Pi');
    });

    tau.projectSessions(project)[0]!.titleMarkdown = 'Named\n\nin Pi';
    await tau.renameSession('Named in Tau');
    expect(tau.sessionTitle.value).toBe('Named in Tau');
    expect(tau.projectSessions(project)[0]?.titleMarkdown).toBe('Named in Tau');
    expect(tau.projectSessions(project)[0]?.title).toBe('Named in Tau');
    emitRpc(controller, {
      id: sentRequests(controller, 'set_session_name')[0]?.id,
      type: 'response',
      command: 'set_session_name',
      success: false,
      error: { message: 'Session name cannot be empty' },
    });
    expect(tau.projectSessions(project)[0]?.titleMarkdown).toBe(
      'Named\n\nin Pi',
    );

    await vi.waitFor(() => {
      expect(feedbackMessage(controller)).toBe(
        'The session could not be renamed. Choose another name and try again.',
      );
      expect(sentRequests(controller, 'get_state')).toHaveLength(2);
    });
    emitRpc(controller, {
      id: sentRequests(controller, 'get_state')[1]?.id,
      type: 'response',
      command: 'get_state',
      success: true,
      data: {
        model: { provider: 'provider', id: 'alpha', name: 'Alpha' },
        thinkingLevel: 'high',
        sessionId: session.id,
        sessionFile: session.path,
        sessionName: 'Named in Pi',
        isStreaming: false,
      },
    });

    await vi.waitFor(() => {
      expect(tau.sessionTitle.value).toBe('Named in Pi');
      expect(tau.projectSessions(project)[0]?.title).toBe('Named in Pi');
      expect(tau.projectSessions(project)[0]?.titleMarkdown).toBe(
        'Named in Pi',
      );
    });
  });

  it('keeps rename copy when the recovery refresh also fails', async () => {
    const { tau, controller } = await setupNamedSession();
    await tau.renameSession('Named in Tau');
    const defaultInvoke = vi.mocked(invoke).getMockImplementation();
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      const request = (args as { request?: { type?: string } })?.request;
      if (command === 'send_pi' && request?.type === 'get_state') {
        throw new Error('RAW_RENAME_RECOVERY_CANARY');
      }
      return defaultInvoke?.(command, args);
    });

    try {
      emitRpc(controller, {
        id: sentRequests(controller, 'set_session_name')[0]?.id,
        type: 'response',
        command: 'set_session_name',
        success: false,
        error: { message: 'RAW_RENAME_REJECTION_CANARY' },
      });

      await vi.waitFor(() => {
        expect(feedbackMessage(controller)).toBe(
          'The session could not be renamed. Choose another name and try again.',
        );
      });
    } finally {
      if (defaultInvoke) vi.mocked(invoke).mockImplementation(defaultInvoke);
      tau.dispose();
    }
  });

  it('rolls the optimistic title back when sending the rename fails', async () => {
    const { tau, project, controller } = await setupNamedSession();
    const session = tau.projectSessions(project)[0]!;
    session.titleMarkdown = 'Original\n\n**preview**';
    const defaultInvoke = vi.mocked(invoke).getMockImplementation();
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (command === 'send_pi') throw new Error('Pi is unavailable');
      return defaultInvoke?.(command, args);
    });

    try {
      await tau.renameSession('Name that cannot be sent');

      expect(controller.sessionName).toBe('naming-target');
      expect(tau.sessionTitle.value).toBe('naming-target');
      expect(tau.projectSessions(project)[0]?.title).toBe('naming-target');
      expect(tau.projectSessions(project)[0]?.titleMarkdown).toBe(
        'Original\n\n**preview**',
      );
      expect(feedbackMessage(controller)).toBe(
        'The session could not be renamed. Choose another name and try again.',
      );
      expect(controller.pendingSessionRename).toBeUndefined();
    } finally {
      if (defaultInvoke) vi.mocked(invoke).mockImplementation(defaultInvoke);
    }
  });

  it('leaves a session Pi has no file for unnamed', async () => {
    const { tau, project } = await setupNamedSession();
    await tau.newSession(project);
    const controller = tau.state.controllers.find(
      (candidate) => candidate.phantom,
    );
    if (!controller) throw new Error('Expected a phantom controller');

    expect(tau.canRenameSession.value).toBe(false);
    await tau.renameSession('Too early');
    expect(sentRequests(controller, 'set_session_name')).toEqual([]);
  });
});

describe('project removal', () => {
  it('leaves the draft, controller, and selection intact when removal is cancelled', async () => {
    const { tau, project, session, controller } = await setupNamedSession();
    controller.draft = 'Keep this draft';
    const controllerCount = tau.state.controllers.length;

    tau.requestProjectRemoval(project);
    expect(tau.state.projectRemoval).toMatchObject({
      project: { path: project.path },
      busy: false,
      error: '',
    });

    tau.cancelProjectRemoval();

    expect(tau.state.projectRemoval).toBeNull();
    expect(controller.draft).toBe('Keep this draft');
    expect(tau.state.controllers).toHaveLength(controllerCount);
    expect(tau.state.controllers).toContain(controller);
    expect(tau.state.activeProjectPath).toBe(project.path);
    expect(tau.state.activeSessionId).toBe(session.id);
    expect(vi.mocked(invoke)).not.toHaveBeenCalledWith(
      'remove_project',
      expect.anything(),
    );
    expect(stoppedRuntimes()).toEqual([]);
    tau.dispose();
  });

  it('does not retarget repeated requests after the active project changes', async () => {
    const { tau, project } = await setupNamedSession();
    const otherProject: ProjectSummary = {
      path: '/tmp/tau-other-project',
      name: 'tau-other-project',
      workingDirectory: '/tmp/tau-other-project',
      collapsed: false,
      selected: false,
      sessions: [],
    };
    const workspace = tau.state.workspace;
    if (!workspace) throw new Error('Expected a workspace');
    workspace.projects.push(otherProject);

    tau.requestProjectRemoval(project);
    tau.requestProjectRemoval(otherProject);
    tau.state.activeProjectPath = otherProject.path;
    workspace.activeProjectPath = otherProject.path;

    expect(tau.state.projectRemoval?.project.path).toBe(project.path);
    await tau.confirmProjectRemoval();

    expect(invoke).toHaveBeenCalledWith(
      'remove_project',
      expect.objectContaining({ path: project.path }),
    );
    expect(tau.state.workspace?.projects).not.toContain(project);
    expect(
      tau.state.workspace?.projects.map((candidate) => candidate.path),
    ).toContain(otherProject.path);
    tau.dispose();
  });

  it('dismisses a removal whose target is no longer in the workspace', async () => {
    const { tau, project, controller } = await setupNamedSession();
    tau.requestProjectRemoval(project);
    const workspace = tau.state.workspace;
    if (!workspace) throw new Error('Expected a workspace');
    workspace.projects = [];

    await tau.confirmProjectRemoval();

    expect(tau.state.projectRemoval).toBeNull();
    expect(vi.mocked(invoke)).not.toHaveBeenCalledWith(
      'remove_project',
      expect.anything(),
    );
    expect(stoppedRuntimes()).toEqual([]);
    expect(controller.disposed).toBe(false);
    tau.dispose();
  });

  it('defers duplicate confirmations to one removal request', async () => {
    const { tau, project } = await setupNamedSession();
    const defaultInvoke = vi.mocked(invoke).getMockImplementation();
    let finishRemoval: ((workspace: WorkspaceSnapshot) => void) | undefined;
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (command === 'remove_project') {
        return await new Promise<WorkspaceSnapshot>((resolve) => {
          finishRemoval = resolve;
        });
      }
      return defaultInvoke?.(command, args);
    });

    try {
      tau.requestProjectRemoval(project);
      const firstConfirmation = tau.confirmProjectRemoval();
      const duplicateConfirmation = tau.confirmProjectRemoval();
      await vi.waitFor(() => expect(finishRemoval).toBeDefined());

      expect(
        vi
          .mocked(invoke)
          .mock.calls.filter(([command]) => command === 'remove_project'),
      ).toHaveLength(1);

      finishRemoval?.({ activeProjectPath: '', piPath: null, projects: [] });
      await Promise.all([firstConfirmation, duplicateConfirmation]);
    } finally {
      if (defaultInvoke) vi.mocked(invoke).mockImplementation(defaultInvoke);
      tau.dispose();
    }
  });

  it('starts one new removal request when a failed confirmation is retried', async () => {
    const { tau, project, controller } = await setupNamedSession();
    const defaultInvoke = vi.mocked(invoke).getMockImplementation();
    let attempts = 0;
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (command === 'remove_project' && attempts++ === 0)
        throw new Error('Could not update the project registry');
      return defaultInvoke?.(command, args);
    });

    try {
      tau.requestProjectRemoval(project);
      await tau.confirmProjectRemoval();
      expect(tau.state.projectRemoval).toMatchObject({
        project: { path: project.path },
        busy: false,
        error: 'The project could not be removed. Try again.',
      });
      expect(controller.disposed).toBe(false);

      await tau.confirmProjectRemoval();

      expect(attempts).toBe(2);
      expect(
        vi
          .mocked(invoke)
          .mock.calls.filter(([command]) => command === 'remove_project'),
      ).toHaveLength(2);
    } finally {
      if (defaultInvoke) vi.mocked(invoke).mockImplementation(defaultInvoke);
      tau.dispose();
    }
  });

  it('persists removal before disposing controllers and blocks project actions meanwhile', async () => {
    const { tau, project, controller } = await setupNamedSession();
    const defaultInvoke = vi.mocked(invoke).getMockImplementation();
    let rejectRemoval: ((error: unknown) => void) | undefined;
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (command === 'remove_project') {
        return await new Promise<WorkspaceSnapshot>((_resolve, reject) => {
          rejectRemoval = reject;
        });
      }
      return defaultInvoke?.(command, args);
    });

    try {
      controller.draft = 'Keep this draft';
      const controllerCount = tau.state.controllers.length;
      tau.requestProjectRemoval(project);
      const removal = tau.confirmProjectRemoval();
      await vi.waitFor(() => {
        expect(tau.isProjectRemoving(project.path)).toBe(true);
      });

      expect(controller.disposed).toBe(false);
      expect(stoppedRuntimes()).toEqual([]);
      await tau.newSession(project);
      expect(tau.state.controllers).toHaveLength(controllerCount);

      rejectRemoval?.(new Error('Could not update the project registry'));
      await removal;

      expect(tau.isProjectRemoving(project.path)).toBe(false);
      expect(controller.disposed).toBe(false);
      expect(controller.draft).toBe('Keep this draft');
      expect(feedbackMessage(controller)).toBe('');
      expect(tau.state.workspaceFeedback).toEqual([]);
      expect(tau.state.projectRemoval?.error).toBe(
        'The project could not be removed. Try again.',
      );
      expect(stoppedRuntimes()).toEqual([]);
    } finally {
      if (defaultInvoke) vi.mocked(invoke).mockImplementation(defaultInvoke);
      tau.dispose();
    }
  });

  it('stops and discards project controllers only after persistence succeeds', async () => {
    const { tau, project, controller } = await setupNamedSession();
    const defaultInvoke = vi.mocked(invoke).getMockImplementation();
    let finishRemoval: ((workspace: WorkspaceSnapshot) => void) | undefined;
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (command === 'remove_project') {
        return await new Promise<WorkspaceSnapshot>((resolve) => {
          finishRemoval = resolve;
        });
      }
      return defaultInvoke?.(command, args);
    });

    try {
      tau.requestProjectRemoval(project);
      const removal = tau.confirmProjectRemoval();
      await vi.waitFor(() => expect(finishRemoval).toBeDefined());
      expect(controller.disposed).toBe(false);
      expect(stoppedRuntimes()).toEqual([]);

      finishRemoval?.({ activeProjectPath: '', piPath: null, projects: [] });
      await removal;

      expect(stoppedRuntimes()).toEqual([controller.runtimeId]);
      expect(tau.state.controllers).not.toContain(controller);
      expect(tau.state.workspace?.projects).toEqual([]);
      expect(tau.state.activeProjectPath).toBe('');
    } finally {
      if (defaultInvoke) vi.mocked(invoke).mockImplementation(defaultInvoke);
      tau.dispose();
    }
  });
});

describe('session settings', () => {
  it('disables both selectors until an effort request resolves', async () => {
    const { tau, controller } = await setupNamedSession();
    controller.efforts = ['high', 'max'];

    await tau.selectEffort('high');
    const request = sentRequests(controller, 'set_thinking_level')[0];
    expect(request).toBeDefined();
    expect(tau.settingsDisabled.value).toBe(true);

    await tau.selectEffort('max');
    expect(sentRequests(controller, 'set_thinking_level')).toHaveLength(1);

    emitRpc(controller, {
      id: request?.id,
      type: 'response',
      command: 'set_thinking_level',
      success: true,
    });
    await vi.waitFor(() => {
      expect(tau.settingsDisabled.value).toBe(false);
    });
    expect(controller.currentEffort).toBe('high');
    tau.dispose();
  });

  it('unlocks selectors when Pi never confirms a setting', async () => {
    const { tau, controller } = await setupNamedSession();
    controller.efforts = ['high'];
    vi.useFakeTimers();

    try {
      await tau.selectEffort('high');
      expect(tau.settingsDisabled.value).toBe(true);

      await vi.advanceTimersByTimeAsync(10_000);

      expect(tau.settingsDisabled.value).toBe(false);
      expect(controller.pendingEffort).toBe('');
      expect(feedbackMessage(controller)).toBe(
        'The setting could not be confirmed. Try again.',
      );
    } finally {
      vi.useRealTimers();
      tau.dispose();
    }
  });

  it('keeps both selectors disabled until a model change is read back', async () => {
    const { tau, controller, session } = await setupNamedSession();
    controller.models = [
      { provider: 'provider', id: 'alpha', name: 'Alpha', reasoning: true },
      { provider: 'provider', id: 'beta', name: 'Beta', reasoning: true },
    ];

    await tau.selectModel('provider/beta');
    const request = sentRequests(controller, 'set_model')[0];
    expect(request).toBeDefined();
    expect(tau.settingsDisabled.value).toBe(true);

    emitRpc(controller, {
      id: request?.id,
      type: 'response',
      command: 'set_model',
      success: true,
    });
    await vi.waitFor(() => {
      expect(sentRequests(controller, 'get_state')).toHaveLength(1);
    });
    expect(tau.settingsDisabled.value).toBe(true);

    emitRpc(controller, {
      id: sentRequests(controller, 'get_state')[0]?.id,
      type: 'response',
      command: 'get_state',
      success: true,
      data: {
        model: { provider: 'provider', id: 'beta', name: 'Beta' },
        thinkingLevel: 'off',
        sessionId: session.id,
        sessionFile: session.path,
        sessionName: session.title,
        isStreaming: false,
      },
    });
    await vi.waitFor(() => {
      expect(tau.settingsDisabled.value).toBe(false);
    });
    expect(controller.currentModelId).toBe('beta');
    tau.dispose();
  });
});

describe('workspace ownership gate', () => {
  it('blocks retained-workspace actions while ownership is pending', async () => {
    const session = savedSession('retained');
    const project: ProjectSummary = {
      path: '/tmp/tau-retained',
      name: 'tau-retained',
      workingDirectory: '/tmp/tau-retained',
      collapsed: false,
      selected: true,
      sessions: [session],
    };
    let resolveClaim: (() => void) | undefined;
    const claim = vi.spyOn(frontendOwnership, 'claim').mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveClaim = resolve;
        }),
    );
    const tau = useTau();
    tau.state.workspace = {
      activeProjectPath: project.path,
      piPath: '/usr/local/bin/pi',
      projects: [project],
    };
    tau.state.activeProjectPath = '';
    tau.state.activeSessionId = '';
    tau.state.controllers.splice(0);
    vi.mocked(invoke).mockClear();

    try {
      const pending = tau.initialize();
      await vi.waitFor(() => expect(resolveClaim).toBeDefined());
      expect(tau.projectActionsDisabled.value).toBe(true);
      await tau.selectSession(project, session);
      await tau.newSession(project);
      expect(tau.state.activeSessionId).toBe('');
      expect(
        vi
          .mocked(invoke)
          .mock.calls.some(([command]) => command.startsWith('start_pi')),
      ).toBe(false);
      resolveClaim?.();
      await pending;
    } finally {
      claim.mockRestore();
      tau.dispose();
    }
  });

  it('lets a remount adopt a pending saved-session startup', async () => {
    const session = { ...savedSession('adopted'), selected: true };
    const project: ProjectSummary = {
      path: '/tmp/tau-adopted',
      name: 'tau-adopted',
      workingDirectory: '/tmp/tau-adopted',
      collapsed: false,
      selected: true,
      sessions: [session],
    };
    mocks.workspace = {
      activeProjectPath: project.path,
      piPath: '/usr/local/bin/pi',
      projects: [project],
    };
    const defaultInvoke = vi.mocked(invoke).getMockImplementation();
    let resolveStart: ((generation: number) => void) | undefined;
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (command === 'start_pi') {
        return await new Promise<number>((resolve) => {
          resolveStart = resolve;
        });
      }
      return defaultInvoke?.(command, args);
    });
    const first = useTau();
    first.state.controllers.splice(0);
    first.state.ephemeralSessions.splice(0);
    first.state.workspace = null;
    vi.mocked(invoke).mockClear();

    try {
      const pending = first.initialize();
      await vi.waitFor(() => expect(resolveStart).toBeDefined());
      first.dispose();
      const replacement = useTau();
      const adopted = replacement.initialize();
      resolveStart?.(17);
      await Promise.all([pending, adopted]);

      expect(
        vi
          .mocked(invoke)
          .mock.calls.filter(([command]) => command === 'start_pi'),
      ).toHaveLength(1);
      expect(
        vi
          .mocked(invoke)
          .mock.calls.filter(([command]) => command === 'stop_pi'),
      ).toHaveLength(0);
      expect(replacement.state.controllers[0]?.generation).toBe(17);
      replacement.dispose();
    } finally {
      if (defaultInvoke) vi.mocked(invoke).mockImplementation(defaultInvoke);
    }
  });

  it('shows reload guidance for an ownership conflict', async () => {
    const claim = vi
      .spyOn(frontendOwnership, 'claim')
      .mockRejectedValueOnce(new OwnershipClaimError('conflict'));
    const tau = useTau();
    tau.state.workspace = null;
    tau.state.workspaceFeedback = [];

    try {
      await tau.initialize();
      expect(tau.state.ownershipFailure).toBe('conflict');
      expect(tau.state.workspaceFeedback.at(-1)).toMatchObject({
        message: 'Another Tau window owns Pi. Reload Tau to continue.',
        action: 'reload',
      });
      expect(tau.projectActionsDisabled.value).toBe(true);
    } finally {
      claim.mockRestore();
      tau.dispose();
    }
  });
});

describe('workspace failure copy', () => {
  it('does not load a workspace when native ownership cannot be claimed', async () => {
    const claim = vi
      .spyOn(frontendOwnership, 'claim')
      .mockRejectedValueOnce(new Error('RAW_OWNER_CANARY'));
    const tau = useTau();
    tau.state.workspace = null;
    tau.state.workspaceFeedback = [];
    vi.mocked(invoke).mockClear();

    try {
      await tau.initialize();
      expect(tau.state.workspaceFeedback.at(-1)).toMatchObject({
        message: 'Tau could not prepare Pi. Try again.',
        action: 'initialize',
      });
      expect(
        vi
          .mocked(invoke)
          .mock.calls.some(([command]) => command === 'load_workspace'),
      ).toBe(false);
      expect(
        vi
          .mocked(invoke)
          .mock.calls.some(([command]) => command.startsWith('start_pi')),
      ).toBe(false);
    } finally {
      claim.mockRestore();
      tau.dispose();
    }
  });

  it('does not expose a raw workspace rejection before a session exists', async () => {
    const defaultInvoke = vi.mocked(invoke).getMockImplementation();
    const canary =
      'Could not parse /Users/tau/projects.json: RAW_WORKSPACE_CANARY';
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (command === 'load_workspace') throw new Error(canary);
      return defaultInvoke?.(command, args);
    });
    const tau = useTau();
    tau.state.activeProjectPath = '';
    tau.state.activeSessionId = '';
    tau.state.activeSessionPath = '';
    tau.state.activeControllerKey = '';
    tau.state.controllers.splice(0);
    tau.state.workspaceFeedback = [];

    try {
      await tau.initialize();
      expect(tau.state.workspaceFeedback.at(-1)).toMatchObject({
        message:
          'Your projects could not be loaded. Restart Tau and try again.',
        action: 'reload',
      });
      expect(tau.state.workspaceFeedback.at(-1)?.message ?? '').not.toContain(
        canary,
      );
    } finally {
      if (defaultInvoke) vi.mocked(invoke).mockImplementation(defaultInvoke);
      tau.dispose();
    }
  });
});

describe('workspace action status', () => {
  it('does not roll back a newer repeated fold intent after an older failure', async () => {
    const { tau, project } = await setupNamedSession();
    const original = vi.mocked(invoke).getMockImplementation();
    let rejectFirst: ((reason: Error) => void) | undefined;
    let writes = 0;
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (command === 'set_project_collapsed' && writes++ === 0)
        return await new Promise((_resolve, reject) => {
          rejectFirst = reject;
        });
      return original?.(command, args);
    });
    try {
      const first = tau.toggleProject(project);
      const second = tau.toggleProject(project);
      const third = tau.toggleProject(project);
      expect(project.collapsed).toBe(true);
      await vi.waitFor(() => expect(rejectFirst).toBeDefined());
      rejectFirst!(new Error('failed'));
      await Promise.all([first, second, third]);
      expect(project.collapsed).toBe(true);
      expect(writes).toBe(3);
    } finally {
      if (original) vi.mocked(invoke).mockImplementation(original);
      tau.dispose();
    }
  });
  it('restores the last confirmed value after consecutive failed folds', async () => {
    const { tau, project } = await setupNamedSession();
    const original = vi.mocked(invoke).getMockImplementation();
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (command === 'set_project_collapsed') throw new Error('failed');
      return original?.(command, args);
    });
    try {
      const first = tau.toggleProject(project);
      const second = tau.toggleProject(project);
      await Promise.all([first, second]);
      expect(project.collapsed).toBe(false);
    } finally {
      if (original) vi.mocked(invoke).mockImplementation(original);
      tau.dispose();
    }
  });

  it('clears a stale action error when the action is retried', async () => {
    const { tau, project, controller } = await setupNamedSession();
    const defaultInvoke = vi.mocked(invoke).getMockImplementation();
    let attempts = 0;
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (command === 'set_project_collapsed' && attempts++ === 0) {
        throw new Error('Could not update the project');
      }
      return defaultInvoke?.(command, args);
    });

    try {
      await tau.toggleProject(project);
      expect(tau.state.workspaceFeedback.at(-1)?.message ?? '').toBe(
        'The sidebar change could not be saved. Try again.',
      );
      expect(feedbackMessage(controller)).toBe('');
      expect(tau.activeFeedback.value?.message ?? '').toBe(
        'The sidebar change could not be saved. Try again.',
      );

      tau.acknowledgeFeedback(tau.activeFeedback.value!);
      await tau.toggleProject(project);
      expect(tau.activeFeedback.value?.message ?? '').toBe('');
    } finally {
      if (defaultInvoke) vi.mocked(invoke).mockImplementation(defaultInvoke);
      tau.dispose();
    }
  });
});

describe('archive failure locality', () => {
  it('preserves newer restore intent when an older archive fails', async () => {
    const { tau, project, session, controller } = await setupNamedSession();
    controller.ready = true;
    controller.starting = false;
    const original = vi.mocked(invoke).getMockImplementation();
    let rejectArchive: ((error: Error) => void) | undefined;
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (command === 'archive_session')
        return await new Promise((_resolve, reject) => {
          rejectArchive = reject;
        });
      return original?.(command, args);
    });
    try {
      const archive = tau.archiveSession(project, session);
      const restore = tau.unarchiveSession(project, session);
      await vi.waitFor(() => expect(rejectArchive).toBeDefined());
      rejectArchive!(new Error('failed'));
      await Promise.all([archive, restore]);
      expect(session.archived).toBe(false);
    } finally {
      if (original) vi.mocked(invoke).mockImplementation(original);
      tau.dispose();
    }
  });

  it('keeps a delayed archive failure local until the action is retried', async () => {
    const {
      tau,
      project,
      firstSession,
      secondSession,
      firstController,
      secondController,
    } = await setupExtensionControllers();
    await tau.selectSession(project, firstSession);
    const defaultInvoke = vi.mocked(invoke).getMockImplementation();
    let archiveAttempts = 0;
    let rejectArchive: ((error: unknown) => void) | undefined;
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (command === 'archive_session' && archiveAttempts++ === 0) {
        return await new Promise<WorkspaceSnapshot>((_resolve, reject) => {
          rejectArchive = reject;
        });
      }
      return defaultInvoke?.(command, args);
    });

    try {
      firstController.starting = false;
      firstController.stopping = false;
      firstController.syncing = false;
      firstController.streaming = false;
      firstController.working = false;
      firstController.connectingRemote = false;
      firstController.ready = true;
      const archive = tau.archiveSession(project, firstSession);
      await vi.waitFor(() => expect(rejectArchive).toBeDefined());
      await tau.selectSession(project, secondSession);
      rejectArchive?.(new Error('Could not archive the session'));
      await archive;

      expect(feedbackMessage(firstController)).toBe(
        'The session could not be archived. Try again.',
      );
      expect(firstController.unread).toBe(true);
      expect(feedbackMessage(secondController)).toBe('');

      await tau.selectSession(project, firstSession);
      expect(tau.activeFeedback.value?.message ?? '').toBe(
        'The session could not be archived. Try again.',
      );

      mocks.workspace = {
        ...(mocks.workspace as WorkspaceSnapshot),
        projects: [
          {
            ...project,
            sessions: project.sessions.map((session) =>
              session.id === firstSession.id
                ? { ...session, archived: true, selected: false }
                : { ...session, selected: session.id === secondSession.id },
            ),
          },
        ],
      };
      await tau.archiveSession(project, firstSession);

      expect(feedbackMessage(firstController)).toBe('');
      expect(tau.activeFeedback.value?.message ?? '').toBe('');
    } finally {
      if (defaultInvoke) vi.mocked(invoke).mockImplementation(defaultInvoke);
      tau.dispose();
    }
  });
});

describe('local session recovery', () => {
  it('leaves an initial local launch rejection as ordinary feedback', async () => {
    const { tau, project } = await setupNamedSession();
    const original = vi.mocked(invoke).getMockImplementation();
    try {
      const unopened = savedSession('initial-launch-failure');
      project.sessions.push(unopened);
      vi.mocked(invoke).mockImplementation(async (command, args) => {
        if (command === 'start_pi') throw new Error('launch failed');
        return original?.(command, args);
      });
      await tau.selectSession(project, unopened);
      const controller = tau.state.controllers.find(
        (entry) => entry.sessionId === unopened.id,
      );
      expect(controller).toBeDefined();
      expect(controller?.runtimeDisconnected).toBe(false);
      expect(tau.canRecoverRuntime.value).toBe(false);
      expect(tau.activeFeedback.value).toBeDefined();
      expect(tau.activeFeedback.value?.action).not.toBe('reconnect');
    } finally {
      if (original) vi.mocked(invoke).mockImplementation(original);
      tau.dispose();
    }
  });

  it('resumes a provisional first-prompt session after verifying its file', async () => {
    const { tau, project, controller } = await setupNamedSession();
    const original = vi.mocked(invoke).getMockImplementation();
    const provisional = savedSession('provisional-first-prompt');
    try {
      // Pi has reported a path, but the workspace has not verified its file.
      project.sessions.splice(0);
      controller.sessionId = provisional.id;
      controller.sessionPath = provisional.path;
      controller.materializationVerified = false;
      controller.messages = [
        { id: 'first-user', kind: 'user', text: 'First prompt' },
        {
          id: 'stream-assistant-1',
          kind: 'assistant',
          text: 'Partial first reply',
        },
      ];
      controller.draft = 'Newer unsent draft';
      tau.state.activeSessionId = controller.sessionId;
      tau.state.activeSessionPath = controller.sessionPath;
      vi.mocked(invoke).mockImplementation(async (command, args) => {
        if (command === 'register_session') return provisional;
        return original?.(command, args);
      });
      emitBridge(controller.runtimeId, controller.generation, 'exited', 1);
      await vi.waitFor(() => expect(controller.runtimeDisconnected).toBe(true));
      expect(tau.state.controllers).toContain(controller);
      await tau.recoverSession();
      expect(invoke).toHaveBeenCalledWith(
        'register_session',
        expect.objectContaining({ sessionId: provisional.id }),
      );
      expect(invoke).toHaveBeenCalledWith(
        'start_pi',
        expect.objectContaining({
          sessionPath: provisional.path,
        }),
      );
      expect(controller.draft).toBe('Newer unsent draft');
      expect(
        controller.messages.some(
          (entry) => entry.text === 'Partial first reply',
        ),
      ).toBe(true);
      expect(sentRequests(controller, 'prompt')).toEqual([]);
    } finally {
      if (original) vi.mocked(invoke).mockImplementation(original);
      tau.dispose();
    }
  });

  it('rebinds an unwritten recovery to a fresh identity without losing the visible transcript', async () => {
    const { tau, project, controller } = await setupNamedSession();
    const original = vi.mocked(invoke).getMockImplementation();
    const fresh = savedSession('fresh-unwritten-recovery');
    const previousId = controller.sessionId;
    const controllerKey = controller.key;
    const runtimeId = controller.runtimeId;
    try {
      project.sessions.splice(0);
      controller.materializationVerified = false;
      controller.messages = [
        {
          id: 'history-user',
          kind: 'user',
          text: 'Earlier question',
          source: { message: 'previous-user', block: 0, offset: 0 },
        },
        {
          id: 'history-assistant',
          kind: 'assistant',
          text: 'Earlier complete answer',
          source: { message: 'previous-assistant', block: 0, offset: 0 },
        },
        { id: 'first-user', kind: 'user', text: 'Interrupted question' },
        { id: 'stream-assistant-1', kind: 'assistant', text: 'Partial reply' },
        {
          id: 'stream-tool-2',
          kind: 'tool',
          text: 'Inspecting',
          toolRunning: true,
        },
      ];
      controller.draft = 'Newer unsent draft';
      vi.mocked(invoke).mockImplementation(async (command, args) => {
        if (command === 'register_session') return null;
        return original?.(command, args);
      });
      emitBridge(runtimeId, controller.generation, 'exited', 1);
      await vi.waitFor(() => expect(tau.canRecoverRuntime.value).toBe(true));
      const previousTranscript = controller.messages.map((entry) => ({
        ...entry,
      }));

      await tau.recoverSession();
      expect(invoke).toHaveBeenCalledWith(
        'start_pi',
        expect.objectContaining({ runtimeId, sessionPath: null }),
      );
      expect(project.sessions).toEqual([]);
      expect(controller.messages).toEqual(previousTranscript);
      emitRpc(controller, {
        id: controller.bootstrapStateRequestId,
        type: 'response',
        command: 'get_state',
        success: true,
        data: {
          sessionId: fresh.id,
          sessionFile: fresh.path,
          isStreaming: false,
        },
      });
      await vi.waitFor(() =>
        expect(controller.startMessagesRequestId).not.toBe(''),
      );
      expect(controller.messages).toEqual(previousTranscript);
      expect(controller).toMatchObject({
        key: controllerKey,
        runtimeId,
        sessionId: fresh.id,
        sessionPath: fresh.path,
      });
      expect(tau.state.activeControllerKey).toBe(controllerKey);
      expect(tau.state.activeSessionId).toBe(fresh.id);
      expect(tau.state.activeSessionPath).toBe(fresh.path);
      expect(tau.state.ephemeralSessions).toEqual([
        expect.objectContaining({
          controllerKey,
          id: fresh.id,
          path: fresh.path,
          phantom: false,
        }),
      ]);
      emitRpc(controller, {
        id: controller.startMessagesRequestId,
        type: 'response',
        command: 'get_messages',
        success: true,
        data: { messages: [] },
      });
      await vi.waitFor(() => expect(controller.recoveringRuntime).toBe(false));
      expect(controller.messages).toEqual(previousTranscript);
      expect(controller.draft).toBe('Newer unsent draft');
      expect(tau.draft.value).toBe('Newer unsent draft');
      expect(controller.ready).toBe(true);
      expect(controller.runtimeDisconnected).toBe(false);
      expect(project.sessions).toEqual([]);
      expect(
        vi
          .mocked(invoke)
          .mock.calls.filter(([command]) => command === 'register_session'),
      ).toEqual([
        [
          'register_session',
          expect.objectContaining({ sessionId: previousId }),
        ],
      ]);
      expect(sentRequests(controller, 'prompt')).toEqual([]);
      expect(tau.activeFeedback.value).toBeUndefined();
    } finally {
      if (original) vi.mocked(invoke).mockImplementation(original);
      tau.dispose();
    }
  });

  it.each(['start_pi', 'get_state', 'get_messages'] as const)(
    'retries unknown reload recovery after %s fails without replay',
    async (failure) => {
      const { tau, session, controller } = await setupNamedSession();
      const original = vi.mocked(invoke).getMockImplementation();
      try {
        controller.commandsLoaded = true;
        controller.commands = [
          {
            name: TAU_RELOAD_COMMAND,
            source: 'extension',
            description: 'private',
          },
        ];
        vi.mocked(invoke).mockImplementation(async (command, args) => {
          if (
            command === 'send_pi' &&
            (args as { request?: { type?: string } })?.request?.type ===
              'prompt'
          )
            throw new Error('reload outcome unknown');
          return original?.(command, args);
        });
        await startReload(controller, '/reload');
        expect(controller.reload?.status).toBe('unknown');
        controller.draft = 'Keep my newer draft';
        vi.mocked(invoke).mockImplementation(async (command, args) => {
          if (failure === 'start_pi' && command === 'start_pi')
            throw new Error('start failed');
          return original?.(command, args);
        });
        await recoverReload(controller);
        if (failure !== 'start_pi') {
          if (failure === 'get_messages') {
            emitRpc(controller, {
              id: controller.bootstrapStateRequestId,
              type: 'response',
              command: 'get_state',
              success: true,
              data: {
                sessionId: session.id,
                sessionFile: session.path,
                isStreaming: false,
              },
            });
            await vi.waitFor(() =>
              expect(controller.startMessagesRequestId).not.toBe(''),
            );
          }
          emitRpc(controller, {
            id:
              failure === 'get_state'
                ? controller.bootstrapStateRequestId
                : controller.startMessagesRequestId,
            type: 'response',
            command: failure,
            success: false,
          });
        }
        await vi.waitFor(() => expect(tau.canRecoverRuntime.value).toBe(true));
        expect(controller.recoveringRuntime).toBe(false);
        expect(controller.draft).toBe('Keep my newer draft');
        expect(sentRequests(controller, 'prompt')).toHaveLength(1);

        if (original) vi.mocked(invoke).mockImplementation(original);
        await tau.recoverSession();
        expect(controller.recoveringRuntime).toBe(true);
        expect(tau.canRecoverRuntime.value).toBe(false);
        emitRpc(controller, {
          id: controller.bootstrapStateRequestId,
          type: 'response',
          command: 'get_state',
          success: true,
          data: {
            sessionId: session.id,
            sessionFile: session.path,
            isStreaming: false,
          },
        });
        await vi.waitFor(() =>
          expect(controller.startMessagesRequestId).not.toBe(''),
        );
        emitRpc(controller, {
          id: controller.startMessagesRequestId,
          type: 'response',
          command: 'get_messages',
          success: true,
          data: { messages: [] },
        });
        await vi.waitFor(() =>
          expect(controller.recoveringRuntime).toBe(false),
        );
        expect(tau.canRecoverRuntime.value).toBe(false);
        expect(controller.ready).toBe(true);
        expect(controller.draft).toBe('Keep my newer draft');
        expect(sentRequests(controller, 'prompt')).toHaveLength(1);
      } finally {
        if (original) vi.mocked(invoke).mockImplementation(original);
        tau.dispose();
      }
    },
  );

  it('retries failed recovery cleanup before launching another runtime', async () => {
    const { tau, session, controller } = await setupNamedSession();
    const original = vi.mocked(invoke).getMockImplementation();
    const processCalls: string[] = [];
    let failedStops = 0;
    let ownedGeneration = 0;
    try {
      controller.draft = 'Keep my draft';
      controller.messages = [
        { id: 'partial', kind: 'assistant', text: 'Keep partial answer' },
      ];
      emitBridge(controller.runtimeId, controller.generation, 'exited', 1);
      await vi.waitFor(() => expect(tau.canRecoverRuntime.value).toBe(true));
      vi.mocked(invoke).mockImplementation(async (command, args) => {
        if (command === 'stop_pi') {
          processCalls.push('stop');
          if (failedStops++ < 2) throw new Error('RAW_CLEANUP_FAILURE');
          ownedGeneration = 0;
        }
        if (command === 'start_pi') {
          expect(ownedGeneration).toBe(0);
          processCalls.push('start');
          const generation = await original?.(command, args);
          ownedGeneration = generation as number;
          return generation;
        }
        return original?.(command, args);
      });
      await tau.recoverSession();
      const failedGeneration = controller.generation;
      emitRpc(controller, {
        id: controller.bootstrapStateRequestId,
        type: 'response',
        command: 'get_state',
        success: false,
      });
      await vi.waitFor(() => expect(controller.recoveryStopFailed).toBe(true));
      const expectRetryableIncident = (): void => {
        expect(controller).toMatchObject({
          generation: failedGeneration,
          runtimeDisconnected: true,
          recoveringRuntime: false,
          recoveryStopFailed: true,
          draft: 'Keep my draft',
        });
        expect(tau.canRecoverRuntime.value).toBe(true);
        expect(
          controller.feedback.filter((entry) => !entry.acknowledged),
        ).toEqual([
          expect.objectContaining({
            action: 'reconnect',
            message: 'The Pi connection failed. Try again.',
          }),
        ]);
        expect(tau.activeFeedback.value?.action).toBe('reconnect');
        expect(tau.state.workspaceFeedback).toEqual([]);
        expect(tau.state.remoteDialogOpen).toBe(false);
        expect(controller.messages.map((entry) => entry.text)).toEqual([
          'Keep partial answer',
        ]);
      };
      expectRetryableIncident();
      expect(processCalls).toEqual(['start', 'stop']);

      await tau.recoverSession();
      expectRetryableIncident();
      expect(processCalls).toEqual(['start', 'stop', 'stop']);
      expect(ownedGeneration).toBe(failedGeneration);

      await tau.recoverSession();
      expect(processCalls).toEqual(['start', 'stop', 'stop', 'stop', 'start']);
      expect(controller.recoveryStopFailed).toBe(false);
      expect(controller.recoveringRuntime).toBe(true);
      expect(controller.generation).toBeGreaterThan(failedGeneration);
      expect(tau.canRecoverRuntime.value).toBe(false);
      emitRpc(controller, {
        id: controller.bootstrapStateRequestId,
        type: 'response',
        command: 'get_state',
        success: true,
        data: {
          sessionId: session.id,
          sessionFile: session.path,
          isStreaming: false,
        },
      });
      await vi.waitFor(() =>
        expect(controller.startMessagesRequestId).not.toBe(''),
      );
      emitRpc(controller, {
        id: controller.startMessagesRequestId,
        type: 'response',
        command: 'get_messages',
        success: true,
        data: { messages: [] },
      });
      await vi.waitFor(() => expect(controller.recoveringRuntime).toBe(false));
      expect(controller.runtimeDisconnected).toBe(false);
      expect(controller.ready).toBe(true);
      expect(controller.recoveryStopFailed).toBe(false);
      expect(tau.activeFeedback.value).toBeUndefined();
      expect(tau.state.workspaceFeedback).toEqual([]);
      expect(controller.draft).toBe('Keep my draft');
      expect(sentRequests(controller, 'prompt')).toEqual([]);
    } finally {
      if (original) vi.mocked(invoke).mockImplementation(original);
      tau.dispose();
    }
  });

  it.each([false, true])(
    'waits for exit and recovers explicitly without replay (bootstrap: %s)',
    async (bootstrapping) => {
      const { tau, project, session, controller } = await setupNamedSession();
      try {
        controller.starting = bootstrapping;
        controller.ready = !bootstrapping;
        controller.messages = [
          { id: 'prompt', kind: 'user', text: 'Interrupted question' },
          {
            id: 'stream-assistant-1',
            kind: 'assistant',
            text: 'Partial reply',
          },
        ];
        controller.draft = 'Newer draft';
        const oldGeneration = controller.generation;
        const oldBootstrapId = controller.bootstrapStateRequestId;
        emitBridge(controller.runtimeId, oldGeneration, 'error');
        await vi.waitFor(() =>
          expect(controller.runtimeDisconnected).toBe(true),
        );
        expect(tau.canRecoverRuntime.value).toBe(false);
        expect(tau.canCompose.value).toBe(false);
        expect(tau.activeFeedback.value).toMatchObject({
          action: 'reconnect',
          message: 'The Pi connection failed. Try again.',
        });
        await tau.recoverSession();
        expect(
          vi
            .mocked(invoke)
            .mock.calls.filter(([name]) => name.startsWith('start_pi')),
        ).toHaveLength(0);

        emitBridge(controller.runtimeId, oldGeneration, 'exited', 1);
        await vi.waitFor(() => expect(tau.canRecoverRuntime.value).toBe(true));
        expect(
          controller.feedback.filter((entry) => !entry.acknowledged),
        ).toHaveLength(1);
        expect(tau.activeFeedback.value?.message).toBe(
          'The Pi process stopped unexpectedly. Try again.',
        );
        await tau.selectSession(project, session);
        expect(
          vi
            .mocked(invoke)
            .mock.calls.filter(([name]) => name.startsWith('start_pi')),
        ).toHaveLength(0);

        await Promise.all([tau.recoverSession(), tau.recoverSession()]);
        expect(controller.recoveringRuntime).toBe(true);
        expect(tau.canRecoverRuntime.value).toBe(false);
        expect(tau.activeFeedback.value?.action).toBe('reconnect');
        expect(
          vi
            .mocked(invoke)
            .mock.calls.filter(([name]) => name.startsWith('start_pi')),
        ).toEqual([
          [
            'start_pi',
            expect.objectContaining({
              runtimeId: controller.runtimeId,
              sessionPath: session.path,
            }),
          ],
        ]);
        emitRpc(controller, {
          id: controller.bootstrapStateRequestId,
          type: 'response',
          command: 'get_state',
          success: true,
          data: {
            sessionId: session.id,
            sessionFile: session.path,
            isStreaming: false,
          },
        });
        await vi.waitFor(() =>
          expect(controller.startMessagesRequestId).not.toBe(''),
        );
        expect(controller.recoveringRuntime).toBe(true);
        expect(tau.activeFeedback.value?.action).toBe('reconnect');
        emitRpc(controller, {
          id: controller.startMessagesRequestId,
          type: 'response',
          command: 'get_messages',
          success: true,
          data: {
            messages: [{ role: 'user', content: 'Interrupted question' }],
          },
        });
        await vi.waitFor(() =>
          expect(controller.recoveringRuntime).toBe(false),
        );
        expect(controller.runtimeDisconnected).toBe(false);
        expect(controller.ready).toBe(true);
        expect(controller.draft).toBe('Newer draft');
        expect(controller.messages.map((entry) => entry.text)).toEqual([
          'Interrupted question',
          'Partial reply',
        ]);
        expect(sentRequests(controller, 'prompt')).toEqual([]);
        expect(tau.activeFeedback.value).toBeUndefined();

        emitBridge(controller.runtimeId, oldGeneration, 'exited', 1);
        emitBridge(controller.runtimeId, oldGeneration, 'error');
        emitRpc(
          { runtimeId: controller.runtimeId, generation: oldGeneration },
          {
            id: oldBootstrapId,
            type: 'response',
            command: 'get_state',
            success: true,
            data: {
              sessionId: 'stale-session',
              sessionFile: '/tmp/stale.jsonl',
              isStreaming: true,
            },
          },
        );
        await Promise.resolve();
        expect(controller.sessionId).toBe(session.id);
        expect(controller.ready).toBe(true);
        expect(controller.runtimeDisconnected).toBe(false);
        expect(tau.activeFeedback.value).toBeUndefined();
      } finally {
        tau.dispose();
      }
    },
  );

  it.each([
    ['get_state', 'rejection'],
    ['get_messages', 'rejection'],
    ['get_state', 'expiry'],
    ['get_messages', 'expiry'],
  ] as const)(
    'keeps local recovery retryable after %s send %s without a bridge modal',
    async (method, failure) => {
      const { tau, session, controller } = await setupNamedSession();
      const original = vi.mocked(invoke).getMockImplementation();
      try {
        controller.draft = 'Keep my unsent draft';
        controller.messages = [
          { id: 'partial', kind: 'assistant', text: 'Keep the partial reply' },
        ];
        emitBridge(controller.runtimeId, controller.generation, 'exited', 1);
        await vi.waitFor(() => expect(tau.canRecoverRuntime.value).toBe(true));
        vi.useFakeTimers();
        vi.mocked(invoke).mockImplementation(async (command, args) => {
          if (
            failure === 'rejection' &&
            command === 'send_pi' &&
            (args as { request?: { type?: string } })?.request?.type === method
          ) {
            throw new Error('RAW_RECOVERY_SEND_FAILURE');
          }
          return original?.(command, args);
        });

        await tau.recoverSession();
        if (method === 'get_messages') {
          emitRpc(controller, {
            id: controller.bootstrapStateRequestId,
            type: 'response',
            command: 'get_state',
            success: true,
            data: {
              sessionId: session.id,
              sessionFile: session.path,
              isStreaming: false,
            },
          });
          await vi.waitFor(() =>
            expect(sentRequests(controller, 'get_messages')).toHaveLength(1),
          );
        }
        if (failure === 'expiry') {
          expect(controller.recoveringRuntime).toBe(true);
          await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
        }
        // Let both the rejected event handler and its outer lifecycle catch settle.
        await vi.waitFor(() => expect(controller.generation).toBe(0));
        await vi.advanceTimersByTimeAsync(0);
        expect(controller).toMatchObject({
          runtimeDisconnected: true,
          recoveringRuntime: false,
          ready: false,
          starting: false,
          syncing: false,
          draft: 'Keep my unsent draft',
        });
        expect(controller.messages.map((entry) => entry.text)).toContain(
          'Keep the partial reply',
        );
        expect(tau.canRecoverRuntime.value).toBe(true);
        expect(
          controller.feedback.filter((entry) => !entry.acknowledged),
        ).toEqual([
          expect.objectContaining({
            action: 'reconnect',
            message: 'The Pi connection failed. Try again.',
          }),
        ]);
        expect(tau.state.workspaceFeedback).toEqual([]);
        expect(tau.state.remoteDialogOpen).toBe(false);
        expect(invoke).toHaveBeenCalledWith(
          'stop_pi',
          expect.objectContaining({ runtimeId: controller.runtimeId }),
        );
        expect(sentRequests(controller, 'prompt')).toEqual([]);

        if (original) vi.mocked(invoke).mockImplementation(original);
        await tau.recoverSession();
        expect(controller.recoveringRuntime).toBe(true);
        expect(controller.generation).toBeGreaterThan(0);
        expect(tau.canRecoverRuntime.value).toBe(false);
        expect(
          vi
            .mocked(invoke)
            .mock.calls.filter(([command]) => command === 'start_pi'),
        ).toHaveLength(2);
      } finally {
        if (original) vi.mocked(invoke).mockImplementation(original);
        tau.dispose();
        vi.useRealTimers();
      }
    },
  );

  it('keeps a rejected provisional-session probe recoverable without launching Pi', async () => {
    const { tau, project, controller } = await setupNamedSession();
    const original = vi.mocked(invoke).getMockImplementation();
    try {
      project.sessions.splice(0);
      controller.materializationVerified = false;
      controller.draft = 'Keep the provisional draft';
      controller.messages = [
        { id: 'first-user', kind: 'user', text: 'First prompt' },
      ];
      const identity = {
        sessionId: controller.sessionId,
        sessionPath: controller.sessionPath,
      };
      emitBridge(controller.runtimeId, controller.generation, 'exited', 1);
      await vi.waitFor(() => expect(tau.canRecoverRuntime.value).toBe(true));
      vi.mocked(invoke).mockImplementation(async (command, args) => {
        if (command === 'register_session') {
          throw new Error('RAW_REGISTRATION_PROBE_FAILURE');
        }
        return original?.(command, args);
      });

      await tau.recoverSession();
      expect(invoke).toHaveBeenCalledWith(
        'register_session',
        expect.objectContaining({ sessionId: identity.sessionId }),
      );
      expect(
        vi
          .mocked(invoke)
          .mock.calls.filter(([command]) => command === 'start_pi'),
      ).toEqual([]);
      expect(controller).toMatchObject({
        ...identity,
        generation: 0,
        runtimeDisconnected: true,
        recoveringRuntime: false,
        draft: 'Keep the provisional draft',
      });
      expect(tau.state.controllers).toContain(controller);
      expect(project.sessions).toEqual([]);
      expect(tau.canRecoverRuntime.value).toBe(true);
      expect(
        controller.feedback.filter((entry) => !entry.acknowledged),
      ).toEqual([
        expect.objectContaining({
          action: 'reconnect',
          message: 'The Pi connection failed. Try again.',
        }),
      ]);
      expect(tau.state.workspaceFeedback).toEqual([]);
      expect(sentRequests(controller, 'prompt')).toEqual([]);

      if (original) vi.mocked(invoke).mockImplementation(original);
      await tau.recoverSession();
      expect(controller.recoveringRuntime).toBe(true);
      expect(invoke).toHaveBeenCalledWith(
        'start_pi',
        expect.objectContaining({ sessionPath: null }),
      );
    } finally {
      if (original) vi.mocked(invoke).mockImplementation(original);
      tau.dispose();
    }
  });

  it('keeps a rejected recovery launch retryable in place', async () => {
    const { tau, controller } = await setupNamedSession();
    const original = vi.mocked(invoke).getMockImplementation();
    try {
      emitBridge(controller.runtimeId, controller.generation, 'exited', 1);
      await vi.waitFor(() => expect(tau.canRecoverRuntime.value).toBe(true));
      vi.mocked(invoke).mockImplementation(async (command, args) => {
        if (command === 'start_pi') throw new Error('launch failed');
        return original?.(command, args);
      });
      await tau.recoverSession();
      expect(controller).toMatchObject({
        generation: 0,
        starting: false,
        recoveringRuntime: false,
        runtimeDisconnected: true,
      });
      expect(tau.canRecoverRuntime.value).toBe(true);
      expect(
        controller.feedback.filter((entry) => !entry.acknowledged),
      ).toEqual([
        expect.objectContaining({
          action: 'reconnect',
          message: 'The Pi connection failed. Try again.',
        }),
      ]);
      if (original) vi.mocked(invoke).mockImplementation(original);
      await tau.recoverSession();
      expect(controller.recoveringRuntime).toBe(true);
      expect(controller.generation).toBeGreaterThan(0);
      emitBridge(controller.runtimeId, controller.generation, 'exited', 1);
      await vi.waitFor(() => expect(tau.canRecoverRuntime.value).toBe(true));
      expect(controller.recoveringRuntime).toBe(false);
      expect(
        controller.feedback.filter((entry) => !entry.acknowledged),
      ).toHaveLength(1);
      expect(tau.activeFeedback.value?.message).toBe(
        'The Pi process stopped unexpectedly. Try again.',
      );
    } finally {
      if (original) vi.mocked(invoke).mockImplementation(original);
      tau.dispose();
    }
  });

  it('keeps a background failure with its owner across navigation', async () => {
    const {
      tau,
      project,
      firstSession,
      secondSession,
      firstController,
      secondController,
    } = await setupExtensionControllers();
    try {
      firstController.draft = 'Failed session draft';
      secondController.draft = 'Sibling draft';
      const siblingGeneration = secondController.generation;
      emitBridge(
        firstController.runtimeId,
        firstController.generation,
        'exited',
        1,
      );
      await vi.waitFor(() =>
        expect(firstController.runtimeDisconnected).toBe(true),
      );
      expect(tau.activeFeedback.value).toBeUndefined();
      expect(secondController.generation).toBe(siblingGeneration);
      await tau.selectSession(project, firstSession);
      expect(tau.activeFeedback.value?.action).toBe('reconnect');
      expect(tau.draft.value).toBe('Failed session draft');
      await tau.selectSession(project, secondSession);
      expect(tau.draft.value).toBe('Sibling draft');
      expect(tau.activeFeedback.value).toBeUndefined();
      expect(
        vi
          .mocked(invoke)
          .mock.calls.filter(([name]) => name.startsWith('start_pi')),
      ).toHaveLength(0);
    } finally {
      tau.dispose();
    }
  });
});

describe('remote session recovery', () => {
  it('reconnects an established session explicitly with the same identity', async () => {
    const { tau, project, session, controller } = await setupNamedSession();
    project.connectionString = 'user@example';
    project.workingDirectory = '/home/user/project';
    controller.messages = [
      { id: 'stream-assistant-1', kind: 'assistant', text: 'Partial reply' },
    ];
    controller.draft = 'Keep this draft';
    const oldGeneration = controller.generation;

    emitBridge(controller.runtimeId, oldGeneration, 'exited', 255);
    await vi.waitFor(() => expect(controller.runtimeDisconnected).toBe(true));

    expect(tau.canRecoverRuntime.value).toBe(true);
    expect(tau.canCompose.value).toBe(false);
    await tau.selectSession(project, session);
    expect(
      vi
        .mocked(invoke)
        .mock.calls.filter(([command]) => command.startsWith('start_pi')),
    ).toHaveLength(0);

    await tau.recoverSession();

    expect(tau.canRecoverRuntime.value).toBe(false);
    expect(controller.recoveringRuntime).toBe(true);
    expect(invoke).toHaveBeenCalledWith(
      'start_pi_remote',
      expect.objectContaining({
        runtimeId: controller.runtimeId,
        connectionString: 'user@example',
        workingDirectory: '/home/user/project',
        sessionPath: session.path,
      }),
    );
    expect(
      vi
        .mocked(invoke)
        .mock.calls.filter(([command]) => command === 'start_pi_remote'),
    ).toHaveLength(1);
    expect(controller.draft).toBe('Keep this draft');
    expect(
      controller.messages.some((entry) => entry.text === 'Partial reply'),
    ).toBe(true);

    emitRpc(controller, {
      id: controller.bootstrapStateRequestId,
      type: 'response',
      command: 'get_state',
      success: true,
      data: {
        model: { provider: 'provider', id: 'alpha', name: 'Alpha' },
        thinkingLevel: 'off',
        sessionId: session.id,
        sessionFile: session.path,
        sessionName: session.title,
        isStreaming: false,
      },
    });
    await vi.waitFor(() =>
      expect(controller.startMessagesRequestId).not.toBe(''),
    );
    emitRpc(controller, {
      id: controller.startMessagesRequestId,
      type: 'response',
      command: 'get_messages',
      success: true,
      data: { messages: [] },
    });
    await vi.waitFor(() => expect(controller.recoveringRuntime).toBe(false));

    expect(controller.runtimeDisconnected).toBe(false);
    expect(controller.ready).toBe(true);
    expect(controller.draft).toBe('Keep this draft');
    expect(
      controller.messages.some((entry) => entry.text === 'Partial reply'),
    ).toBe(true);
    expect(
      controller.messages.some(
        (entry) => entry.text === 'The remote connection was interrupted.',
      ),
    ).toBe(true);

    tau.dispose();
  });
});

describe('remote connection timeout', () => {
  it('unlocks retry UI and stops a runtime that never becomes ready', async () => {
    vi.useFakeTimers();
    const defaultInvoke = vi.mocked(invoke).getMockImplementation();
    let finishStop: (() => void) | undefined;
    try {
      const session = savedSession('remote-timeout');
      const project: ProjectSummary = {
        path: 'ssh:timeout',
        name: 'remote',
        workingDirectory: '/home/user/project',
        connectionString: 'user@example',
        collapsed: false,
        selected: true,
        sessions: [session],
      };
      const workspace: WorkspaceSnapshot = {
        activeProjectPath: project.path,
        piPath: null,
        projects: [project],
      };
      mocks.workspace = workspace;
      const tau = useTau();
      tau.dispose();
      tau.state.workspace = workspace;
      tau.state.activeProjectPath = '';
      tau.state.activeSessionId = '';
      tau.state.activeSessionPath = '';
      tau.state.activeControllerKey = '';
      tau.state.controllers.splice(0);
      tau.state.ephemeralSessions.splice(0);
      vi.mocked(invoke).mockClear();
      vi.mocked(invoke).mockImplementation(async (command, args) => {
        if (command === 'stop_pi') {
          await new Promise<void>((resolve) => {
            finishStop = resolve;
          });
          return;
        }
        return defaultInvoke?.(command, args);
      });

      await tau.selectSession(project, session);
      const controller = tau.state.controllers[0];
      if (!controller) throw new Error('Expected a remote controller');
      expect(controller.connectingRemote).toBe(true);

      await vi.advanceTimersByTimeAsync(10_000);
      await Promise.resolve();

      expect(tau.state.remoteConnecting).toBe(false);
      expect(tau.state.remoteDialogOpen).toBe(true);
      expect(tau.state.remoteConnectionError).toBe(
        'The remote connection timed out. Check the connection and try again.',
      );
      expect(stoppedRuntimes()).toContain(controller.runtimeId);

      emitRpc(controller, {
        id: controller.bootstrapStateRequestId,
        type: 'response',
        command: 'get_state',
        success: true,
        data: {
          model: { provider: 'provider', id: 'alpha', name: 'Alpha' },
          thinkingLevel: 'off',
          sessionId: session.id,
          sessionFile: session.path,
          sessionName: session.title,
          isStreaming: false,
        },
      });
      await Promise.resolve();
      expect(tau.state.remoteDialogOpen).toBe(true);
      expect(tau.state.remoteRetry?.controllerKey).toBe(controller.key);

      finishStop?.();
      await Promise.resolve();
      tau.dispose();
    } finally {
      if (defaultInvoke) vi.mocked(invoke).mockImplementation(defaultInvoke);
      vi.useRealTimers();
    }
  });
});

describe('runtime retention', () => {
  it('keeps an idle runtime warm when the user switches away', async () => {
    const { project, sessions, tau } = await setupIdleRuntimes(2);

    await tau.selectSession(project, sessions[1]!);

    expect(stoppedRuntimes()).toEqual([]);
    tau.dispose();
  });

  it('releases the least recently active runtimes past the limit', async () => {
    const { project, sessions, tau } = await setupIdleRuntimes(8);
    const controllerFor = (id: string): SessionController | undefined =>
      tau.state.controllers.find((candidate) => candidate.sessionId === id);

    // Selecting one of the eight leaves seven idle runtimes for six places.
    await tau.selectSession(project, sessions[6]!);

    expect(stoppedRuntimes()).toEqual([controllerFor('idle-0')?.runtimeId]);
    expect(controllerFor('idle-1')?.ready).toBe(true);

    // Reading the oldest survivor makes it the most recent, so the next
    // sweep reaches past it to the one the user has not touched since.
    await tau.selectSession(project, sessions[1]!);
    await tau.newSession(project);

    expect(stoppedRuntimes()).toEqual([
      controllerFor('idle-0')?.runtimeId,
      controllerFor('idle-2')?.runtimeId,
    ]);
    expect(controllerFor('idle-1')?.ready).toBe(true);
    tau.dispose();
  });

  it('keeps a runtime that is still working, whatever its age', async () => {
    const { project, sessions, tau } = await setupIdleRuntimes(8);
    const oldest = tau.state.controllers.find(
      (candidate) => candidate.sessionId === 'idle-0',
    );
    if (!oldest) throw new Error('Expected the oldest controller');
    oldest.streaming = true;
    oldest.working = true;

    await tau.selectSession(project, sessions[6]!);

    expect(stoppedRuntimes()).toEqual([]);
    expect(oldest.ready).toBe(true);
    tau.dispose();
  });
});

function stoppedRuntimes(): string[] {
  return vi
    .mocked(invoke)
    .mock.calls.filter(([command]) => command === 'stop_pi')
    .map(([, args]) => (args as { runtimeId: string }).runtimeId);
}

/** Open `count` sessions in order, leaving each one ready and idle. */
async function setupIdleRuntimes(count: number): Promise<{
  project: ProjectSummary;
  sessions: SessionSummary[];
  tau: Tau;
}> {
  const sessions = Array.from({ length: count }, (_, index) =>
    savedSession(`idle-${index}`),
  );
  const project: ProjectSummary = {
    path: '/tmp/tau-retention-test',
    name: 'tau-retention-test',
    workingDirectory: '/tmp/tau-retention-test',
    collapsed: false,
    selected: true,
    sessions,
  };
  const workspace: WorkspaceSnapshot = {
    activeProjectPath: project.path,
    piPath: '/usr/local/bin/pi',
    projects: [project],
  };
  mocks.workspace = workspace;
  mocks.generation = 0;

  const tau = useTau();
  tau.dispose();
  tau.state.activeProjectPath = '';
  tau.state.activeSessionId = '';
  tau.state.activeSessionPath = '';
  tau.state.activeControllerKey = '';
  tau.state.controllers.splice(0);
  tau.state.ephemeralSessions.splice(0);
  await tau.initialize();
  tau.state.workspace = workspace;

  // Selection order is the activity order the retention sweep reads. The
  // runtimes only report ready afterwards, so no sweep runs during setup.
  for (const session of sessions) await tau.selectSession(project, session);
  for (const controller of tau.state.controllers) {
    controller.starting = false;
    controller.ready = true;
    controller.streaming = false;
    controller.working = false;
  }
  vi.mocked(invoke).mockClear();

  return { project, sessions, tau };
}

/**
 * A session Tau registered from a workflow handoff, cancelled before it ever
 * answered, so Pi never wrote its file and only Tau's sidebar holds it.
 */
async function setupNamedSession(): Promise<{
  tau: Tau;
  project: ProjectSummary;
  session: SessionSummary;
  controller: SessionController;
}> {
  const session = savedSession('naming-target');
  const project: ProjectSummary = {
    path: '/tmp/tau-naming-test',
    name: 'tau-naming-test',
    workingDirectory: '/tmp/tau-naming-test',
    collapsed: false,
    selected: true,
    sessions: [session],
  };
  const workspace: WorkspaceSnapshot = {
    activeProjectPath: project.path,
    piPath: '/usr/local/bin/pi',
    projects: [project],
  };
  mocks.workspace = workspace;
  mocks.generation = 0;

  const tau = useTau();
  tau.dispose();
  tau.state.activeProjectPath = '';
  tau.state.activeSessionId = '';
  tau.state.activeSessionPath = '';
  tau.state.activeControllerKey = '';
  tau.state.controllers.splice(0);
  tau.state.ephemeralSessions.splice(0);
  await tau.initialize();
  tau.state.workspace = workspace;

  await tau.selectSession(project, session);
  const controller = tau.state.controllers.find(
    (candidate) => candidate.sessionId === session.id,
  );
  if (!controller) throw new Error('Expected the named session controller');
  controller.starting = false;
  controller.ready = true;
  vi.mocked(invoke).mockClear();
  return { tau, project, session, controller };
}

function emitRpc(
  controller: { runtimeId: string; generation: number },
  value: unknown,
): void {
  mocks.listener?.({
    payload: {
      runtimeId: controller.runtimeId,
      generation: controller.generation,
      kind: 'rpc',
      line: JSON.stringify(value),
    },
  });
}

function emitBridge(
  runtimeId: string,
  generation: number,
  kind: PiBridgeEvent['kind'],
  code?: number,
): void {
  mocks.listener?.({
    payload: { runtimeId, generation, kind, code },
  });
}

function emitTextDelta(
  controller: { runtimeId: string; generation: number },
  delta: string,
): void {
  mocks.listener?.({
    payload: {
      runtimeId: controller.runtimeId,
      generation: controller.generation,
      kind: 'rpc',
      line: JSON.stringify({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', delta },
      }),
    },
  });
}

async function answerSessionNameRefresh(
  controller: SessionController,
  name: string,
): Promise<void> {
  await vi.waitFor(() => {
    expect(controller.sessionNameStateRequestId).not.toBe('');
  });
  emitRpc(controller, {
    id: controller.sessionNameStateRequestId,
    type: 'response',
    command: 'get_state',
    success: true,
    data: {
      model: { provider: 'provider', id: 'alpha', name: 'Alpha' },
      thinkingLevel: 'high',
      sessionId: controller.sessionId,
      sessionFile: controller.sessionPath,
      sessionName: name,
      isStreaming: controller.streaming,
    },
  });
}

function sentRequests(
  controller: { runtimeId: string },
  type: string,
): Array<Record<string, unknown>> {
  return vi
    .mocked(invoke)
    .mock.calls.filter(
      ([command, args]) =>
        command === 'send_pi' &&
        (args as { runtimeId?: string })?.runtimeId === controller.runtimeId,
    )
    .map(([, args]) => (args as { request: Record<string, unknown> }).request)
    .filter((request) => request.type === type);
}

async function setupExtensionControllers(): Promise<{
  tau: Tau;
  project: ProjectSummary;
  firstSession: SessionSummary;
  secondSession: SessionSummary;
  firstController: SessionController;
  secondController: SessionController;
}> {
  const firstSession = savedSession('first');
  const secondSession = savedSession('second');
  const project: ProjectSummary = {
    path: '/tmp/extension-ui-test',
    name: 'extension-ui-test',
    workingDirectory: '/tmp/extension-ui-test',
    collapsed: false,
    selected: true,
    sessions: [firstSession, secondSession],
  };
  const workspace: WorkspaceSnapshot = {
    activeProjectPath: project.path,
    piPath: '/usr/local/bin/pi',
    projects: [project],
  };
  mocks.workspace = workspace;
  mocks.generation = 0;

  const tau = useTau();
  tau.dispose();
  tau.state.activeProjectPath = '';
  tau.state.activeSessionId = '';
  tau.state.activeSessionPath = '';
  tau.state.activeControllerKey = '';
  tau.state.controllers.splice(0);
  tau.state.ephemeralSessions.splice(0);
  await tau.initialize();
  tau.state.workspace = workspace;

  await tau.selectSession(project, firstSession);
  const firstController = tau.state.controllers.find(
    (controller) => controller.sessionId === firstSession.id,
  );
  if (!firstController) throw new Error('Expected the first controller');
  firstController.starting = false;
  firstController.ready = true;
  firstController.streaming = true;
  firstController.working = true;

  await tau.selectSession(project, secondSession);
  const secondController = tau.state.controllers.find(
    (controller) => controller.sessionId === secondSession.id,
  );
  if (!secondController) throw new Error('Expected the second controller');
  secondController.starting = false;
  secondController.ready = true;
  vi.mocked(invoke).mockClear();

  return {
    tau,
    project,
    firstSession,
    secondSession,
    firstController,
    secondController,
  };
}

/** Runs the settle Pi performs after a turn: state first, then its messages. */
async function settleWith(
  controller: { runtimeId: string; generation: number },
  session: { id: string; path: string; title: string },
  messages: unknown[],
): Promise<void> {
  const before = sentRequests(controller, 'get_state').length;
  const messagesBefore = sentRequests(controller, 'get_messages').length;
  emitRpc(controller, { type: 'agent_settled' });
  await vi.waitFor(() => {
    expect(sentRequests(controller, 'get_state')).toHaveLength(before + 1);
  });
  emitRpc(controller, {
    id: sentRequests(controller, 'get_state')[before]?.id,
    type: 'response',
    command: 'get_state',
    success: true,
    data: {
      model: { provider: 'provider', id: 'alpha', name: 'Alpha' },
      thinkingLevel: 'high',
      sessionId: session.id,
      sessionFile: session.path,
      sessionName: session.title,
      isStreaming: false,
    },
  });

  await vi.waitFor(() => {
    expect(sentRequests(controller, 'get_messages')).toHaveLength(
      messagesBefore + 1,
    );
  });
  emitRpc(controller, {
    id: sentRequests(controller, 'get_messages')[messagesBefore]?.id,
    type: 'response',
    command: 'get_messages',
    success: true,
    data: { messages },
  });
  await vi.waitFor(() => {
    expect(controllerOf(controller).syncing).toBe(false);
  });
}

function controllerOf(controller: unknown): { syncing: boolean } {
  return controller as { syncing: boolean };
}

function savedSession(
  id: string,
  lastUserMessageAt = 0,
  sortAt = lastUserMessageAt,
): SessionSummary {
  return {
    id,
    path: `/tmp/${id}.jsonl`,
    title: id,
    lastActive: 'now',
    lastUserMessageAt,
    sortAt,
    archived: false,
    selected: false,
  };
}
