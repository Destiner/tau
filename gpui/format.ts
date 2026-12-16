import { Worker } from 'node:worker_threads';

import { hasBlocks, type Block } from './blocks';
import type { MessageView } from './transcript';

interface Layout {
  blocks?: Block[];
  bytes: number;
  sealed?: { end: number; count: number };
  table?: { end: number; count: number };
}

interface TableFrame {
  id: string;
  text: string;
  layout: Layout;
}

function withTail(blocks: Block[], suffix: string): Block[] {
  const tail = suffix.replace(/^(?:[ \t]*(?:\r\n?|\n))+/, '');
  return tail ? [...blocks, { kind: 'markdown', text: tail }] : blocks;
}

function tablePreview(
  text: string,
  { blocks, table, sealed }: Layout,
): Block[] | undefined {
  if (!blocks || !table) return;
  if (
    sealed &&
    sealed.count > table.count &&
    (text[sealed.end - 1] === '\n' || text[sealed.end] === '\n')
  )
    return withTail(blocks.slice(0, sealed.count), text.slice(sealed.end));

  // Kit's fallback stretches the table to the full column. While a row
  // grows, keep the previous cells until the worker measures the new ones.
  // A blank line or a following block puts the tail outside the table.
  const suffix = text.slice(table.end);
  if (
    blocks.length === table.count &&
    !/^(?:\r\n|\n|\r(?!\n))[ \t]*[\r\n]/.test(suffix)
  )
    return blocks;
  return withTail(blocks.slice(0, table.count), suffix);
}

// Keep parsing and grammar / diagram layout off the controller's RPC loop.
// One job in flight; pending work is rebuilt from the latest visible history.
export default class Formatter {
  private worker?: Worker;
  private job?: {
    timer: ReturnType<typeof setTimeout>;
    text: string;
    stale?: boolean;
    table?: TableFrame;
  };
  private resetCache = false;
  private target?: string;
  private prefix?: { text: string; blocks: Block[]; bytes: number };
  private active = new Map<string, Layout | undefined>();
  private tables = new Map<string, TableFrame>();
  private readonly refresh: () => void;

  constructor(refresh: () => void) {
    this.refresh = refresh;
  }

  project(target: string, messages: MessageView[]): void {
    if (target !== this.target) {
      // Terminating a Bun worker on every switch leaks event-loop descriptors.
      // Let the one in-flight job finish, but never apply it to another target.
      if (this.job) this.job.stale = true;
      this.active.clear();
      this.tables.clear();
      this.prefix = undefined;
      this.resetCache = true;
      this.target = target;
    }
    const current = new Map<string, Layout | undefined>();
    const tables = new Map<string, TableFrame>();
    let remaining = 8 * 1024 * 1024;
    for (let i = messages.length - 1; i >= 0 && current.size < 128; --i) {
      const message = messages[i]!;
      if (message.kind !== 'assistant' && message.kind !== 'user') continue;
      const text = message.details.display ?? message.text;
      if (!this.active.has(text) && !hasBlocks(text)) continue;
      const result = this.active.get(text);
      current.set(text, result);
      if (result) {
        if (result.bytes > remaining) {
          current.set(text, { bytes: 0 });
          continue;
        }
        if (result.blocks) {
          remaining -= result.bytes;
          message.details.blocks = result.blocks;
          if (result.table && message.kind === 'assistant')
            tables.set(message.id, { id: message.id, text, layout: result });
        }
        continue;
      }
      const prior = message.kind === 'assistant' && this.tables.get(message.id);
      if (
        prior &&
        prior.layout.bytes <= remaining &&
        text.startsWith(prior.text)
      ) {
        prior.text = text;
        tables.set(message.id, prior);
        message.details.blocks = tablePreview(text, prior.layout);
        remaining -= prior.layout.bytes;
      } else if (i === messages.length - 1 && this.prefix) {
        const prefix = this.prefix;
        if (
          prefix.bytes <= remaining &&
          text.startsWith(prefix.text) &&
          (prefix.text.endsWith('\n') || text[prefix.text.length] === '\n')
        ) {
          message.details.blocks = withTail(
            prefix.blocks,
            text.slice(prefix.text.length),
          );
          remaining -= prefix.bytes;
        }
      }
    }
    this.active = current;
    this.tables = tables;
    this.pump();
  }

  private pump(): void {
    if (this.job) return;
    for (const [text, result] of this.active) {
      if (result) continue;
      this.job = {
        text,
        table: [...this.tables.values()].find((frame) => frame.text === text),
        timer: setTimeout(() => this.finish(), 5000),
      };
      try {
        if (!this.worker) {
          const worker = new Worker(
            new URL(
              import.meta.url.endsWith('.js')
                ? './render-worker.js'
                : './render-worker.ts',
              import.meta.url,
            ),
          );
          worker.on('message', (layout: Layout) => {
            if (this.worker === worker) this.finish(layout);
          });
          worker.on('error', () => {
            if (this.worker === worker) this.finish();
          });
          this.worker = worker;
        }
        this.worker.postMessage({ text, reset: this.resetCache });
        this.resetCache = false;
      } catch {
        this.finish();
      }
      return;
    }
  }

  private finish(layout?: Layout): void {
    const job = this.job;
    this.job = undefined;
    if (!layout) {
      void this.worker?.terminate();
      this.worker = undefined;
    }
    if (job) {
      clearTimeout(job.timer);
      if (!job.stale && this.active.has(job.text)) {
        this.active.set(job.text, layout ?? { bytes: 0 });
        if (layout?.blocks) {
          if (layout.sealed) {
            this.prefix = {
              text: job.text.slice(0, layout.sealed.end),
              blocks: layout.blocks.slice(0, layout.sealed.count),
              bytes: layout.bytes,
            };
          }
          this.refresh();
          return;
        }
        // A failed or unsupported parse must release any provisional rows.
        if (job.table) {
          this.refresh();
          return;
        }
      } else if (
        !job.stale &&
        layout?.blocks &&
        layout.table &&
        job.table &&
        this.tables.get(job.table.id) === job.table
      ) {
        // A burst overtook the worker. Advance only the same append-only
        // preview, never cache a partial result as the exact new document.
        job.table.layout = layout;
        this.refresh();
        return;
      }
    }
    // Skip redundant display frames when ordinary Markdown needs no layout.
    this.pump();
  }

  dispose(): void {
    clearTimeout(this.job?.timer);
    this.job = undefined;
    this.active.clear();
    this.tables.clear();
    this.prefix = undefined;
    void this.worker?.terminate();
    this.worker = undefined;
  }
}
