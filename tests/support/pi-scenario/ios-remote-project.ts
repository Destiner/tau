import {
  backupSessionState,
  fixtureThinkingLevels,
  mainSessionState,
  successfulBootstrapSteps,
} from './fixtures';
import { processFailure } from './saved-session-process-failures';

import {
  definePiScenario,
  type PiMessage,
  type PiScenarioStep,
  type PiState,
} from './index';

const iosRemoteHome = '/home/dev';
const iosRemoteRoot = `${iosRemoteHome}/Project Space`;
const iosSshSavedSetup = {
  connectionString: 'dev@build.example -p 2222',
  hostFingerprint: `SHA256:${'A'.repeat(43)}`,
  workingDirectory: iosRemoteRoot,
};
const iosSshOtherDestination = 'dev@build.example -p 2223';
const iosSshOtherFingerprint = `SHA256:${'B'.repeat(42)}A`;
const iosRemoteChild = `${iosRemoteRoot}/src`;
const iosRemoteProjectName = 'Project Space';
const newRemoteSession = {
  ...mainSessionState,
  sessionId: 'session-ios-remote',
  sessionFile: `${iosRemoteRoot}/session-ios-remote.jsonl`,
  sessionName: 'Remote working directory',
};
const firstPrompt =
  'Use a tool to check the working directory.\nReturn the path.';
const firstReply = `The working directory is ${iosRemoteRoot}.`;
const mainReply = 'Main remote session history.';
const savedReply = 'This reply was already saved on the remote host.';
const interruptedPrompt = 'Check the remote build status';
const interruptedReply = 'The build is still';
const mainHistory: readonly PiMessage[] = [
  ...Array.from({ length: 30 }, (_, index): PiMessage[] => [
    { role: 'user', content: `Review saved remote task ${index + 1}.` },
    {
      role: 'assistant',
      content: [{ type: 'text', text: `Completed remote task ${index + 1}.` }],
    },
  ]).flat(),
  { role: 'assistant', content: [{ type: 'text', text: mainReply }] },
];
const completedTurn = [
  { role: 'user', content: firstPrompt },
  { role: 'assistant', content: [{ type: 'text', text: firstReply }] },
] as const satisfies readonly PiMessage[];
const savedHistory = [
  { role: 'user', content: 'What was saved here?' },
  { role: 'assistant', content: [{ type: 'text', text: savedReply }] },
] as const satisfies readonly PiMessage[];

function beginTurn(
  runtime: string,
  session: Omit<PiState, 'isStreaming'>,
  prompt: string,
): readonly PiScenarioStep[] {
  return [
    {
      kind: 'request',
      runtime,
      capture: `${runtime}-prompt`,
      match: { type: 'prompt', message: prompt },
    },
    { kind: 'response', request: `${runtime}-prompt`, command: 'prompt' },
    { kind: 'event', runtime, event: { type: 'agent_start' } },
    {
      kind: 'request',
      runtime,
      capture: `${runtime}-running`,
      match: { type: 'get_state' },
    },
    {
      kind: 'response',
      request: `${runtime}-running`,
      command: 'get_state',
      data: { ...session, isStreaming: true },
    },
    {
      kind: 'event',
      runtime,
      event: {
        type: 'message_start',
        message: { role: 'user', content: prompt },
      },
    },
  ];
}

