import { render } from 'pele';

import diagramOptions from '../src/lib/diagram-options';

type Variables = Record<string, string>;
type Theme = 'light' | 'dark';
type Budget = { remaining: number };

const MAX_ELEMENTS = 100_000;
const MAX_DIMENSION = 65_536;
const tags = new Set([
  'svg',
  'g',
  'defs',
  'path',
  'rect',
  'circle',
  'ellipse',
  'line',
  'polyline',
  'polygon',
  'text',
  'tspan',
  'title',
  'desc',
  'marker',
  'clipPath',
  'mask',
  'linearGradient',
  'radialGradient',
  'stop',
  'use',
]);
const properties = new Set([
  'fill',
  'fill-opacity',
  'fill-rule',
  'stroke',
  'stroke-width',
  'stroke-opacity',
  'stroke-dasharray',
  'stroke-dashoffset',
  'stroke-linecap',
  'stroke-linejoin',
  'stroke-miterlimit',
  'opacity',
  'color',
  'font',
  'font-size',
  'font-family',
  'font-weight',
  'font-style',
  'font-variant',
  'letter-spacing',
  'word-spacing',
  'text-anchor',
  'text-decoration',
  'text-transform',
  'dominant-baseline',
  'alignment-baseline',
  'direction',
  'visibility',
  'display',
  'rx',
  'ry',
  'marker-start',
  'marker-mid',
  'marker-end',
  'clip-path',
  'clip-rule',
  'mask',
  'stop-color',
  'stop-opacity',
  'paint-order',
  'vector-effect',
]);
const attributes = new Set([
  ...properties,
  'id',
  'class',
  'style',
  'xmlns',
  'xmlns:xlink',
  'href',
  'xlink:href',
  'x',
  'y',
  'x1',
  'y1',
  'x2',
  'y2',
  'cx',
  'cy',
  'r',
  'dx',
  'dy',
  'd',
  'points',
  'width',
  'height',
  'viewBox',
  'preserveAspectRatio',
  'transform',
  'role',
  'markerWidth',
  'markerHeight',
  'markerUnits',
  'refX',
  'refY',
  'orient',
  'clipPathUnits',
  'maskUnits',
  'maskContentUnits',
  'gradientUnits',
  'gradientTransform',
  'spreadMethod',
  'offset',
  'fx',
  'fy',
  'fr',
  'textLength',
  'lengthAdjust',
  'xml:space',
]);

function themeVariables(theme: Theme): Variables {
  // Keep these aligned with the diagram tokens in src/styles.css.
  const [bg, fg, muted, surface, sunk, accent, link, danger] =
    theme === 'light'
      ? [
          '#fcfcfc',
          '#5c6166',
          '#6e757f',
          '#f8f9fa',
          '#ebeef0',
          '#f29718',
          '#22a4e6',
          '#e65050',
        ]
      : [
          '#10141c',
          '#bfbdb6',
          '#6c7380',
          '#0d1017',
          '#080b11',
          '#e6b450',
          '#59c2ff',
          '#d95757',
        ];
  return {
    '--pele-bg': bg!,
    '--pele-fg': fg!,
    '--pele-muted': muted!,
    '--pele-line': fg!,
    '--pele-surface': surface!,
    '--pele-surface-alt': sunk!,
    '--pele-border': muted!,
    '--pele-accent': accent!,
    '--pele-critical': danger!,
    '--pele-error': danger!,
    '--pele-series-1': link!,
    '--pele-series-2': accent!,
    '--pele-series-3': danger!,
    '--pele-series-4': muted!,
    '--pele-series-5': `color-mix(in srgb, ${link} 65%, ${accent})`,
    '--pele-series-6': `color-mix(in srgb, ${danger} 65%, ${link})`,
    '--pele-series-7': `color-mix(in srgb, ${accent} 65%, ${fg})`,
    '--pele-series-8': fg!,
    '--pele-font': 'TauInter',
  };
}

function fail(): never {
  throw new Error('Unsupported diagram output');
}

function split(value: string, separator: string): string[] {
  let depth = 0;
  let start = 0;
  const result: string[] = [];
  for (let i = 0; i < value.length; i += 1) {
    if (value[i] === '(') depth += 1;
    if (value[i] === ')') depth -= 1;
    if (depth < 0 || depth > 32) fail();
    if (value[i] === separator && depth === 0) {
      result.push(value.slice(start, i).trim());
      start = i + 1;
    }
  }
  if (depth !== 0) fail();
  result.push(value.slice(start).trim());
  return result;
}

