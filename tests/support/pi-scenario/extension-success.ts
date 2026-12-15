import { mainSessionState, successfulBootstrapSteps } from './fixtures';

import {
  definePiScenario,
  type PiRequestMatcher,
  type PiScenarioStep,
} from './index';

type ExtensionResponse = Extract<
  PiRequestMatcher,
  { type: 'extension_ui_response' }
>;
type Answer =
  | { variant: 'value'; value: string }
  | { variant: 'confirmed'; confirmed: boolean }
  | { variant: 'cancelled'; cancelled: true };

type SuccessCase = {
  key: string;
  method: 'input' | 'editor' | 'select' | 'confirm';
  title: string;
  options?: readonly string[];
  prefill?: string;
  answer: Answer;
};

const inputAnswer = '  Release π: literal \\n stays text  ';
const editorPrefill = 'First π: literal \\n';
const editorAnswer = `${editorPrefill}\nSecond line\n\nLast line  `;
const composerDraft = 'Keep this composer draft π';

const extensionSuccessCases = [
  {
    key: 'input-enter',
    method: 'input',
    title: 'Release Label',
    answer: { variant: 'value', value: inputAnswer },
  },
  {
    key: 'input-click',
    method: 'input',
    title: 'Release Label by Mouse',
    answer: { variant: 'value', value: inputAnswer },
  },
  {
    key: 'input-empty',
    method: 'input',
    title: 'Optional Label',
    answer: { variant: 'value', value: '' },
  },
  {
    key: 'editor-secondary',
    method: 'editor',
    title: 'Release Notes',
    prefill: editorPrefill,
    answer: { variant: 'value', value: editorAnswer },
  },
  {
    key: 'editor-control',
    method: 'editor',
    title: 'Release Notes with Control',
    prefill: editorPrefill,
    answer: { variant: 'value', value: editorAnswer },
  },
  {
    key: 'editor-click',
    method: 'editor',
    title: 'Release Notes by Mouse',
    prefill: editorPrefill,
    answer: { variant: 'value', value: editorAnswer },
  },
  {
    key: 'select-keyboard',
    method: 'select',
    title: 'Choose Release Label',
    options: ['patch', 'minor', 'major'],
    answer: { variant: 'value', value: 'minor' },
  },
  {
    key: 'select-click',
    method: 'select',
    title: 'Choose Release Label by Mouse',
    options: ['patch', 'minor', 'major'],
    answer: { variant: 'value', value: 'major' },
  },
  {
    key: 'confirm-enter',
    method: 'confirm',
    title: 'Include Release Notes?',
    answer: { variant: 'confirmed', confirmed: true },
  },
  {
    key: 'confirm-no',
    method: 'confirm',
    title: 'Include Optional Notes?',
    answer: { variant: 'confirmed', confirmed: false },
  },
  {
    key: 'confirm-shift',
    method: 'confirm',
    title: 'Include Experimental Notes?',
    answer: { variant: 'confirmed', confirmed: false },
  },
  {
    key: 'confirm-click',
    method: 'confirm',
    title: 'Publish Fixture Notes?',
    answer: { variant: 'confirmed', confirmed: true },
  },
  {
    key: 'empty-select',
    method: 'select',
    title: 'No Release Labels',
    options: [],
    answer: { variant: 'cancelled', cancelled: true },
  },
  {
    key: 'input-dismiss',
    method: 'input',
    title: 'Unfinished Label',
    answer: { variant: 'cancelled', cancelled: true },
  },
] as const satisfies readonly SuccessCase[];

function marker(name: string): PiScenarioStep[] {
  const request = `marker-${name}`;
  return [
    {
      kind: 'event',
      runtime: 'main',
      event: { type: 'session_info_changed', name },
    },
    {
      kind: 'request',
      runtime: 'main',
      capture: request,
      match: { type: 'get_state' },
    },
    {
      kind: 'response',
      request,
      command: 'get_state',
      data: { ...mainSessionState, sessionName: name, isStreaming: false },
    },
  ];
}

function stepsForCase(item: SuccessCase): PiScenarioStep[] {
  const id = `extension-success-${item.key}`;
  const match: ExtensionResponse = {
    type: 'extension_ui_response',
    extensionRequestId: id,
    ...item.answer,
  };
  return [
    { kind: 'gate', name: `before-${item.key}`, required: true },
    {
      kind: 'event',
      runtime: 'main',
      event: {
        type: 'extension_ui_request',
        id,
        method: item.method,
        title: item.title,
        ...(item.options ? { options: item.options } : {}),
        ...(item.prefill !== undefined ? { prefill: item.prefill } : {}),
      },
    },
    { kind: 'gate', name: `stale-${item.key}`, required: true },
    // A superseded runtime must not replace the focused prompt or its draft,
    // even when Pi reuses the extension request id.
    {
      kind: 'event',
      runtime: 'main',
      generation: 1,
      event: {
        type: 'extension_ui_request',
        id,
        method: 'confirm',
        title: 'Stale Extension Must Not Appear',
      },
    },
    ...marker(`Ready ${item.key}`),
    { kind: 'request', runtime: 'main', capture: `answer-${item.key}`, match },
    ...marker(`Answered ${item.key}`),
  ];
}

// No extension/project code or provider is executed. The existing Pi scenario
// adapter verifies exact wire answers and rejects duplicates or wrong targets.
const extensionSuccess = definePiScenario({
  metadata: {
    name: 'extension-success',
    purpose:
      'Submit every extension prompt through the native window with literal text, isolated drafts, and stale-generation rejection.',
    qualityRule:
      'docs/quality.md §§2, 5, 6: input integrity, isolation and focus.',
    schemaVersion: 1,
  },
  runtimes: [{ key: 'main', generation: 2 }],
  steps: [
    ...successfulBootstrapSteps('main', 'bootstrap', mainSessionState, [], {
      messages: [
        { role: 'user', content: 'Review the synthetic release notes' },
      ],
    }),
    ...extensionSuccessCases.flatMap(stepsForCase),
  ],
});

export default extensionSuccess;
export {
  composerDraft,
  editorAnswer,
  editorPrefill,
  extensionSuccessCases,
  inputAnswer,
};
