import { mainSessionState, successfulBootstrapSteps } from './fixtures';

import { definePiScenario, type PiMessage, type PiScenarioStep } from './index';

const runtime = 'main';

/**
 * A saved session that already holds a transcript when it is opened. Every
 * other scenario bootstraps into an empty session, which mounts the composer
 * rather than the transcript, so nothing else covers the first render of a
 * transcript that arrives whole.
 */
function historyMessages(turns: number): readonly PiMessage[] {
  const messages: PiMessage[] = [];
  for (let turn = 0; turn < turns; turn += 1) {
    messages.push({ role: 'user', content: `History prompt ${turn}` });
    messages.push({
      role: 'assistant',
      content: [
        {
          type: 'text',
          text:
            turn === 0
              ? "I'll start by reading the issue."
              : `Reply ${turn}. ${'Another sentence of history. '.repeat(turn % 5)}`,
        },
      ],
    });
  }
  return messages;
}

function historySteps(
  messages: readonly PiMessage[],
): readonly PiScenarioStep[] {
  return successfulBootstrapSteps(runtime, 'bootstrap', mainSessionState).map(
    (step) =>
      step.kind === 'response' && step.command === 'get_messages'
        ? { ...step, data: { messages } }
        : step,
  );
}

const savedSessionHistory = definePiScenario({
  metadata: {
    name: 'saved-session-history',
    purpose: 'Open a saved session whose transcript arrives already complete.',
    qualityRule: 'Transcript render correctness',
    schemaVersion: 1,
  },
  runtimes: [{ key: runtime, generation: 2 }],
  steps: historySteps(historyMessages(12)),
});

const savedSessionShortHistory = definePiScenario({
  metadata: {
    name: 'saved-session-short-history',
    purpose:
      'Open a saved session holding one turn, too short to fill the viewport.',
    qualityRule: 'Transcript render correctness',
    schemaVersion: 1,
  },
  runtimes: [{ key: runtime, generation: 2 }],
  steps: historySteps(historyMessages(1)),
});

const savedSessionLongHistory = definePiScenario({
  metadata: {
    name: 'saved-session-long-history',
    purpose: 'Open a saved session holding a long transcript.',
    qualityRule: 'Transcript render correctness',
    schemaVersion: 1,
  },
  runtimes: [{ key: runtime, generation: 2 }],
  steps: historySteps(historyMessages(60)),
});

const detailLines = Array.from({ length: 90 }, (_, i) => `Detail line ${i}`);
const activityScrollScenarios = (['tool', 'skill'] as const).map((kind) =>
  definePiScenario({
    metadata: {
      name: `saved-session-${kind}-scroll`,
      purpose: `Scroll expanded ${kind} details inside a scrollable transcript.`,
      qualityRule: 'Transcript visual stability',
      schemaVersion: 1,
    },
    runtimes: [{ key: runtime, generation: 2 }],
    steps: historySteps([
      ...historyMessages(kind === 'tool' ? 12 : 60),
      kind === 'tool'
        ? {
            role: 'bashExecution',
            command: 'list',
            output: detailLines.join('\n'),
            exitCode: 0,
          }
        : {
            role: 'user',
            content: [
              '<skill name="review" location="/fixture/SKILL.md">',
              '| File | Description |',
              '| --- | --- |',
              `| Main | ${'Wide column '.repeat(20)} |`,
              '',
              detailLines.join('\n\n'),
              '</skill>',
            ].join('\n'),
          },
    ]),
  }),
);

const savedSessionCompactedHistory = definePiScenario({
  metadata: {
    name: 'saved-session-compacted-history',
    purpose:
      'Hold an earlier-history read while the compacted divider is visible.',
    qualityRule: 'Transcript visual stability',
    schemaVersion: 1,
  },
  runtimes: [{ key: runtime, generation: 2 }],
  steps: [
    ...historySteps([
      { role: 'compactionSummary', summary: 'Previous work' },
      ...historyMessages(1),
    ]),
    {
      kind: 'request',
      runtime,
      capture: 'history',
      match: { type: 'get_entries' },
    },
    { kind: 'gate', name: 'history-loading', required: true },
    {
      kind: 'response',
      request: 'history',
      command: 'get_entries',
      data: {
        entries: [
          {
            type: 'message',
            id: 'old',
            parentId: null,
            message: { role: 'user', content: 'Earlier question' },
          },
          {
            type: 'message',
            id: 'current',
            parentId: 'old',
            message: historyMessages(1)[0]!,
          },
          {
            type: 'compaction',
            id: 'summary',
            parentId: 'current',
            firstKeptEntryId: 'current',
            summary: 'Previous work',
          },
        ],
        leafId: 'summary',
      },
    },
  ],
});

export {
  activityScrollScenarios,
  savedSessionCompactedHistory,
  savedSessionHistory,
  savedSessionLongHistory,
  savedSessionShortHistory,
};
