import { describe, expect, it } from 'vitest';

import type { LocalError, TranscriptEntry } from './transcript';
import {
  hydrateTranscript,
  historyLayersFromEntries,
  historyPrefix,
  localErrorId,
  mergeLocalEntries,
  messageFailure,
  parseSkillBlock,
  projectOrdinaryUserMessage,
  toolArgumentsText,
  toolResultText,
  toolSummary,
} from './transcript';

describe('ordinary user event projection', () => {
  it('keeps repeated identical extension or steering events distinct', () => {
    const entries: TranscriptEntry[] = [];

    projectOrdinaryUserMessage(entries, 'Repeat this', 'stream-user-1');
    projectOrdinaryUserMessage(entries, 'Repeat this', 'stream-user-2');

    expect(entries).toEqual([
      { id: 'stream-user-1', kind: 'user', text: 'Repeat this' },
      { id: 'stream-user-2', kind: 'user', text: 'Repeat this' },
    ]);
  });

  it('reconciles a pending optimistic row across only local entries', () => {
    const entries: TranscriptEntry[] = [
      {
        id: 'optimistic-user-1',
        kind: 'user',
        text: 'Original input',
        pending: true,
      },
      {
        id: 'extension-notify:1',
        kind: 'notice',
        text: 'Transforming input',
        anchor: 1,
      },
      {
        id: 'local-error-1',
        kind: 'error',
        text: 'A local warning',
        anchor: 1,
      },
    ];

    projectOrdinaryUserMessage(entries, 'Transformed input', 'stream-user-1');

    expect(entries).toEqual([
      {
        id: 'optimistic-user-1',
        kind: 'user',
        text: 'Transformed input',
      },
      expect.objectContaining({ id: 'extension-notify:1' }),
      expect.objectContaining({ id: 'local-error-1' }),
    ]);
  });

  it('does not reconcile an earlier completed optimistic or user row', () => {
    const entries: TranscriptEntry[] = [
      {
        id: 'optimistic-user-old',
        kind: 'user',
        text: 'Repeat this',
      },
      {
        id: 'extension-notify:1',
        kind: 'notice',
        text: 'Queued another turn',
        anchor: 1,
      },
    ];

    projectOrdinaryUserMessage(entries, 'Repeat this', 'stream-user-2');

    expect(entries.map((entry) => entry.id)).toEqual([
      'optimistic-user-old',
      'extension-notify:1',
      'stream-user-2',
    ]);
  });

  it('suppresses only the matching event for a live hydration row', () => {
    const entries = hydrateTranscript(
      [{ role: 'user', content: 'Injected by extension' }],
      [],
      true,
    );
    const id = entries[0]?.id;

    projectOrdinaryUserMessage(
      entries,
      'Injected by extension',
      'stream-user-1',
    );
    projectOrdinaryUserMessage(
      entries,
      'Injected by extension',
      'stream-user-2',
    );

    expect(entries).toEqual([
      expect.objectContaining({
        id,
        kind: 'user',
        text: 'Injected by extension',
      }),
      {
        id: 'stream-user-2',
        kind: 'user',
        text: 'Injected by extension',
      },
    ]);
  });

  it('keeps pending optimistic and projected rows only during live hydration', () => {
    const optimistic: TranscriptEntry[] = [
      {
        id: 'optimistic-user-1',
        kind: 'user',
        text: 'Not dispatched yet',
        pending: true,
      },
    ];

    const projected: TranscriptEntry[] = [
      {
        id: 'stream-user-1',
        kind: 'user',
        text: 'Not persisted yet',
        pendingUserEvent: 'optimistic',
      },
    ];

    const local = [...optimistic, ...projected];
    expect(hydrateTranscript([], local, true)).toEqual(local);
    expect(hydrateTranscript([], local, false)).toEqual([]);
  });

  it('lets settled hydration adopt repeated event rows without duplication', () => {
    const projected: TranscriptEntry[] = [];
    projectOrdinaryUserMessage(projected, 'Repeat this', 'stream-user-7');
    projectOrdinaryUserMessage(projected, 'Repeat this', 'stream-user-8');

    const settled = hydrateTranscript(
      [
        { role: 'user', content: 'Repeat this' },
        { role: 'user', content: 'Repeat this' },
        {
          role: 'assistant',
          content: [{ type: 'text', text: 'Done.' }],
        },
      ],
      projected,
    );

    expect(settled.filter((entry) => entry.kind === 'user')).toEqual([
      expect.objectContaining({
        id: 'stream-user-7',
        kind: 'user',
        text: 'Repeat this',
      }),
      expect.objectContaining({
        id: 'stream-user-8',
        kind: 'user',
        text: 'Repeat this',
      }),
    ]);
  });
});

