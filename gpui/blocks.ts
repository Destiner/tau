import { marked, type Tokens } from 'marked';

import type { Span } from './highlights';

type Block =
  | { kind: 'markdown'; text: string }
  | { kind: 'heading'; text: string; level: number }
  | {
      kind: 'list';
      rows: {
        text: string;
        checked?: boolean;
        depth: number;
        marker: string;
      }[];
    }
  | {
      kind: 'code';
      language: string;
      text: string;
      closed: boolean;
      highlights?: Span[];
      diagram?: { light: string; dark: string };
    };

const MAX_BLOCKS = 256;
const MAX_ROWS = 256;

// Remove blank lines, not indentation or hard-break spaces in the content.
function trimBlankLines(text: string): string {
  return text
    .replace(/^(?:[ \t]*(?:\r\n|\r|\n))+/, '')
    .replace(/(?:(?:\r\n|\r|\n)[ \t]*)+$/, '');
}

function closedFence(raw: string): boolean {
  const lines = raw.split('\n');
  const opening = /^ {0,3}(`{3,}|~{3,})[^\n]*$/.exec(lines[0] ?? '');
  if (!opening) return false;
  const fence = opening[1]!;
  const closing = new RegExp(`^ {0,3}${fence[0]}{${fence.length},}[ \\t]*$`);
  return lines.slice(1).some((line) => closing.test(line));
}

function listRows(
  list: Tokens.List,
): Extract<Block, { kind: 'list' }>['rows'] | undefined {
  const rows: Extract<Block, { kind: 'list' }>['rows'] = [];
  function append(token: Tokens.List, depth: number): boolean {
    // Paragraphs, quotes and code inside loose lists need Kit's intact layout.
    if (depth > 16 || token.loose) return false;
    for (const item of token.items) {
      if (rows.length >= MAX_ROWS) return false;
      const marker = /^ {0,3}([*+-]|\d{1,9}[.)])(?:[ \t]|$)/.exec(
        item.raw,
      )?.[1];
      if (!marker) return false;
      let text: string | undefined;
      const nested: Tokens.List[] = [];
      for (const child of item.tokens) {
        if (child.type === 'checkbox' || child.type === 'space') continue;
        if (child.type === 'list') {
          nested.push(child as Tokens.List);
        } else if (
          (child.type === 'text' || child.type === 'paragraph') &&
          text === undefined &&
          nested.length === 0
        ) {
          text = trimBlankLines(child.raw);
        } else {
          return false;
        }
      }
      if (text === undefined || !text || /\n[ \t]*\n/.test(text)) return false;
      // Native rows reuse this source as their accessibility label, so escaping
      // block markers would leak backslashes there. Keep those lists intact.
      if (
        !marked
          .lexer(text, { gfm: true, breaks: true })
          .every((part) => part.type === 'paragraph' || part.type === 'space')
      )
        return false;
      rows.push({
        text,
        ...(item.task ? { checked: item.checked === true } : {}),
        depth,
        marker,
      });
      for (const child of nested) if (!append(child, depth + 1)) return false;
    }
    return true;
  }
  return append(list, 0) && rows.some((row) => row.checked !== undefined)
    ? rows
    : undefined;
}

function hasBlocks(source: string): boolean {
  return (
    source.length <= 128 * 1024 &&
    /^(?: {0,3}(?:#{1,6}(?:\s|$)|`{3,}|~{3,}|[*+-](?:[ \t]|$)|\d{1,9}[.)](?:[ \t]|$)|(?:=+|-+)[ \t]*$)| {4}\S|\t\S)/m.test(
      source,
    )
  );
}

