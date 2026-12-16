import { Worker } from 'node:worker_threads';

import { hasBlocks, type Block } from './blocks';
import type { MessageView } from './transcript';

interface Layout {
  blocks?: Block[];
  bytes: number;
  sealed?: { end: number; count: number };
}

// Keep parsing and grammar / diagram layout off the controller's RPC loop.
// One job in flight; pending work is rebuilt from the latest visible history.
export default class Formatter {
  private worker?: Worker;
  private job?: {
    timer: ReturnType<typeof setTimeout>;
    text: string;
    stale?: boolean;
  };
  private resetCache = false;
  private target?: string;
  private prefix?: { text: string; blocks: Block[]; bytes: number };
  private active = new Map<string, Layout | undefined>();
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
      this.prefix = undefined;
      this.resetCache = true;
      this.target = target;
    }
    const current = new Map<string, Layout | undefined>();
    let remaining = 8 * 1024 * 1024;
    for (let i = messages.length - 1; i >= 0 && current.size < 128; --i) {
      const message = messages[i]!;
      if (message.kind !== 'assistant' && message.kind !== 'user') continue;
      const text = message.details.display ?? message.text;
      if (!this.active.has(text) && !hasBlocks(text)) continue;
      const result = this.active.get(text);
      if (result?.blocks) {
        if (result.bytes <= remaining) {
          remaining -= result.bytes;
          message.details.blocks = result.blocks;
        } else {
          current.set(text, { bytes: 0 });
          continue;
        }
      }
      current.set(text, result);
      if (i === messages.length - 1 && !result && this.prefix) {
        // During streaming only reuse a verified closed fence, never a stale suffix.
        const prefix = this.prefix;
        if (
          prefix.bytes <= remaining &&
          text.startsWith(prefix.text) &&
          (prefix.text.endsWith('\n') || text[prefix.text.length] === '\n')
        ) {
          const tail = text
            .slice(prefix.text.length)
            .replace(/^(?:\r?\n)+/, '');
          message.details.blocks = tail
            ? [...prefix.blocks, { kind: 'markdown', text: tail }]
            : prefix.blocks;
          remaining -= prefix.bytes;
        }
      }
    }
    this.active = current;
    this.pump();
  }

  private pump(): void {
    if (this.job) return;
    for (const [text, result] of this.active) {
      if (result) continue;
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
        this.job = { text, timer: setTimeout(() => this.finish(), 5000) };
        this.worker.postMessage({ text, reset: this.resetCache });
        this.resetCache = false;
      } catch {
        this.active.set(text, { bytes: 0 });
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
      }
    }
    // Skip redundant display frames when ordinary Markdown needs no layout.
    this.pump();
  }

  dispose(): void {
    clearTimeout(this.job?.timer);
    this.job = undefined;
    this.active.clear();
    this.prefix = undefined;
    void this.worker?.terminate();
    this.worker = undefined;
  }
}