describe('hydrateTranscript', () => {
  it.each([false, true])(
    'does not carry interrupted provenance across a user turn (recovery projected: %s)',
    (projected) => {
      const user = (text: string): unknown => ({ role: 'user', content: text });
      const assistant = (text: string): unknown => ({
        role: 'assistant',
        content: [{ type: 'text', text }],
      });
      const previous = hydrateTranscript([
        user('original'),
        assistant('Reply for '),
        ...(projected
          ? [user('recovery'), assistant('Reply for recovery')]
          : []),
      ]);
      const interrupted = previous[1]!;
      previous.splice(2, 0, {
        id: 'interruption',
        kind: 'notice',
        text: 'The remote connection was interrupted.',
        noticeType: 'warning',
        anchor: 2,
        boundary: { ...interrupted.source!, offset: 10 },
      });
      const history = [
        user('original'),
        user('recovery'),
        assistant('Reply for recovery'),
      ];
      let current = previous;
      for (let i = 0; i < 3; i++) {
        current = mergeLocalEntries(
          hydrateTranscript(history, current),
          [],
          current,
        );
        expect(current.map((entry) => [entry.kind, entry.text])).toEqual([
          ['user', 'original'],
          ['notice', 'The remote connection was interrupted.'],
          ['user', 'recovery'],
          ['assistant', 'Reply for recovery'],
        ]);
        expect(current[3]!.source?.message).not.toBe(
          interrupted.source!.message,
        );
        expect(current[3]!.id).not.toBe(interrupted.id);
        if (projected) expect(current[3]!.id).toBe(previous[4]!.id);
      }
    },
  );

  it('keeps assistant content order and resolves tool outcomes', () => {
    const result = hydrateTranscript([
      { role: 'user', content: 'Inspect the project' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'I should list it.' },
          {
            type: 'toolCall',
            id: 'call-1',
            name: 'bash',
            arguments: { command: 'ls' },
          },
          { type: 'text', text: 'Done.' },
        ],
      },
      {
        role: 'toolResult',
        toolCallId: 'call-1',
        toolName: 'bash',
        content: [{ type: 'text', text: 'src\ntests' }],
        isError: false,
      },
    ]);

    expect(result.map((entry) => entry.kind)).toEqual([
      'user',
      'thinking',
      'tool',
      'assistant',
    ]);
    expect(result[2]).toMatchObject({
      text: 'ls',
      toolName: 'bash',
      toolRunning: false,
      toolErrored: false,
      toolArguments: '{\n  "command": "ls"\n}',
      toolResult: 'src\ntests',
    });
  });

  it('settles tool calls according to terminal, recovered and running turn outcomes', () => {
    const result = hydrateTranscript([
      {
        role: 'assistant',
        stopReason: 'aborted',
        content: [
          {
            type: 'toolCall',
            id: 'call-aborted',
            name: 'bash',
            arguments: { command: 'sleep 10' },
          },
        ],
      },
      {
        role: 'assistant',
        stopReason: 'error',
        content: [
          {
            type: 'toolCall',
            id: 'call-errored',
            name: 'bash',
            arguments: { command: 'sleep 10' },
          },
        ],
      },
      {
        role: 'assistant',
        stopReason: 'error',
        content: [
          {
            type: 'toolCall',
            id: 'call-recovered',
            name: 'bash',
            arguments: { command: 'echo done' },
          },
        ],
      },
      {
        role: 'toolResult',
        toolCallId: 'call-recovered',
        isError: false,
        content: [{ type: 'text', text: 'done' }],
      },
      {
        role: 'assistant',
        content: [
          {
            type: 'toolCall',
            id: 'call-running',
            name: 'bash',
            arguments: { command: 'sleep 10' },
          },
        ],
      },
    ]);

    expect(result[0]).toMatchObject({ toolRunning: false, toolErrored: true });
    expect(result[1]).toMatchObject({ toolRunning: false, toolErrored: true });
    expect(result[2]).toMatchObject({
      toolRunning: false,
      toolErrored: false,
      toolResult: 'done',
    });
    expect(result[3]).toMatchObject({ toolRunning: true, toolErrored: false });
  });

  it("carries a bash execution's own output", () => {
    const result = hydrateTranscript([
      {
        role: 'bashExecution',
        command: 'ls',
        output: 'src\ntests',
        exitCode: 0,
      },
    ]);

    expect(result[0]).toMatchObject({
      kind: 'tool',
      text: 'ls',
      toolResult: 'src\ntests',
    });
  });

  it('keeps complete tool details while hydrating paired messages', () => {
    const argumentTail = 'ARGUMENT_TAIL_SENTINEL';
    const resultTail = 'RESULT_TAIL_SENTINEL';
    const argumentsValue = {
      command: `printf %s ${'argument '.repeat(520)}${argumentTail}`,
    };
    const resultText = `${'result '.repeat(650)}${resultTail}`;
    const result = hydrateTranscript([
      {
        role: 'assistant',
        content: [
          {
            type: 'toolCall',
            id: 'long-call',
            name: 'bash',
            arguments: argumentsValue,
          },
        ],
      },
      {
        role: 'toolResult',
        toolCallId: 'long-call',
        toolName: 'bash',
        content: [{ type: 'text', text: resultText }],
        isError: false,
      },
    ]);

    expect(result[0]).toMatchObject({
      toolArguments: JSON.stringify(argumentsValue, null, 2),
      toolResult: resultText,
    });
    expect(result[0]?.toolArguments?.indexOf(argumentTail)).toBeGreaterThan(
      4_000,
    );
    expect(result[0]?.toolResult?.indexOf(resultTail)).toBeGreaterThan(4_000);
  });

  it('keeps complete unmatched errors and legacy bash output', () => {
    const error = `${'error '.repeat(700)}ERROR_TAIL_SENTINEL`;
    const output = `${'output '.repeat(650)}BASH_TAIL_SENTINEL`;
    const result = hydrateTranscript([
      {
        role: 'toolResult',
        toolCallId: 'unmatched-call',
        toolName: 'read',
        content: [{ type: 'text', text: error }],
        isError: true,
      },
      {
        role: 'bashExecution',
        command: 'legacy-command',
        output,
        exitCode: 0,
      },
    ]);

    expect(result[0]).toMatchObject({ toolErrored: true, toolResult: error });
    expect(result[1]).toMatchObject({ toolErrored: false, toolResult: output });
  });

  it('accepts block-based user content', () => {
    const result = hydrateTranscript([
      { role: 'user', content: [{ type: 'text', text: 'Hello' }] },
    ]);
    expect(result[0]?.text).toBe('Hello');
  });

  it('turns Pi compaction context into a loadable divider', () => {
    const result = hydrateTranscript([
      {
        role: 'compactionSummary',
        summary: 'Earlier work',
        tokensBefore: 5000,
      },
      { role: 'user', content: 'Continue' },
    ]);

    expect(result[0]).toMatchObject({
      kind: 'compaction',
      historyAvailable: true,
      historyLoading: false,
    });
    expect(result[1]?.kind).toBe('user');
  });

  it('keeps a skill invocation and its prompt in one entry', () => {
    const result = hydrateTranscript([
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: `<skill name="pr-review" location="/skills/pr-review/SKILL.md">
References are relative to /skills/pr-review.

# PR review

Review the active branch.
</skill>

Focus on correctness`,
          },
        ],
      },
    ]);

    expect(result).toMatchObject([
      {
        kind: 'skill',
        skillName: 'pr-review',
        skillPrompt: 'Focus on correctness',
        text: `References are relative to /skills/pr-review.

# PR review

Review the active branch.`,
      },
    ]);
  });

  it('carries an optimistic skill id into the expanded message', () => {
    const previous: TranscriptEntry[] = [
      {
        id: 'optimistic-user-1',
        kind: 'skill',
        skillName: 'pr-review',
        text: '',
      },
    ];
    const result = hydrateTranscript(
      [
        {
          role: 'user',
          content: `<skill name="pr-review" location="/skills/pr-review/SKILL.md">
Full instructions
</skill>`,
        },
      ],
      previous,
    );

    expect(result[0]).toMatchObject({
      id: 'optimistic-user-1',
      kind: 'skill',
      skillName: 'pr-review',
      text: 'Full instructions',
    });
  });

  it('carries streamed ids into the settled turn', () => {
    const streamed: TranscriptEntry[] = [
      { id: 'optimistic-1', kind: 'user', text: 'Inspect the project' },
      { id: 'stream-thinking-0', kind: 'thinking', text: 'I should list' },
      {
        id: 'stream-tool-1',
        kind: 'tool',
        text: 'ls',
        toolCallId: 'call-1',
        toolName: 'bash',
        toolRunning: true,
        toolErrored: false,
      },
      { id: 'stream-assistant-2', kind: 'assistant', text: 'Do' },
    ];

    const settled = hydrateTranscript(
      [
        { role: 'user', content: 'Inspect the project' },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'I should list it.' },
            {
              type: 'toolCall',
              id: 'call-1',
              name: 'bash',
              arguments: { command: 'ls' },
            },
            { type: 'text', text: 'Done.' },
          ],
        },
        {
          role: 'toolResult',
          toolCallId: 'call-1',
          toolName: 'bash',
          isError: false,
        },
      ],
      streamed,
    );

    expect(settled.map((entry) => entry.id)).toEqual([
      'optimistic-1',
      'stream-thinking-0',
      'stream-tool-1',
      'stream-assistant-2',
    ]);
    expect(settled[3]?.text).toBe('Done.');
  });

  it('gives rows the settled turn adds ids of their own', () => {
    const streamed: TranscriptEntry[] = [
      { id: 'stream-assistant-0', kind: 'assistant', text: 'Done.' },
    ];

    const settled = hydrateTranscript(
      [
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Done.' },
            { type: 'text', text: 'One more thing.' },
          ],
        },
      ],
      streamed,
    );

    expect(settled[0]?.id).toBe('stream-assistant-0');
    expect(settled[1]?.id).not.toBe('stream-assistant-0');
    expect(new Set(settled.map((entry) => entry.id)).size).toBe(2);
  });

  it("keeps a reordered tool row from adopting another call's id", () => {
    const streamed: TranscriptEntry[] = [
      {
        id: 'stream-tool-0',
        kind: 'tool',
        text: 'ls',
        toolCallId: 'call-1',
        toolName: 'bash',
        toolRunning: true,
        toolErrored: false,
      },
    ];

    const settled = hydrateTranscript(
      [
        {
          role: 'assistant',
          content: [
            {
              type: 'toolCall',
              id: 'call-2',
              name: 'bash',
              arguments: { command: 'pwd' },
            },
          ],
        },
      ],
      streamed,
    );

    expect(settled[0]?.id).not.toBe('stream-tool-0');
  });

  it('stands a failed turn in for the reply it replaced', () => {
    const errorMessage = `402: {"message":"Out of credits","code":402}`;
    const result = hydrateTranscript([
      { role: 'user', content: 'hello' },
      {
        role: 'assistant',
        content: [],
        stopReason: 'error',
        errorMessage,
      },
    ]);

    expect(result.map((entry) => entry.kind)).toEqual(['user', 'error']);
    expect(result[1]).toMatchObject({
      errorLabel: 'Reply Failed',
      text: 'The account has no available credit for this request. Add credit or choose another model, then try again.',
    });
    expect(result[1]?.text).not.toContain(errorMessage);
  });

  it('retains partial text on failure but does not invent an abort failure', () => {
    const result = hydrateTranscript([
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'Halfway through' }],
        stopReason: 'error',
        errorMessage: 'terminated',
      },
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'Half a reply' }],
        stopReason: 'aborted',
        errorMessage: 'Aborted',
      },
    ]);

    expect(result.map((entry) => entry.kind)).toEqual([
      'assistant',
      'error',
      'assistant',
    ]);
    expect(result[0]?.text).toBe('Halfway through');
  });

  it('carries a streamed error row into the settled turn', () => {
    const errorMessage = '429: rate limited';
    const streamed: TranscriptEntry[] = [
      { id: 'user-0', kind: 'user', text: 'hello' },
      {
        id: 'stream-error-0',
        kind: 'error',
        text: 'The model provider is receiving too many requests. Wait a moment or choose another model, then try again.',
        errorLabel: 'Reply Failed',
      },
    ];
    const settled = hydrateTranscript(
      [
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: [], stopReason: 'error', errorMessage },
      ],
      streamed,
    );

    expect(settled[1]?.id).toBe('stream-error-0');
  });
});