function blocksFor(
  source: string,
  sealed?: (end: number, count: number) => void,
): Block[] | undefined {
  if (!hasBlocks(source)) return undefined;
  try {
    const tokens = marked.lexer(source, { gfm: true, breaks: true });
    if (tokens.length > 2048) return undefined;
    const references = Object.keys(tokens.links).length > 0;
    const normalized = source.replace(/\r\n|\r/g, '\n');
    if (references) {
      // Keep all reference-bearing prose and definitions in one fragment.
      // Only peel off independent closed fences at the document edges.
      const independent = (token: Tokens.Generic): boolean =>
        token.type === 'space' ||
        (token.type === 'code' &&
          token.codeBlockStyle !== 'indented' &&
          closedFence(token.raw));
      let first = 0;
      let last = tokens.length;
      let start = 0;
      let end = normalized.length;
      while (
        first < last &&
        independent(tokens[first]!) &&
        normalized.startsWith(tokens[first]!.raw, start)
      ) {
        start += tokens[first++]!.raw.length;
      }
      while (
        last > first &&
        independent(tokens[last - 1]!) &&
        normalized.endsWith(tokens[last - 1]!.raw, end)
      ) {
        end -= tokens[--last]!.raw.length;
      }
      // Definitions do not have lexer tokens; retain their original source too.
      tokens.splice(first, last - first, {
        type: 'paragraph',
        raw: normalized.slice(start, end),
        text: normalized.slice(start, end),
      });
    }
    let offsets: number[] | undefined;
    if (normalized !== source) {
      offsets = [0];
      for (let i = 0; i < source.length; i++) {
        if (source[i] === '\r' && source[i + 1] === '\n') i++;
        offsets.push(i + 1);
      }
    }
    const original = (start: number, end: number): string =>
      source.slice(offsets?.[start] ?? start, offsets?.[end] ?? end);
    const blocks: Block[] = [];
    let position = 0;
    let pendingStart = 0;
    let specialized = false;
    const flush = (end: number): void => {
      const text = trimBlankLines(original(pendingStart, end));
      if (text) blocks.push({ kind: 'markdown', text });
    };

    for (const token of tokens) {
      // Keep raw source spans intact for the native untrusted-source path.
      if (!normalized.startsWith(token.raw, position)) return undefined;
      const end = position + token.raw.length;
      let block: Block | undefined;
      if (token.type === 'heading') {
        block = {
          kind: 'heading',
          text: trimBlankLines(original(position, end)),
          level: (token as Tokens.Heading).depth,
        };
      } else if (token.type === 'code') {
        const code = token as Tokens.Code;
        block = {
          kind: 'code',
          language: code.lang?.trim().split(/\s+/)[0] ?? '',
          text: code.text,
          closed: code.codeBlockStyle !== 'indented' && closedFence(code.raw),
        };
      } else if (token.type === 'paragraph' && !references) {
        // Marked uses breaks:true. Kit joins soft breaks in rich paragraphs.
        // Only promote explicit break tokens, never newlines inside inline code.
        const { text, tokens: parts } = token as Tokens.Paragraph;
        if (
          /[`*_~[]/.test(text) &&
          parts.some((p) => p.type === 'br' && p.raw === '\n') &&
          parts.map((p) => p.raw).join('') === text
        ) {
          block = {
            kind: 'markdown',
            text: parts
              .map((p) => (p.type === 'br' && p.raw === '\n' ? '  \n' : p.raw))
              .join(''),
          };
        }
      } else if (token.type === 'list') {
        const rows = listRows(token as Tokens.List);
        if (rows) block = { kind: 'list', rows };
      }
      if (block) {
        flush(position);
        blocks.push(block);
        // Reference resolution can still change with appended definitions.
        if (block.kind === 'code' && block.closed && !references)
          sealed?.(offsets?.[end] ?? end, blocks.length);
        pendingStart = end;
        specialized = true;
      }
      position = end;
      if (blocks.length > MAX_BLOCKS) return undefined;
    }
    if (position !== normalized.length || !specialized) return undefined;
    flush(position);
    return blocks.length <= MAX_BLOCKS ? blocks : undefined;
  } catch {
    return undefined;
  }
}

export { type Block, blocksFor, hasBlocks };
