import { marked, type Tokens } from 'marked';

import type { Span } from './highlights';

type Block =
  | { kind: 'markdown'; text: string }
  | { kind: 'heading'; text: string; level: number }
  | {
      kind: 'table';
      text: string;
      rows: string[][];
      align: Tokens.Table['align'];
    }
  | {
      kind: 'list';
      rows: {
        text: string;
        display?: string;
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
    // Keep quotes, code and interleaved nested blocks on Kit's intact path.
    if (depth > 16) return false;
    for (const [index, item] of token.items.entries()) {
      if (rows.length >= MAX_ROWS) return false;
      const sourceMarker = /^ {0,3}([*+-]|\d{1,9}[.)])(?:[ \t]|$)/.exec(
        item.raw,
      )?.[1];
      if (!sourceMarker) return false;
      // HTML <ol> numbers from its start, not subsequent source markers.
      const marker = token.ordered
        ? `${(typeof token.start === 'number' ? token.start : 1) + index}.`
        : sourceMarker;
      const paragraphs: string[] = [];
      const nested: Tokens.List[] = [];
      for (const child of item.tokens) {
        if (child.type === 'checkbox' || child.type === 'space') continue;
        if (child.type === 'list') {
          nested.push(child as Tokens.List);
        } else if (
          (child.type === 'text' || child.type === 'paragraph') &&
          nested.length === 0
        ) {
          let raw = child.raw;
          const first = (child as Tokens.Paragraph | Tokens.Text).tokens?.[0];
          // Marked nests the disabled checkbox inside a loose paragraph but
          // emits it beside tight text. Never expose a second literal checkbox.
          if (
            item.task &&
            paragraphs.length === 0 &&
            first?.type === 'checkbox'
          ) {
            if (!raw.startsWith(first.raw)) return false;
            raw = raw.slice(first.raw.length);
          }
          paragraphs.push(trimBlankLines(raw));
        } else {
          return false;
        }
      }
      const text = paragraphs.join('\n\n');
      if (!text) return false;
      // Native rows reuse this source as their accessibility label, so escaping
      // block markers would leak backslashes there. Keep those lists intact.
      const parts = marked.lexer(text, { gfm: true, breaks: true });
      if (
        !parts.every(
          (part) => part.type === 'paragraph' || part.type === 'space',
        )
      )
        return false;
      const display = parts
        .map((part) => {
          if (part.type !== 'paragraph') return part.raw;
          const paragraph = part as Tokens.Paragraph;
          if (
            !paragraph.raw.startsWith(paragraph.text) ||
            paragraph.tokens.map((inline) => inline.raw).join('') !==
              paragraph.text
          )
            return part.raw;
          return (
            paragraph.tokens
              .map((inline) =>
                inline.type === 'br' && inline.raw === '\n'
                  ? '  \n'
                  : inline.raw,
              )
              .join('') + paragraph.raw.slice(paragraph.text.length)
          );
        })
        .join('');
      rows.push({
        text,
        ...(display !== text ? { display } : {}),
        ...(item.task ? { checked: item.checked === true } : {}),
        depth,
        marker,
      });
      for (const child of nested) if (!append(child, depth + 1)) return false;
    }
    return true;
  }
  return append(list, 0) && rows.length > 0 ? rows : undefined;
}

// Each independent selection participant is a complete Markdown document.
// Keep block-like cells and link/image markup in Kit's original table path.
function inlineCell({ text, tokens }: Tokens.TableCell): boolean {
  if (!text) return true;
  if (
    text.length > 8192 ||
    tokens.some((token) => token.type === 'link' || token.type === 'image')
  )
    return false;
  const parts = marked.lexer(text, { gfm: true, breaks: true });
  // Raw HTML remains inert: the view disables HTML and image sources.
  return (
    parts.length === 1 &&
    (parts[0]?.type === 'paragraph' || parts[0]?.type === 'html')
  );
}

function hasBlocks(source: string): boolean {
  return (
    source.length <= 128 * 1024 &&
    /^(?: {0,3}(?:#{1,6}(?:\s|$)|`{3,}|~{3,}|[*+-](?:[ \t]|$)|\d{1,9}[.)](?:[ \t]|$)|(?:=+|-+)[ \t]*$)| {4}\S|\t\S| {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\||$))/m.test(
      source,
    )
  );
}

function blocksFor(
  source: string,
  sealed?: (end: number, count: number) => void,
  tableSpan?: (end: number, count: number) => void,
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
      } else if (token.type === 'table' && !references) {
        const table = token as Tokens.Table;
        // Keep the exact source for fallback. Kit confines selection inside
        // a table cell, so project independent, inline Markdown fragments.
        if (
          table.header.length <= 64 &&
          table.rows.length <= MAX_ROWS &&
          (table.rows.length + 1) * table.header.length <= 512 &&
          table.header.every(inlineCell) &&
          table.rows.every((row) => row.every(inlineCell))
        ) {
          block = {
            kind: 'table',
            text: trimBlankLines(original(position, end)),
            rows: [table.header, ...table.rows].map((row) =>
              row.map((cell) => cell.text),
            ),
            align: table.align,
          };
        }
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
        // A table is not sealed at EOF. Keep its original source boundary
        // before any line ending so the next delta can finish the row.
        if (block.kind === 'table') {
          const boundary = token.raw.endsWith('\n') ? end - 1 : end;
          tableSpan?.(offsets?.[boundary] ?? boundary, blocks.length);
        }
        // Seal the lexer's exact raw span: a single trailing newline belongs
        // to the fence, while a separate blank-line token stays in the suffix.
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
