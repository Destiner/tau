import {
  fixtureThinkingLevels,
  mainSessionState,
  successfulBootstrapSteps,
} from './fixtures';

import {
  definePiScenario,
  type PiMessage,
  type PiRpcEvent,
  type PiScenarioStep,
} from './index';

const runtime = 'main';
const earlierPrompt = 'Start the synthetic earlier turn';
const nextPrompt = 'Continue with the synthetic next turn';
const earlierReply = 'Authoritative earlier reply.';
const prefix = 'Live prefix';
const suffix = ' and suffix.';
const user = (content: string): Extract<PiMessage, { role: 'user' }> => ({
  role: 'user',
  content,
});
const assistant = (
  text: string,
): Extract<PiMessage, { role: 'assistant' }> => ({
  role: 'assistant',
  content: [{ type: 'text', text }],
});
const earlierHistory = [user(earlierPrompt), assistant(earlierReply)];

function event(event: PiRpcEvent): PiScenarioStep {
  return { kind: 'event', runtime, event };
}

function delta(text: string): PiScenarioStep {
  return event({
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', delta: text },
  });
}

function stateSteps(capture: string, streaming: boolean): PiScenarioStep[] {
  return [
    { kind: 'request', runtime, capture, match: { type: 'get_state' } },
    {
      kind: 'response',
      request: capture,
      command: 'get_state',
      data: { ...mainSessionState, isStreaming: streaming },
    },
  ];
}

function historyRequests(capture: string): PiScenarioStep[] {
  return [
    { kind: 'request', runtime, capture, match: { type: 'get_messages' } },
    {
      kind: 'request',
      runtime,
      capture: `${capture}-efforts`,
      match: { type: 'get_available_thinking_levels' },
    },
    {
      kind: 'response',
      request: `${capture}-efforts`,
      command: 'get_available_thinking_levels',
      data: { levels: fixtureThinkingLevels },
    },
  ];
}

const savedSessionDelayedHydration = definePiScenario({
  metadata: {
    name: 'saved-session-delayed-hydration',
    purpose:
      'Preserve a newer live reply when earlier settled history arrives.',
    qualityRule: 'State correctness: delayed hydration never loses live work.',
    schemaVersion: 1,
  },
  runtimes: [{ key: runtime, generation: 2 }],
  steps: [
    ...successfulBootstrapSteps(runtime, 'bootstrap', mainSessionState),
    {
      kind: 'request',
      runtime,
      capture: 'earlier-prompt',
      match: { type: 'prompt', message: earlierPrompt },
    },
    { kind: 'response', request: 'earlier-prompt', command: 'prompt' },
    event({ type: 'agent_start' }),
    ...stateSteps('earlier-run', true),
    event({ type: 'message_start', message: user(earlierPrompt) }),
    event({ type: 'message_start', message: assistant('') }),
    delta('Provisional earlier reply.'),
    { kind: 'gate', name: 'earlier-streaming', required: true },
    {
      kind: 'request',
      runtime,
      capture: 'steering-mode',
      match: { type: 'set_steering_mode', mode: 'all' },
    },
    {
      kind: 'response',
      request: 'steering-mode',
      command: 'set_steering_mode',
    },
    {
      kind: 'request',
      runtime,
      capture: 'follow-up-mode',
      match: { type: 'set_follow_up_mode', mode: 'one-at-a-time' },
    },
    {
      kind: 'response',
      request: 'follow-up-mode',
      command: 'set_follow_up_mode',
    },
    // Queue admission avoids submitting through the settlement syncing barrier.
    {
      kind: 'request',
      runtime,
      capture: 'next-prompt',
      match: {
        type: 'prompt',
        message: nextPrompt,
        streamingBehavior: 'followUp',
      },
    },
    { kind: 'response', request: 'next-prompt', command: 'prompt' },
    event({ type: 'queue_update', steering: [], followUp: [nextPrompt] }),
    event({
      type: 'message_end',
      message: assistant('Provisional earlier reply.'),
    }),
    event({ type: 'agent_settled' }),
    ...stateSteps('earlier-settled', false),
    ...historyRequests('earlier-history'),
    event({ type: 'agent_start' }),
    ...stateSteps('next-run', true),
    event({ type: 'queue_update', steering: [], followUp: [] }),
    event({ type: 'message_start', message: user(nextPrompt) }),
    event({ type: 'message_start', message: assistant('') }),
    delta(prefix),
    { kind: 'gate', name: 'before-earlier-history', required: true },
    {
      kind: 'response',
      request: 'earlier-history',
      command: 'get_messages',
      data: { messages: earlierHistory },
    },
    { kind: 'gate', name: 'earlier-history-applied', required: true },
    delta(suffix),
    { kind: 'gate', name: 'suffix-visible', required: true },
    event({ type: 'message_end', message: assistant(prefix + suffix) }),
    event({ type: 'agent_settled' }),
    ...stateSteps('next-settled', false),
    ...historyRequests('final-history'),
    {
      kind: 'response',
      request: 'final-history',
      command: 'get_messages',
      data: {
        messages: [
          ...earlierHistory,
          user(nextPrompt),
          assistant(prefix + suffix),
        ],
      },
    },
  ],
});

export { earlierPrompt, earlierReply, nextPrompt, prefix, suffix };
export default savedSessionDelayedHydration;