describe('historyLayersFromEntries', () => {
  const message = (
    id: string,
    parentId: string | null,
    role: 'user' | 'assistant',
    text: string,
  ): Record<string, unknown> => ({
    type: 'message',
    id,
    parentId,
    message:
      role === 'user'
        ? { role, content: text }
        : { role, content: [{ type: 'text', text }] },
  });

  it('reveals one active-branch compaction layer at a time', () => {
    const entries = [
      message('a', null, 'user', 'root question'),
      message('b', 'a', 'assistant', 'root reply'),
      message('c', 'b', 'user', 'middle question'),
      message('d', 'c', 'assistant', 'middle reply'),
      {
        type: 'compaction',
        id: 'e',
        parentId: 'd',
        firstKeptEntryId: 'c',
        summary: 'first summary',
      },
      message('f', 'e', 'user', 'later question'),
      message('g', 'f', 'assistant', 'later reply'),
      message('h', 'g', 'user', 'current question'),
      message('i', 'h', 'assistant', 'current reply'),
      {
        type: 'compaction',
        id: 'j',
        parentId: 'i',
        firstKeptEntryId: 'h',
        summary: 'latest summary',
      },
      message('k', 'j', 'assistant', 'after compaction'),
    ];

    const layers = historyLayersFromEntries(entries, 'k');
    expect(layers).toHaveLength(2);
    expect(layers[0]?.rows.map((row) => row.text)).toEqual([
      'root question',
      'root reply',
    ]);
    expect(layers[1]?.rows.map((row) => row.text)).toEqual([
      'middle question',
      'middle reply',
      'later question',
      'later reply',
    ]);

    const firstReveal = historyPrefix(layers, 1);
    expect(firstReveal[0]).toMatchObject({
      kind: 'compaction',
      historyAvailable: true,
    });
    expect(firstReveal.slice(1).map((row) => row.text)).toEqual([
      'middle question',
      'middle reply',
      'later question',
      'later reply',
    ]);

    const complete = historyPrefix(layers, 0);
    expect(complete.map((row) => row.kind)).toEqual([
      'user',
      'assistant',
      'compaction',
      'user',
      'assistant',
      'user',
      'assistant',
    ]);
    expect(complete[2]).toMatchObject({
      historyAvailable: false,
      id: layers[1]?.markerId,
    });
  });

  it('keeps complete tool details in compacted history', () => {
    const tail = 'HISTORY_RESULT_TAIL_SENTINEL';
    const resultText = `${'history '.repeat(600)}${tail}`;
    const entries = [
      {
        type: 'message',
        id: 'a',
        parentId: null,
        message: {
          role: 'assistant',
          content: [
            {
              type: 'toolCall',
              id: 'history-call',
              name: 'read',
              arguments: { path: '/tmp/history' },
            },
          ],
        },
      },
      {
        type: 'message',
        id: 'b',
        parentId: 'a',
        message: {
          role: 'toolResult',
          toolCallId: 'history-call',
          toolName: 'read',
          content: [{ type: 'text', text: resultText }],
          isError: false,
        },
      },
      message('c', 'b', 'user', 'kept'),
      {
        type: 'compaction',
        id: 'd',
        parentId: 'c',
        firstKeptEntryId: 'c',
        summary: 'summary',
      },
    ];

    const layers = historyLayersFromEntries(entries, 'd');

    expect(layers[0]?.rows[0]?.toolResult).toBe(resultText);
    expect(layers[0]?.rows[0]?.toolResult).toContain(tail);
  });

  it('ignores entries from an abandoned branch', () => {
    const entries = [
      message('a', null, 'user', 'root'),
      message('abandoned', 'a', 'assistant', 'not active'),
      message('b', 'a', 'assistant', 'active reply'),
      message('c', 'b', 'user', 'kept'),
      {
        type: 'compaction',
        id: 'd',
        parentId: 'c',
        firstKeptEntryId: 'c',
        summary: 'summary',
      },
    ];

    const layers = historyLayersFromEntries(entries, 'd');
    expect(
      layers.flatMap((layer) => layer.rows).map((row) => row.text),
    ).toEqual(['root', 'active reply']);
  });
});

