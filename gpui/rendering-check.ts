import assert from 'node:assert/strict';

import {
  diagramCapabilities,
  diagramFence,
  unsafeDiagram,
} from '../src/dev/diagram-fixtures';

import { blocksFor, hasBlocks, type Block } from './blocks';
import renderDiagram from './diagram';
import { highlights, type Span } from './highlights';

function blocks(source: string): Block[] {
  const result = blocksFor(source);
  assert(result, 'Markdown should produce renderable blocks');
  return result;
}

function code(source: string): Extract<Block, { kind: 'code' }> {
  const result = blocks(source);
  assert.equal(result.length, 1);
  const block = result[0]!;
  assert.equal(block.kind, 'code');
  assert(block.kind === 'code');
  return block;
}

function markdownChecks(): void {
  const result = blocks(
    '# Overview\n\nA **bold** and *italic* paragraph with `inline()` and [a link](https://example.invalid).\n\n## Tasks\n\n- [ ] Pending\n- [x] Finished\n\n```ts\nconst answer = 42;\n```\n\nLast paragraph.',
  );
  assert.deepEqual(
    result.map((block) => block.kind),
    ['heading', 'markdown', 'heading', 'list', 'code', 'markdown'],
  );
  assert.deepEqual(result[0], {
    kind: 'heading',
    text: '# Overview',
    level: 1,
  });
  assert.deepEqual(result[2], { kind: 'heading', text: '## Tasks', level: 2 });
  const paragraph = result[1]!;
  assert(paragraph.kind === 'markdown');
  for (const inline of ['**bold**', '*italic*', '`inline()`', '[a link]'])
    assert(
      paragraph.text.includes(inline),
      `Preserve inline Markdown: ${inline}`,
    );
  assert.equal(result[5]!.kind, 'markdown');
  const last = result[5]!;
  assert(last.kind === 'markdown');
  assert.equal(last.text.trim(), 'Last paragraph.');

  const nested = blocks(
    '- [ ] Pending\n  - [x] Nested done\n  - Plain nested\n- [X] Finished\n- Plain sibling',
  );
  assert.equal(
    nested.length,
    1,
    'Adjacent task and ordinary items stay together',
  );
  const list = nested[0]!;
  assert(list.kind === 'list');
  assert.deepEqual(
    list.rows.map(({ text, checked }) => ({ text, checked })),
    [
      { text: 'Pending', checked: false },
      { text: 'Nested done', checked: true },
      { text: 'Plain nested', checked: undefined },
      { text: 'Finished', checked: true },
      { text: 'Plain sibling', checked: undefined },
    ],
  );
  const depths = list.rows.map((row) => row.depth);
  assert.equal(depths[0], depths[3]);
  assert.equal(depths[0], depths[4]);
  assert.equal(depths[1], depths[2]);
  assert(depths[1]! > depths[0]!, 'Nested rows retain indentation');
  for (const row of list.rows) {
    assert(Number.isInteger(row.depth) && row.depth >= 0);
    assert(row.marker.length > 0, 'Every list row has a visible marker');
  }

  const ordered = blocks('1. [x] First\n2. Second');
  assert.equal(ordered.length, 1);
  const numbered = ordered[0]!;
  assert(numbered.kind === 'list');
  assert.deepEqual(
    numbered.rows.map((row) => row.text),
    ['First', 'Second'],
  );
  assert.notEqual(numbered.rows[0]!.marker, numbered.rows[1]!.marker);

  for (const level of [1, 2, 3, 4, 5, 6]) {
    assert.deepEqual(blocks(`${'#'.repeat(level)} Heading`), [
      { kind: 'heading', text: `${'#'.repeat(level)} Heading`, level },
    ]);
  }

  // Block-like inline labels must not be reparsed as standalone headings/lists.
  // Keep the intact native list until display source and aria labels can differ.
  for (const label of ['# Release', '## Release', '1. Release', '- Release'])
    assert.equal(blocksFor(`- [ ] ${label}`), undefined);
  const inline =
    '**Release** *soon* with `code` and [docs](https://example.invalid)';
  const inlineList = blocks(`- [ ] ${inline}`)[0]!;
  assert(inlineList.kind === 'list');
  assert.equal(
    inlineList.rows[0]!.text,
    inline,
    'Ordinary inline syntax is untouched',
  );

  const fence = '```mermaid\nflowchart LR\nA --> B\n```';
  const references =
    '[docs][ref] and ![image][ref]\n\n[ref]: https://example.invalid';
  for (const newline of ['\n', '\r\n']) {
    const source = `${fence}\n\n${references}\n\n${fence}`.replaceAll(
      '\n',
      newline,
    );
    const sealed: number[] = [];
    const result = blocksFor(source, (end) => sealed.push(end));
    assert(result);
    assert.deepEqual(
      result.map((block) => block.kind),
      ['code', 'markdown', 'code'],
    );
    assert.deepEqual(
      result[1],
      {
        kind: 'markdown',
        text: references.replaceAll('\n', newline),
      },
      'Reference prose, images and definitions remain together and unmodified',
    );
    assert.deepEqual(
      sealed,
      [],
      'Reference-bearing prose cannot seal before future definitions',
    );
    for (const index of [0, 2]) {
      const diagram: Block = result[index]!;
      assert(diagram.kind === 'code' && diagram.closed);
      assert.equal(diagram.language, 'mermaid');
    }
  }
  assert.equal(blocksFor(`# Heading\n\n${references}`), undefined);
  assert.equal(
    blocksFor(`${references}\n\n\`\`\`mermaid\nflowchart LR`),
    undefined,
  );
  assert.equal(
    blocksFor(`${references}\n\n${fence}\n\n[ref]`),
    undefined,
    'Do not split reference-bearing prose around an interior fence',
  );
  const quoted = '> [ref]: https://example.invalid\n\n[ref]';
  assert.deepEqual(
    blocks(`${quoted}\n\n${fence}`)[0],
    {
      kind: 'markdown',
      text: quoted,
    },
    'Nested definitions stay with their references',
  );
  assert.equal(
    blocksFor(`${references}\n\n${fence}\n${'x'.repeat(128 * 1024)}`),
    undefined,
  );
  assert.equal(blocksFor(`${fence}\n\n`.repeat(257) + references), undefined);
  const sealed: { end: number; count: number }[] = [];
  const closed = fence.replaceAll('\n', '\r\n');
  const sealedBlocks = blocksFor(`${closed}\r\nAfter`, (end, count) =>
    sealed.push({ end, count }),
  );
  assert(sealedBlocks);
  assert.deepEqual(
    sealed,
    [{ end: (closed + '\r\n').length, count: 1 }],
    'Closed independent fences retain original-source offsets and block counts',
  );

  const wrapped = blocks(
    '## Example\n\nSome `inline` code\nnext line\n\n```js\nlet n = 1;\nn++;\n```',
  );
  assert.deepEqual(wrapped[1], {
    kind: 'markdown',
    text: 'Some `inline` code  \nnext line',
  });
  assert(wrapped[2]?.kind === 'code');
  assert.equal(wrapped[2].text, 'let n = 1;\nn++;');

  const literal =
    '# Not a heading\n- [x] Not a task\n**Not bold**\n```mermaid\nflowchart LR\nA --> B\n```';
  const fenced = code(`\`\`\`\`markdown\n${literal}\n\`\`\`\``);
  assert.equal(fenced.language, 'markdown');
  assert.equal(fenced.text.trimEnd(), literal);
  assert.equal(fenced.closed, true);

  for (const [opening, wrong] of [
    ['```', '~~~'],
    ['````', '```'],
  ]) {
    const partial = code(
      `${opening}ts\nconst value = 1;\n${wrong}\n# Still literal`,
    );
    assert.equal(partial.closed, false, 'Wrong fence cannot complete a stream');
    assert(partial.text.includes(wrong!));
    assert(partial.text.includes('# Still literal'));
    const complete = code(
      `${opening}ts\nconst value = 1;\n${wrong}\n${opening}`,
    );
    assert.equal(complete.closed, true);
    assert(complete.text.includes(wrong!));
  }
  assert.equal(code('~~~js\nlet x = 1;\n~~~').closed, true);

  const streaming = '```ts\nconst value = "🧪';
  const partial = code(streaming);
  assert.equal(partial.closed, false);
  assert.equal(partial.text, 'const value = "🧪');
  assert.equal(code(`${streaming}";\n\`\`\``).closed, true);
  assert.equal(
    partial.closed,
    false,
    'A later parse must not mutate earlier output',
  );
}

