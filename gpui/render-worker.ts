import { parentPort } from 'node:worker_threads';

import { blocksFor, type Block } from './blocks';
import type { Span } from './highlights';

type Diagram = { light: string; dark: string };

const budget = 4 * 1024 * 1024;
// A completed fence may precede hundreds of deltas. Cache even parse failures.
const cache = new Map<
  string,
  { diagram?: Diagram; highlights?: Span[]; size: number }
>();
let retained = 0;

async function decorate(
  block: Extract<Block, { kind: 'code' }>,
  remaining: number,
): Promise<number> {
  const { text, language, closed } = block;
  const mermaid = language.toLowerCase() === 'mermaid';
  if (
    !language ||
    (mermaid ? !closed || text.length > 8000 : text.length > 20000)
  )
    return 0;
  const key = language + '\n' + text;
  let result = cache.get(key);
  if (!result) {
    if (mermaid) {
      const { default: render } = await import('./diagram');
      const diagram = render(text);
      const size = diagram ? diagram.light.length + diagram.dark.length : 0;
      result = size <= budget ? { diagram, size } : { size: 0 };
    } else {
      const { highlights } = await import('./highlights');
      const spans = highlights(text, language);
      result = { highlights: spans, size: (spans?.length ?? 0) * 96 };
    }
    if (closed) {
      if (retained + result.size + key.length > budget || cache.size >= 100) {
        cache.clear();
        retained = 0;
      }
      cache.set(key, result);
      retained += result.size + key.length;
    }
  }
  if (result.size > remaining) return 0;
  if (result.diagram) block.diagram = result.diagram;
  if (result.highlights) block.highlights = result.highlights;
  return result.size;
}

parentPort?.on(
  'message',
  async ({ text, reset }: { text: string; reset: boolean }) => {
    if (reset) {
      cache.clear();
      retained = 0;
    }
    try {
      let sealed: { end: number; count: number } | undefined;
      let table: { end: number; count: number } | undefined;
      const blocks = blocksFor(
        text,
        (end, count) => {
          sealed = { end, count };
        },
        (end, count) => {
          table = { end, count };
        },
      );
      let remaining = budget;
      for (const block of blocks ?? []) {
        if (block.kind === 'code' && remaining > 0)
          remaining -= await decorate(block, remaining);
      }
      const bytes = blocks ? Buffer.byteLength(JSON.stringify(blocks)) : 0;
      parentPort!.postMessage({ blocks, bytes, sealed, table });
    } catch {
      parentPort!.postMessage({ bytes: 0 });
    }
  },
);