const iosRemoteProject = definePiScenario({
  metadata: {
    name: 'ios-remote-project',
    purpose:
      'Exercise the iOS remote project picker, first tool turn, saved history, and explicit recovery with mocked native IPC.',
    qualityRule:
      'docs/quality.md §2 Input integrity, §3 Failure, §5 State correctness.',
    schemaVersion: 1,
  },
  runtimes: [
    { key: 'main', generation: 1 },
    { key: 'new', generation: 2 },
    { key: 'backup', generation: 3 },
    { key: 'reconnected-backup', generation: 4 },
  ],
  steps: [
    ...successfulBootstrapSteps('main', 'main', mainSessionState, [], {
      messages: mainHistory,
    }),
    ...successfulBootstrapSteps('new', 'new', newRemoteSession, [], {
      pendingPrompt: true,
    }),
    ...beginTurn('new', newRemoteSession, firstPrompt),
    {
      kind: 'event',
      runtime: 'new',
      event: {
        type: 'tool_execution_start',
        toolCallId: 'pwd',
        toolName: 'bash',
        args: { command: 'pwd' },
      },
    },
    { kind: 'gate', name: 'ios-remote-tool-running', required: true },
    {
      kind: 'event',
      runtime: 'new',
      event: {
        type: 'tool_execution_end',
        toolCallId: 'pwd',
        toolName: 'bash',
        result: { content: [{ type: 'text', text: iosRemoteRoot }] },
        isError: false,
      },
    },
    {
      kind: 'event',
      runtime: 'new',
      event: {
        type: 'message_start',
        message: { role: 'assistant', content: [] },
      },
    },
    {
      kind: 'event',
      runtime: 'new',
      event: {
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', delta: firstReply },
      },
    },
    {
      kind: 'event',
      runtime: 'new',
      event: { type: 'message_end', message: completedTurn[1] },
    },
    {
      kind: 'request',
      runtime: 'new',
      capture: 'new-save-barrier',
      match: { type: 'get_state' },
    },
    {
      kind: 'response',
      request: 'new-save-barrier',
      command: 'get_state',
      data: { ...newRemoteSession, isStreaming: true },
    },
    { kind: 'event', runtime: 'new', event: { type: 'agent_settled' } },
    {
      kind: 'request',
      runtime: 'new',
      capture: 'new-settled',
      match: { type: 'get_state' },
    },
    {
      kind: 'response',
      request: 'new-settled',
      command: 'get_state',
      data: { ...newRemoteSession, isStreaming: false },
    },
    {
      kind: 'request',
      runtime: 'new',
      capture: 'new-settled-messages',
      match: { type: 'get_messages' },
    },
    {
      kind: 'request',
      runtime: 'new',
      capture: 'new-settled-efforts',
      match: { type: 'get_available_thinking_levels' },
    },
    {
      kind: 'response',
      request: 'new-settled-efforts',
      command: 'get_available_thinking_levels',
      data: { levels: fixtureThinkingLevels },
    },
    {
      kind: 'response',
      request: 'new-settled-messages',
      command: 'get_messages',
      data: { messages: completedTurn },
    },
    ...Array.from({ length: 5 }, (_, index): PiScenarioStep[] => [
      {
        kind: 'request',
        runtime: 'new',
        capture: `new-identity-check-${index}`,
        match: { type: 'get_state' },
      },
      {
        kind: 'response',
        request: `new-identity-check-${index}`,
        command: 'get_state',
        data: { ...newRemoteSession, isStreaming: false },
      },
    ]).flat(),
    ...successfulBootstrapSteps('backup', 'backup', backupSessionState, [], {
      messages: savedHistory,
    }),
    ...beginTurn('backup', backupSessionState, interruptedPrompt),
    {
      kind: 'event',
      runtime: 'backup',
      event: {
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', delta: interruptedReply },
      },
    },
    ...processFailure('backup', 'ios-remote'),
    ...successfulBootstrapSteps(
      'reconnected-backup',
      'reconnected-backup',
      backupSessionState,
      [],
      { messages: savedHistory },
    ),
  ],
});

export {
  firstPrompt,
  firstReply,
  interruptedPrompt,
  interruptedReply,
  iosRemoteChild,
  iosRemoteHome,
  iosRemoteProjectName,
  iosRemoteRoot,
  iosSshOtherDestination,
  iosSshOtherFingerprint,
  iosSshSavedSetup,
  mainReply,
  newRemoteSession,
  savedReply,
};
export default iosRemoteProject;