function color(value: string): number[] {
  const named: Record<string, string> = {
    white: '#ffffff',
    black: '#000000',
    transparent: '#00000000',
  };
  value = named[value.toLowerCase()] ?? value;
  if (/^#[\da-f]{3,4}$/i.test(value))
    value = '#' + [...value.slice(1)].map((c) => c + c).join('');
  if (/^#[\da-f]{6}(?:[\da-f]{2})?$/i.test(value)) {
    return [1, 3, 5]
      .map((i) => parseInt(value.slice(i, i + 2), 16) / 255)
      .concat(value.length === 9 ? parseInt(value.slice(7, 9), 16) / 255 : 1);
  }
  const rgb = /^rgba?\(([^()]*)\)$/i.exec(value);
  if (!rgb) return fail();
  const parts = rgb[1]!.trim().split(/[\s,/]+/);
  if (parts.length < 3 || parts.length > 4) fail();
  return [0, 1, 2, 3].map((i) => {
    const part = parts[i] ?? '1';
    const n =
      Number(part.replace(/%$/, '')) /
      (part.endsWith('%') ? 100 : i < 3 ? 255 : 1);
    if (!Number.isFinite(n) || n < 0 || n > 1) fail();
    return n;
  });
}

function mix(body: string): string {
  const parts = split(body, ',');
  if (parts.length !== 3 || parts[0] !== 'in srgb') return fail();
  const stops = parts.slice(1).map((part) => {
    const match = /^(.*?)\s+([\d.]+)%$/.exec(part);
    return {
      color: color(match ? match[1]! : part),
      weight: match ? Number(match[2]) / 100 : undefined,
    };
  });
  const a = stops[0]!;
  const b = stops[1]!;
  const wa = a.weight ?? (b.weight === undefined ? 0.5 : 1 - b.weight);
  const wb = b.weight ?? 1 - wa;
  if (wa < 0 || wb < 0 || wa > 1 || wb > 1 || wa + wb <= 0) return fail();
  const alpha = (a.color[3]! * wa + b.color[3]! * wb) / (wa + wb);
  const channels = [0, 1, 2].map((i) =>
    Math.round(
      alpha === 0
        ? 0
        : ((a.color[i]! * a.color[3]! * wa + b.color[i]! * b.color[3]! * wb) /
            ((wa + wb) * alpha)) *
            255,
    ),
  );
  return `rgba(${channels.join(',')},${Number((alpha * Math.min(1, wa + wb)).toFixed(5))})`;
}

function resolve(
  value: string,
  variables: Variables,
  budget: Budget,
  depth = 0,
): string {
  budget.remaining -= value.length;
  if (depth > 32 || budget.remaining < 0) return fail();
  return /\b(var|color-mix)\(/.test(value)
    ? resolveFunctions(value, variables, budget, depth)
    : value;
}

function resolveFunctions(
  value: string,
  variables: Variables,
  budget: Budget,
  depth: number,
): string {
  const pattern = /\b(var|color-mix)\(/g;
  let result = '';
  let start = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(value))) {
    let nesting = 1;
    let end = pattern.lastIndex;
    for (; end < value.length && nesting; end += 1) {
      if (value[end] === '(') nesting += 1;
      if (value[end] === ')') nesting -= 1;
    }
    if (nesting) return fail();
    const body = value.slice(pattern.lastIndex, end - 1);
    let replacement: string;
    if (match[1] === 'var') {
      const [name, ...fallback] = split(body, ',');
      if (!name || !/^--[\w-]+$/.test(name)) return fail();
      const selected =
        variables[name] ?? (fallback.length ? fallback.join(',') : undefined);
      if (selected === undefined) return fail();
      replacement = resolve(selected, variables, budget, depth + 1);
    } else replacement = mix(resolve(body, variables, budget, depth + 1));
    result += value.slice(start, match.index) + replacement;
    if (result.length > diagramOptions.outputLimit) fail();
    start = end;
    pattern.lastIndex = end;
  }
  return result + value.slice(start);
}

function decode(value: string): string {
  return value.replace(
    /&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos);/gi,
    (_, entity: string) => {
      const entities: Record<string, string> = {
        amp: '&',
        lt: '<',
        gt: '>',
        quot: '"',
        apos: "'",
      };
      if (!entity.startsWith('#')) return entities[entity.toLowerCase()]!;
      const code =
        entity[1]?.toLowerCase() === 'x'
          ? parseInt(entity.slice(2), 16)
          : Number(entity.slice(1));
      if (code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff))
        return fail();
      return String.fromCodePoint(code);
    },
  );
}