function tableAndLooseListChecks(): void {
  for (const source of [
    '| Left | Center | Right |\n| :--- | :---: | ---: |\n| **bold** | `code` | λ🙂 |',
    'Left | Right\n--- | ---:\nA\\|B | <script>not executable</script>',
    '| Single |\n| --- |\n| Cell |',
  ]) {
    for (const newline of ['\n', '\r\n', '\r']) {
      const text = source.replaceAll('\n', newline);
      assert(hasBlocks(text), 'Tables without headings enter the formatter');
      const sealed: number[] = [];
      const rendered = blocksFor(text, (end) => sealed.push(end));
      assert.equal(rendered?.length, 1);
      const [table] = rendered!;
      assert(table?.kind === 'table');
      assert.equal(table.text, text);
      if (source.startsWith('| Left')) {
        assert.deepEqual(table.align, ['left', 'center', 'right']);
        assert.deepEqual(table.rows, [
          ['Left', 'Center', 'Right'],
          ['**bold**', '`code`', 'λ🙂'],
        ]);
      } else if (source.startsWith('Left')) {
        assert.deepEqual(table.rows, [
          ['Left', 'Right'],
          ['A|B', '<script>not executable</script>'],
        ]);
      } else {
        assert.deepEqual(table.rows, [['Single'], ['Cell']]);
      }
      assert.deepEqual(
        sealed,
        [],
        'Table rows can still grow during streaming',
      );
    }
  }
  for (const prefix of ['', '- [x] ']) {
    const source = prefix
      ? `${prefix}First paragraph\n\n  Second **paragraph**.\n\n- [ ] Next`
      : '- First paragraph\n\n  Second **paragraph**.\n\n- Next';
    const result = blocks(source);
    assert.equal(result.length, 1);
    const list = result[0]!;
    assert(list.kind === 'list');
    assert.deepEqual(
      list.rows.map((row) => row.text),
      ['First paragraph\n\nSecond **paragraph**.', 'Next'],
    );
    assert.equal(list.rows[0]!.checked, prefix ? true : undefined);
    assert.equal(list.rows[1]!.checked, prefix ? false : undefined);
  }
  const ordinary = blocks('3. First\n9. Second')[0]!;
  assert(ordinary.kind === 'list');
  assert.deepEqual(
    ordinary.rows.map((row) => row.marker),
    ['3.', '4.'],
  );
  const multiline = blocks('- **First**\n  next\n\n  Third')[0]!;
  assert(multiline.kind === 'list');
  assert.equal(multiline.rows[0]!.text, '**First**\nnext\n\nThird');
  assert.equal(multiline.rows[0]!.display, '**First**  \nnext\n\nThird');
  const codeLines = blocks('- `first\n  next`')[0]!;
  assert(codeLines.kind === 'list');
  assert.equal(
    codeLines.rows[0]!.display,
    undefined,
    'Inline code is never rewritten',
  );
  for (const source of [
    '- Item\n\n  > A nested quote',
    '- Item\n\n  ```js\n  safe()\n  ```',
    '- Item\n  - Nested\n\n  Continuation after nested list',
  ]) {
    assert.equal(
      blocksFor(source),
      undefined,
      'Complex lists retain intact source',
    );
    assert.deepEqual(blocks(`# Heading\n\n${source}`)[1], {
      kind: 'markdown',
      text: source,
    });
  }
  const table = (columns: number, rows: number): string =>
    [
      Array(columns).fill('Column').join(' | '),
      Array(columns).fill('---').join(' | '),
      ...Array.from({ length: rows }, () =>
        Array(columns).fill('Cell').join(' | '),
      ),
    ].join('\n');
  assert.equal(blocksFor(table(65, 1)), undefined, 'Column bound');
  assert.equal(blocksFor(table(8, 64)), undefined, 'Independent view bound');
  for (const cell of [
    '# Heading',
    '> Quote',
    '- Item',
    '---',
    '[URL](https://example.invalid)',
  ]) {
    assert.equal(
      blocksFor('| Name |\n| --- |\n| ' + cell + ' |'),
      undefined,
      'Keep block-like cells and links in the original table',
    );
  }
  assert.equal(blocksFor(table(2, 257)), undefined, 'Row bound');
  assert.equal(
    blocksFor(table(64, 64)),
    undefined,
    'Cell bound includes header',
  );
  const reference =
    '| A | B |\n| --- | --- |\n| [label][ref] | value |\n\n[ref]: https://example.invalid';
  assert.equal(
    blocksFor(reference),
    undefined,
    'References remain document-scoped',
  );
  for (const newline of ['\n', '\r\n', '\r']) {
    const fence = ['```text', 'sealed 🧪', '```'].join(newline);
    const tail = table(2, 1).replaceAll('\n', newline);
    for (const lines of [1, 2, 3]) {
      const separator = newline.repeat(lines);
      const source = `${fence}${separator}${tail}`;
      const sealed: { end: number; count: number }[] = [];
      const result = blocksFor(source, (end, count) =>
        sealed.push({ end, count }),
      );
      assert(result);
      assert.deepEqual(
        result.map((block) => block.kind),
        ['code', 'table'],
      );
      // Marked attaches a single newline to the fence's raw span, but emits
      // multiple newlines as a separate space token. Sealing follows that span.
      const prefix = fence + (lines === 1 ? newline : '');
      assert.deepEqual(sealed, [{ end: prefix.length, count: 1 }]);
      const boundary = sealed[0]!;
      assert.equal(source.slice(0, boundary.end), prefix);
      assert.equal(
        source.slice(boundary.end),
        (lines === 1 ? '' : separator) + tail,
        'The sealed prefix never consumes table source',
      );
      assert.deepEqual(blocksFor(prefix), result.slice(0, boundary.count));
      assert.deepEqual(blocksFor(source.slice(boundary.end)), [
        {
          kind: 'table',
          text: tail,
          align: [null, null],
          rows: [
            ['Column', 'Column'],
            ['Cell', 'Cell'],
          ],
        },
      ]);
      const appended = blocks(`${source}${newline}More | Cells`);
      assert.deepEqual(
        appended.slice(0, boundary.count),
        result.slice(0, boundary.count),
      );
      assert.deepEqual(appended[1], {
        kind: 'table',
        text: `${tail}${newline}More | Cells`,
        align: [null, null],
        rows: [
          ['Column', 'Column'],
          ['Cell', 'Cell'],
          ['More', 'Cells'],
        ],
      });
    }
  }
  assert.equal(blocksFor('| Incomplete |\n| :'), undefined);
}

