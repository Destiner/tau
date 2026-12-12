import {
  backupSessionState,
  mainSessionState,
  successfulBootstrapSteps,
} from './fixtures';

import { definePiScenario, type PiMessage, type PiScenarioStep } from './index';

const attachmentHelperCommand = {
  name: 'tau-internal-attachments-v1',
  description: 'Private Tau attachment bridge',
  source: 'extension',
  sourceInfo: {
    path: `/fixture/pi-helpers/reload-v1-${'a'.repeat(64)}/tau-reload.ts`,
  },
};

const attachmentCommands = [
  attachmentHelperCommand,
  {
    name: 'synthetic',
    description: 'Synthetic attachment command',
    source: 'extension',
  },
];
const attachmentHistory: PiMessage[] = [
  { role: 'user', content: 'Inspect a synthetic fixture' },
  {
    role: 'assistant',
    content: [{ type: 'text', text: 'Ready for synthetic files.' }],
  },
];

const attachmentPngBase64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';

function attachmentBinary(): Uint8Array {
  return Uint8Array.from({ length: 262149 }, (_, index) => index % 256);
}

const attachmentScenarioNames = [
  'attachments-intake',
  'attachments-local',
  'attachments-ssh',
  'attachments-command',
  'attachments-file-only',
  'attachments-rejected',
  'attachments-bad-status',
  'attachments-helper-rejected',
  'attachments-missing-helper',
  'attachments-collision',
  'attachments-wrong-provenance',
  'attachments-navigation',
  'attachments-cancel',
  'attachments-steer',
  'attachments-follow-up',
] as const;

function attachmentText(name: string): string {
  if (name === 'attachments-command') return '/synthetic';
  if (name === 'attachments-file-only') return '';
  return 'Inspect synthetic files';
}

const attachmentScenarios = attachmentScenarioNames.map((name) => {
  const queued =
    name === 'attachments-steer' || name === 'attachments-follow-up';
  const noPrompt = [
    'attachments-intake',
    'attachments-cancel',
    'attachments-bad-status',
    'attachments-helper-rejected',
    'attachments-missing-helper',
    'attachments-collision',
    'attachments-wrong-provenance',
  ].includes(name);
  const steps: PiScenarioStep[] = [
    ...successfulBootstrapSteps(
      'main',
      'attachments-bootstrap',
      mainSessionState,
      attachmentCommands,
      { messages: attachmentHistory },
    ),
    ...(queued
      ? ([
          { kind: 'event', runtime: 'main', event: { type: 'agent_start' } },
          {
            kind: 'request',
            runtime: 'main',
            capture: 'stream-state',
            match: { type: 'get_state' },
          },
          {
            kind: 'response',
            request: 'stream-state',
            command: 'get_state',
            data: { ...mainSessionState, isStreaming: true },
          },
        ] satisfies PiScenarioStep[])
      : []),
    ...(queued
      ? ([
          {
            kind: 'request',
            runtime: 'main',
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
            runtime: 'main',
            capture: 'follow-up-mode',
            match: { type: 'set_follow_up_mode', mode: 'one-at-a-time' },
          },
          {
            kind: 'response',
            request: 'follow-up-mode',
            command: 'set_follow_up_mode',
          },
        ] satisfies PiScenarioStep[])
      : []),
    ...(name === 'attachments-navigation'
      ? successfulBootstrapSteps(
          'backup',
          'attachments-backup',
          backupSessionState,
          attachmentCommands,
          { messages: attachmentHistory },
        )
      : []),
    ...(!noPrompt
      ? ([
          {
            kind: 'request',
            runtime: 'main',
            capture: 'attachment-user-prompt',
            match: {
              type: 'prompt',
              message: 'ATTACHMENT_WIRE_VERIFIED',
              ...(queued
                ? {
                    streamingBehavior:
                      name === 'attachments-steer'
                        ? ('steer' as const)
                        : ('followUp' as const),
                  }
                : {}),
            },
          },
          {
            kind: 'response',
            request: 'attachment-user-prompt',
            command: 'prompt',
            ...(name === 'attachments-rejected'
              ? { success: false, error: 'SYNTHETIC_ADMISSION_FAILURE' }
              : {}),
            ...(name === 'attachments-command'
              ? { data: { disposition: 'handled' as const } }
              : {}),
          },
        ] satisfies PiScenarioStep[])
      : []),
    ...(name === 'attachments-command'
      ? successfulBootstrapSteps(
          'main',
          'command-sync',
          mainSessionState,
          attachmentCommands,
          { messages: attachmentHistory },
        ).filter(
          (step) =>
            step.kind !== 'runtime-event' &&
            !(
              step.kind === 'request' &&
              ['get_available_models', 'get_commands'].includes(step.match.type)
            ) &&
            !(
              step.kind === 'response' &&
              ['get_available_models', 'get_commands'].includes(step.command)
            ),
        )
      : []),
  ];
  return definePiScenario({
    metadata: {
      name,
      purpose:
        'Exercise desktop attachment intake and byte-verified private staging without model or network access.',
      qualityRule:
        'docs/quality.md §2 Input integrity, §3 Failure, §5 State correctness, §6 Keyboard and focus',
      schemaVersion: 1,
    },
    runtimes: [
      { key: 'main', generation: 2 },
      ...(name === 'attachments-navigation'
        ? [{ key: 'backup', generation: 1 }]
        : []),
    ],
    steps,
  });
});

export {
  attachmentBinary,
  attachmentHelperCommand,
  attachmentPngBase64,
  attachmentScenarioNames,
  attachmentText,
};
export default attachmentScenarios;
