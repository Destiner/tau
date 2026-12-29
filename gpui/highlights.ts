import { codeToTokens, isSupportedLanguage } from '@pierre/highlights';

import resolveLanguage from '../src/lib/highlight-language';
import matchedThemes from '../src/lib/highlight-theme';

type Span = {
  start: number;
  end: number;
  light: number;
  dark: number;
  italic?: boolean;
  bold?: boolean;
};

const maxLength = 20_000;
const maxSpans = 4_096;
const prefix = '--tau-code-';

// Composite translucent syntax over the code surface, not the theme's editor background.
const backgrounds = { light: 0xebeef0, dark: 0x080b11 };

function color(value: string, background: number): number | undefined {
  if (!/^#[\da-f]{6}(?:[\da-f]{2})?$/i.test(value)) return undefined;
  const rgb = Number.parseInt(value.slice(1, 7), 16);
  if (value.length === 7) return rgb;
  const alpha = Number.parseInt(value.slice(7), 16) / 255;
  let blended = 0;
  for (const shift of [16, 8, 0]) {
    const foreground = (rgb >>> shift) & 255;
    const behind = (background >>> shift) & 255;
    blended |= Math.round(foreground * alpha + behind * (1 - alpha)) << shift;
  }
  return blended;
}

// -1 marks a surrogate-pair interior: Rust ranges must end on UTF-8 boundaries.
function byteOffsets(source: string): Int32Array | undefined {
  const offsets = new Int32Array(source.length + 1).fill(-1);
  let bytes = 0;
  for (let index = 0; index < source.length; index++) {
    offsets[index] = bytes;
    const unit = source.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = source.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return undefined;
      index++;
      bytes += 4;
    } else {
      if (unit >= 0xdc00 && unit <= 0xdfff) return undefined;
      bytes += unit < 0x80 ? 1 : unit < 0x800 ? 2 : 3;
    }
  }
  offsets[source.length] = bytes;
  return offsets;
}

function highlights(text: string, language: string): Span[] | undefined {
  if (text.length > maxLength || text.includes('\0')) return undefined;
  const resolved = resolveLanguage(language);
  if (!resolved || !isSupportedLanguage(resolved.language)) return undefined;
  const offsets = byteOffsets(text);
  if (!offsets) return undefined;

  try {
    const result = codeToTokens(text, {
      lang: resolved.language,
      themes: matchedThemes,
      defaultColor: false,
      cssVariablePrefix: prefix,
      tokenizeMaxLineLength: maxLength,
    });
    const lines = text.split('\n');
    if (lines.length !== result.tokens.length) return undefined;
    const spans: Span[] = [];
    let tokenCount = 0;
    let lineStart = 0;

    function append(
      start: number,
      end: number,
      style: Record<string, string> = {},
    ): boolean {
      if (offsets![start]! < 0 || offsets![end]! < 0) return false;
      if (start === end) return true;
      const light = color(
        style[`${prefix}light`] ??
          matchedThemes.light.style['editor.foreground'],
        backgrounds.light,
      );
      const dark = color(
        style[`${prefix}dark`] ?? matchedThemes.dark.style['editor.foreground'],
        backgrounds.dark,
      );
      if (light === undefined || dark === undefined) return false;
      const italic = style[`${prefix}light-font-style`] === 'italic';
      const bold = Number(style[`${prefix}light-font-weight`] ?? 400) >= 600;
      // The wire format shares font flags between themes; never misrepresent one.
      if (
        italic !== (style[`${prefix}dark-font-style`] === 'italic') ||
        bold !== Number(style[`${prefix}dark-font-weight`] ?? 400) >= 600
      )
        return false;
      const previous = spans.at(-1);
      if (
        previous &&
        previous.end === offsets![start] &&
        previous.light === light &&
        previous.dark === dark &&
        !!previous.italic === italic &&
        !!previous.bold === bold
      ) {
        previous.end = offsets![end]!;
      } else {
        if (spans.length >= maxSpans) return false;
        spans.push({
          start: offsets![start]!,
          end: offsets![end]!,
          light,
          dark,
          ...(italic ? { italic: true } : {}),
          ...(bold ? { bold: true } : {}),
        });
      }
      return true;
    }

    for (let index = 0; index < lines.length; index++) {
      const end = lineStart + lines[index]!.length;
      let cursor = lineStart;
      for (const token of result.tokens[index]!) {
        if (++tokenCount > maxLength) return undefined;
        const tokenEnd = token.offset + token.content.length;
        if (
          !Number.isInteger(token.offset) ||
          token.offset < cursor ||
          tokenEnd > end ||
          text.slice(token.offset, tokenEnd) !== token.content ||
          !append(cursor, token.offset) ||
          !append(token.offset, tokenEnd, token.htmlStyle)
        )
          return undefined;
        cursor = tokenEnd;
      }
      // Preserve original CRLFs, omitted tokens and newlines with the default foreground.
      lineStart = end + (index < lines.length - 1 ? 1 : 0);
      if (!append(cursor, lineStart)) return undefined;
    }
    return spans;
  } catch {
    // Highlighting is cosmetic; unsupported or invalid output stays plain text.
    return undefined;
  }
}

export { type Span, highlights };
