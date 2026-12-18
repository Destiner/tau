import type useTau from '../src/composables/useTau';
import { displayAttachmentText } from '../src/lib/attachment-references';
import type { TranscriptEntry } from '../src/lib/pi/transcript';

import { transcriptAttachments } from './attachments';
import type { Block } from './blocks';

interface Details {
  links?: import('./files').FileLink[];
  files?: import('./attachments').AttachmentFileView[];
  blocks?: Block[];
  pending?: boolean;
  display?: string;
  name?: string;
  prompt?: string;
  arguments?: string;
  result?: string;
  running?: boolean;
  failed?: boolean;
  tone?: TranscriptEntry['noticeType'];
  label?: string;
  historyAvailable?: boolean;
  historyLoading?: boolean;
}

interface MessageView {
  id: string;
  kind: TranscriptEntry['kind'];
  text: string;
  details: Details;
}

// A tool can return a whole file. Keep both the start and the exit diagnostics
// without sending an unbounded detail pane to the native renderer.
function preview(text?: string): string | undefined {
  const limit = 16_384;
  if (!text || text.length <= limit * 2) return text;
  const start = text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '');
  const end = text.slice(-limit).replace(/^[\uDC00-\uDFFF]/, '');
  return `${start}\n… [truncated] …\n${end}`;
}

function detailsOf(entry: TranscriptEntry, controllerKey?: string): Details {
  switch (entry.kind) {
    case 'user':
      return {
        pending: entry.pending,
        ...transcriptAttachments(entry.text, controllerKey),
      };
    case 'assistant':
    case 'thinking':
      return {};
    case 'skill':
      return {
        name: entry.skillName,
        prompt: entry.skillPrompt && displayAttachmentText(entry.skillPrompt),
      };
    case 'tool':
      return {
        name: entry.toolName,
        running: entry.toolRunning,
        failed: entry.toolErrored,
        arguments: preview(entry.toolArguments),
        result: preview(entry.toolResult),
      };
    case 'notice':
      return { tone: entry.noticeType };
    case 'error':
      return { tone: 'error', label: entry.errorLabel || 'Reply Failed' };
    case 'compaction':
      return {
        historyAvailable: entry.historyAvailable,
        historyLoading: entry.historyLoading,
      };
  }
}

function messageView(
  entry: TranscriptEntry,
  controllerKey?: string,
): MessageView {
  const { id, kind, text } = entry;
  return { id, kind, text, details: detailsOf(entry, controllerKey) };
}

// Projection values are acyclic data, not runtime objects or authorization.
// Identity makes immutable shared subtrees cheap; fresh projections compare by
// value without allocating a serialized copy of every transcript message.
function sameProjection(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (
    a === null ||
    b === null ||
    typeof a !== 'object' ||
    typeof b !== 'object'
  )
    return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length)
      return false;
    for (let index = 0; index < a.length; index++) {
      if (!sameProjection(a[index], b[index])) return false;
    }
    return true;
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  for (const key of keys) {
    if (!Object.hasOwn(right, key) || !sameProjection(left[key], right[key]))
      return false;
  }
  return true;
}

function sameMessage(a: MessageView, b: MessageView): boolean {
  return (
    a === b ||
    (a.id === b.id &&
      a.kind === b.kind &&
      a.text === b.text &&
      sameProjection(a.details, b.details))
  );
}

type TranscriptAction = {
  type: 'loadHistory';
  target: string;
  id: string;
};

async function dispatchTranscript(
  tau: ReturnType<typeof useTau>,
  action: TranscriptAction,
): Promise<void> {
  const marker = tau.messages.value.find((entry) => entry.historyAvailable);
  if (marker?.id === action.id && !marker.historyLoading)
    await tau.loadEarlierHistory();
}

export {
  type MessageView,
  messageView,
  sameMessage,
  type TranscriptAction,
  dispatchTranscript,
};
