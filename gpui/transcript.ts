import type useTau from '../src/composables/useTau';
import { displayAttachmentText } from '../src/lib/attachment-references';
import type { TranscriptEntry } from '../src/lib/pi/transcript';

import type { Block } from './blocks';

interface Details {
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

function detailsOf(entry: TranscriptEntry): Details {
  switch (entry.kind) {
    case 'user': {
      const display = displayAttachmentText(entry.text);
      return {
        pending: entry.pending,
        display: display === entry.text ? undefined : display,
      };
    }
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

function messageView(entry: TranscriptEntry): MessageView {
  const { id, kind, text } = entry;
  return { id, kind, text, details: detailsOf(entry) };
}

function sameMessage(a: MessageView, b: MessageView): boolean {
  if (a.id !== b.id || a.kind !== b.kind || a.text !== b.text) return false;
  // Asynchronous formatting adds this field after the source is readable.
  if (a.details.blocks !== b.details.blocks) return false;
  for (const key of Object.keys(a.details) as (keyof Details)[]) {
    if (a.details[key] !== b.details[key]) return false;
  }
  return true;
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
