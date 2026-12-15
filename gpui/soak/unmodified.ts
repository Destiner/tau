import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// Opening a synthetic history can make Pi append its initial thinking level.
// No other addition or edit is admissible for a session without submissions.
export default async function verifyUnmodified(
  path: string,
  original: string,
): Promise<void> {
  const current = await readFile(path, 'utf8');
  assert(current.startsWith(original) && current.endsWith('\n'));
  if (current === original) return;
  const tail = original.trimEnd().split('\n').at(-1)!;
  const { id } = JSON.parse(tail) as { id: string };
  const extra = current.slice(original.length, -1).split('\n');
  assert.equal(extra.length, 1);
  const entry = JSON.parse(extra[0]!) as Record<string, unknown>;
  assert(
    entry.type === 'thinking_level_change' &&
      entry.parentId === id &&
      typeof entry.thinkingLevel === 'string' &&
      typeof entry.id === 'string' &&
      entry.id.length > 0 &&
      entry.id !== id,
  );
}