describe('mergeLocalEntries', () => {
  const notice = (id: string, anchor?: number): TranscriptEntry => ({
    id,
    kind: 'notice',
    text: id,
    noticeType: 'info',
    ...(anchor === undefined ? {} : { anchor }),
  });

  it('adds the failures Pi keeps nowhere to the hydrated list', () => {
    const entries = mergeLocalEntries(
      hydrateTranscript([{ role: 'user', content: 'hello' }]),
      [
        {
          key: 4,
          label: 'Conversation Not Shortened',
          text: 'The conversation could not be shortened.',
          anchor: 1,
        },
      ],
      [],
    );

    expect(entries.map((entry) => entry.kind)).toEqual(['user', 'error']);
    expect(entries[1]).toMatchObject({
      id: 'local-error-4',
      errorLabel: 'Conversation Not Shortened',
      text: 'The conversation could not be shortened.',
    });
  });

  it('keeps extension notices that Pi messages cannot carry', () => {
    const carried = notice('extension-notify:1', 1);
    const entries = mergeLocalEntries(
      hydrateTranscript([{ role: 'user', content: 'hello' }]),
      [],
      [carried],
    );

    expect(entries).toEqual([
      expect.objectContaining({ kind: 'user', text: 'hello' }),
      expect.objectContaining(carried),
    ]);
  });

  it('holds a notice at its own spot as the transcript grows past it', () => {
    const entries = mergeLocalEntries(
      hydrateTranscript([
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: [{ type: 'text', text: 'first' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'second' }] },
      ]),
      [],
      [notice('extension-notify:1', 1)],
    );

    expect(entries.map((entry) => entry.text)).toEqual([
      'hello',
      'extension-notify:1',
      'first',
      'second',
    ]);
  });

  it('orders entries sharing a spot by arrival and settles later ones at the end', () => {
    const entries = mergeLocalEntries(
      hydrateTranscript([{ role: 'user', content: 'hello' }]),
      [
        {
          key: 0,
          label: 'Conversation Not Shortened',
          text: 'compaction failed',
          anchor: 1,
        },
      ],
      [notice('extension-notify:1', 0), notice('extension-notify:2', 9)],
    );

    expect(entries.map((entry) => entry.text)).toEqual([
      'extension-notify:1',
      'hello',
      'compaction failed',
      'extension-notify:2',
    ]);
  });

  it('keeps the visible order of different local rows sharing a spot', () => {
    const failure: LocalError = {
      key: 2,
      label: 'Conversation Not Shortened',
      text: 'compaction failed',
      anchor: 1,
    };
    const carriedNotice = notice('extension-notify:1', 1);
    const carriedFailure: TranscriptEntry = {
      id: localErrorId(failure.key),
      kind: 'error',
      text: failure.text,
      errorLabel: failure.label,
      anchor: 1,
    };

    const entries = mergeLocalEntries(
      hydrateTranscript([{ role: 'user', content: 'hello' }]),
      [failure],
      [carriedNotice, carriedFailure],
    );

    expect(entries.map((entry) => entry.text)).toEqual([
      'hello',
      'extension-notify:1',
      'compaction failed',
    ]);
  });

  it('holds a failure with no spot where the first rebuild settled it', () => {
    const failure: LocalError = {
      key: 0,
      label: 'Conversation Not Shortened',
      text: 'compaction failed',
    };
    const settled = mergeLocalEntries(
      hydrateTranscript([{ role: 'user', content: 'hello' }]),
      [failure],
      [],
    );

    expect(settled.map((entry) => entry.text)).toEqual([
      'hello',
      'compaction failed',
    ]);

    const grown = mergeLocalEntries(
      hydrateTranscript([
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: [{ type: 'text', text: 'a reply' }] },
      ]),
      [failure],
      settled,
    );

    expect(grown.map((entry) => entry.text)).toEqual([
      'hello',
      'compaction failed',
      'a reply',
    ]);
  });

  it('drops a notice already carried and never duplicates one', () => {
    const carried = notice('extension-notify:1', 0);
    const entries = mergeLocalEntries(
      hydrateTranscript([]),
      [],
      [carried, carried],
    );

    expect(entries).toEqual([carried]);
  });

  it('adopts ids across a notice so rows below it keep their measured height', () => {
    const messages = [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: [{ type: 'text', text: 'first' }] },
    ];
    const previous = mergeLocalEntries(
      hydrateTranscript(messages),
      [],
      [notice('extension-notify:1', 1)],
    );

    const settled = hydrateTranscript(
      [
        ...messages,
        { role: 'assistant', content: [{ type: 'text', text: 'second' }] },
      ],
      previous,
    );

    expect(settled.map((entry) => entry.id)).toEqual([
      'user-0',
      'assistant-1',
      'assistant-0',
    ]);
  });
});