function validSpans(text: string, spans: Span[]): void {
  const boundaries = new Set([0]);
  let bytes = 0;
  for (const character of text) {
    bytes += Buffer.byteLength(character);
    boundaries.add(bytes);
  }
  let previousEnd = 0;
  for (const span of spans) {
    assert(Number.isInteger(span.start) && Number.isInteger(span.end));
    assert(span.start >= previousEnd && span.end > span.start);
    assert(
      boundaries.has(span.start) && boundaries.has(span.end),
      'UTF-8 boundaries',
    );
    for (const color of [span.light, span.dark])
      assert(Number.isInteger(color) && color >= 0 && color <= 0xffff_ffff);
    for (const style of [span.italic, span.bold])
      assert(style === undefined || typeof style === 'boolean');
    previousEnd = span.end;
  }
}

function highlightChecks(): void {
  const source = 'const café = "🧪日本語";\nconst next = 42; // comment';
  const spans = highlights(source, 'typescript');
  assert(spans?.length, 'Known code has syntax highlighting');
  validSpans(source, spans);
  assert(
    spans.some((span) => span.light !== span.dark),
    'Both themes have colors',
  );
  for (const theme of ['light', 'dark'] as const)
    assert(
      new Set(spans.map((span) => span[theme])).size > 1,
      `${theme} syntax colors`,
    );

  const second = Buffer.byteLength(
    source.slice(0, source.indexOf('const next')),
  );
  assert(
    spans.some((span) => span.start <= second && span.end >= second + 5),
    'Keyword after multibyte text uses byte offsets, not UTF-16 offsets',
  );
  const emoji = Buffer.byteLength(source.slice(0, source.indexOf('🧪')));
  assert(
    spans.some((span) => span.start <= emoji && span.end >= emoji + 4),
    'Multibyte string content remains highlighted',
  );
  const alias = highlights(source, 'ts');
  assert(alias?.length, 'Language aliases work');
  validSpans(source, alias);
  assert.equal(highlights(source, 'tau-unknown-language'), undefined);
  assert.equal(highlights(source, ''), undefined);
  assert.equal(highlights('const x = "\0";', 'ts'), undefined);
  assert.equal(highlights('const x = "\ud800";', 'ts'), undefined);
  assert.equal(highlights('x'.repeat(20_001), 'ts'), undefined);
  const crlf = 'const first = "é";\r\nconst second = "🧪";';
  const windows = highlights(crlf, 'ts');
  assert(windows?.length, 'CRLF code remains highlightable');
  validSpans(crlf, windows);
}