function escape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function safeValue(value: string): void {
  // CSS escapes/comments and XML base indirection are unnecessary in Pele output.
  if (
    /\\|\/\*|@|!important/i.test(value) ||
    Array.from(value).some((c) => c.charCodeAt(0) < 32 && !'\t\r\n'.includes(c))
  )
    fail();
  const rest = value.replace(/url\(\s*["']?#[\w:.-]+["']?\s*\)/gi, '');
  if (/url\s*\(|(?:https?|file|data|javascript):/i.test(rest)) fail();
}

function normalize(svg: string, theme: Theme): string {
  const themeVars = themeVariables(theme);
  const budget = { remaining: diagramOptions.outputLimit * 4 };
  const stack: { name: string; variables: Variables }[] = [];
  const output: string[] = [];
  const token = /<\/?[A-Za-z][\w:-]*(?:"[^"]*"|'[^']*'|[^'">])*>/g;
  let cursor = 0;
  let count = 0;
  let roots = 0;
  let match: RegExpExecArray | null;
  while ((match = token.exec(svg))) {
    const text = svg.slice(cursor, match.index);
    if (text.includes('<') || (!stack.length && text.trim())) fail();
    output.push(text); // Never rewrite escaped label text or accessibility descriptions.
    cursor = token.lastIndex;
    const raw = match[0];
    const name = /^<\/?([\w:-]+)/.exec(raw)![1]!;
    if (!tags.has(name) || ++count > MAX_ELEMENTS) fail();
    if (raw.startsWith('</')) {
      if (raw !== `</${name}>` || stack.pop()?.name !== name) fail();
      output.push(raw);
      continue;
    }
    if (!stack.length && (name !== 'svg' || ++roots !== 1)) fail();
    const attrs: [string, string][] = [];
    const attributePattern = /\s+([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/gy;
    let index = name.length + 1;
    while (index < raw.length) {
      attributePattern.lastIndex = index;
      const attr = attributePattern.exec(raw);
      if (!attr) break;
      const key = attr[1]!;
      if (
        (!attributes.has(key) && !/^(?:data|aria)-[\w-]+$/.test(key)) ||
        attrs.some(([a]) => a === key)
      )
        fail();
      attrs.push([key, decode(attr[2] ?? attr[3] ?? '')]);
      index = attributePattern.lastIndex;
    }
    if (!/^\s*\/?\s*>$/.test(raw.slice(index))) fail();
    const variables = { ...(stack.at(-1)?.variables ?? themeVars) };
    const declarations: [string, string][] = [];
    for (const [key, value] of attrs) {
      if (key !== 'style') continue;
      for (const declaration of split(value, ';')) {
        if (!declaration) continue;
        const colon = declaration.indexOf(':');
        if (colon < 1) fail();
        const property = declaration.slice(0, colon).trim();
        const content = declaration.slice(colon + 1).trim();
        if (/^--[\w-]+$/.test(property))
          variables[property] = themeVars[property] ?? content;
        else if (properties.has(property))
          declarations.push([property, content]);
        else if (!['max-width', 'height'].includes(property)) fail();
      }
    }
    const normalizeValue = (value: string): string => {
      const resolved = resolve(value, variables, budget)
        .replace(/\bInter Variable\b/g, 'TauInter')
        .replace(/\bcontext-stroke\b/gi, themeVars['--pele-line']!)
        .replace(/\bcontext-fill\b/gi, themeVars['--pele-fg']!);
      safeValue(resolved);
      return resolved;
    };
    const result: [string, string][] = [];
    for (const [key, value] of attrs) {
      if (key === 'style') continue;
      if (
        (key === 'href' || key === 'xlink:href') &&
        !/^#[\w:.-]+$/.test(value)
      )
        fail();
      if (key === 'xmlns' && value !== 'http://www.w3.org/2000/svg') fail();
      if (key === 'xmlns:xlink' && value !== 'http://www.w3.org/1999/xlink')
        fail();
      if (key === 'viewBox') {
        const bounds = value
          .trim()
          .split(/[\s,]+/)
          .map(Number);
        if (
          bounds.length !== 4 ||
          bounds.some((n) => !Number.isFinite(n)) ||
          bounds.slice(2).some((n) => n <= 0 || n > MAX_DIMENSION)
        )
          fail();
      }
      if (
        name === 'svg' &&
        ['width', 'height'].includes(key) &&
        (!Number.isFinite(Number(value)) ||
          Number(value) <= 0 ||
          Number(value) > MAX_DIMENSION)
      )
        fail();
      result.push([key, properties.has(key) ? normalizeValue(value) : value]);
    }
    // usvg takes corner radii from the rect's geometry, not its CSS.
    if (name === 'rect') {
      for (const key of ['rx', 'ry']) {
        const i = declarations.findIndex(([prop]) => prop === key);
        if (i === -1) continue;
        const value = normalizeValue(declarations.splice(i, 1)[0]![1]);
        const attr = result.find(([prop]) => prop === key);
        if (attr) attr[1] = value;
        else result.push([key, value]);
      }
    }
    const style = declarations
      .map(([key, value]) => `${key}:${normalizeValue(value)}`)
      .join(';');
    if (style) result.push(['style', style]);
    output.push(
      `<${name}${result.map(([key, value]) => ` ${key}="${escape(value)}"`).join('')}${raw.endsWith('/>') ? '/>' : '>'}`,
    );
    if (!raw.endsWith('/>')) {
      if (stack.length >= 128) fail();
      stack.push({ name, variables });
    }
  }
  if (stack.length || roots !== 1 || svg.slice(cursor).trim()) fail();
  const result = output.join('');
  if (result.length > diagramOptions.outputLimit) fail();
  return result;
}

/** Invalid or unsupported output leaves the original Mermaid source readable. */
export default function renderDiagram(
  source: string,
): { light: string; dark: string } | undefined {
  if (!source.trim() || source.length > diagramOptions.limit) return undefined;
  try {
    const { svg } = render(source, diagramOptions);
    if (svg.length > diagramOptions.outputLimit) return undefined;
    return { light: normalize(svg, 'light'), dark: normalize(svg, 'dark') };
  } catch {
    // Parser diagnostics may contain user content.
    return undefined;
  }
}