describe('parseSkillBlock', () => {
  it('rejects ordinary user text and malformed envelopes', () => {
    expect(parseSkillBlock('Use the review skill')).toBeUndefined();
    expect(
      parseSkillBlock('<skill name="review">missing location</skill>'),
    ).toBeUndefined();
  });
});

describe('tool detail formatting', () => {
  it('keeps complete pretty-printed arguments beyond the former limit', () => {
    const args = {
      path: '/tmp/long-result',
      payload: `${'a'.repeat(4_100)}ARGUMENT_TAIL_SENTINEL`,
    };
    const expected = JSON.stringify(args, null, 2);

    expect(toolArgumentsText(args)).toBe(expected);
    expect(toolArgumentsText(args).endsWith('\n…')).toBe(false);
  });

  it('preserves result boundaries, Unicode, and Pi-supplied ellipses exactly', () => {
    const atFormerLimit = 'a'.repeat(4_000);
    const acrossFormerLimit = `${'a'.repeat(3_999)}😀RESULT_TAIL_SENTINEL`;
    const piEllipsis = `${'b'.repeat(4_100)}\n…`;

    expect(toolResultText(atFormerLimit)).toBe(atFormerLimit);
    expect(toolResultText(acrossFormerLimit)).toBe(acrossFormerLimit);
    expect(toolResultText(piEllipsis)).toBe(piEllipsis);
  });
});

describe('toolSummary', () => {
  it('prefers a recognizable path', () => {
    expect(toolSummary({ path: 'src/main.ts' })).toBe('src/main.ts');
  });
});

describe('messageFailure', () => {
  it('reports only errored assistant turns as failures', () => {
    expect(
      messageFailure({
        role: 'assistant',
        stopReason: 'error',
        errorMessage: '402: out of credits',
      }),
    ).toEqual({
      kind: 'credit',
      label: 'Reply Failed',
      message:
        'The account has no available credit for this request. Add credit or choose another model, then try again.',
    });
    expect(messageFailure({ role: 'user', content: 'hello' })).toBeUndefined();
    expect(
      messageFailure({
        role: 'assistant',
        stopReason: 'aborted',
        errorMessage: 'Aborted',
      }),
    ).toBeUndefined();
    expect(messageFailure(undefined)).toBeUndefined();
  });
});