function svgText(svg: string): string {
  return svg
    .replace(/<[^>]*>/g, ' ')
    .replace(/&#x([\da-f]+);/gi, (_, value: string) =>
      String.fromCodePoint(parseInt(value, 16)),
    )
    .replace(/&#(\d+);/g, (_, value: string) =>
      String.fromCodePoint(Number(value)),
    )
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')
    .replace(/\s+/g, ' ');
}

function safeSvg(svg: string): void {
  assert.match(svg, /<svg\b/);
  assert.match(svg, /\bviewBox=["'][^"']+["']/);
  assert.doesNotMatch(svg, /<(?:script|foreignObject|iframe|image|a)\b/i);
  assert.doesNotMatch(svg, /<[^>]+\s(?:on\w+|src)\s*=/i);
  assert.doesNotMatch(
    svg,
    /\b(?:href|xlink:href)\s*=\s*["']\s*(?:https?:|\/\/|javascript:|data:|\.\/)/i,
  );
  assert.doesNotMatch(svg, /@import|fonts\.googleapis\.com/i);
}

function diagramChecks(): void {
  assert.equal(diagramCapabilities.length, 10);
  for (const fixture of diagramCapabilities) {
    const result = renderDiagram(fixture.source);
    assert(result, `${fixture.type} renders`);
    assert.notEqual(
      result.light,
      result.dark,
      `${fixture.type} adapts to theme`,
    );
    for (const svg of [result.light, result.dark]) {
      safeSvg(svg);
      for (const label of fixture.labels)
        assert(svgText(svg).includes(label), `${fixture.type}: ${label}`);
    }
    const block = code(diagramFence(fixture.source));
    assert.equal(block.language, 'mermaid');
    assert.equal(block.closed, true);
    assert.equal(block.text.trimEnd(), fixture.source);
    assert.equal(code(`\`\`\`mermaid\n${fixture.source}`).closed, false);
  }

  for (const source of [
    '',
    'not a diagram at all',
    'flowchart LR\nA[unfinished',
    'flowchart LR\nA -->',
    `flowchart LR\n${'A --> B\n'.repeat(1_001)}`,
  ])
    assert.equal(
      renderDiagram(source),
      undefined,
      'Invalid diagrams retain source',
    );

  const from = Array.from({ length: 80 }, (_, i) => `A${i}`).join(' & ');
  const to = Array.from({ length: 80 }, (_, i) => `B${i}`).join(' & ');
  assert.equal(renderDiagram(`flowchart LR\n${from} --> ${to}`), undefined);

  const unsafe = renderDiagram(unsafeDiagram);
  assert(unsafe, 'Unsafe actions are disabled without losing the diagram');
  for (const svg of [unsafe.light, unsafe.dark]) {
    safeSvg(svg);
    assert(svgText(svg).includes('Safe label'));
    assert(svgText(svg).includes('Destination'));
  }
}

markdownChecks();
tableAndLooseListChecks();
highlightChecks();
diagramChecks();
console.log('GPUI rendering checks passed');
