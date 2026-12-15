import { createInterface } from 'node:readline';

import summarize from './soak/summary';

try {
  const lines: string[] = [];
  let newline = false;
  process.stdin.on('data', (chunk: Buffer | string) => {
    newline = chunk.at(-1) === (typeof chunk === 'string' ? '\n' : 10);
  });
  for await (const line of createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  })) {
    if (lines.length >= 402) throw new Error('Invalid soak report');
    lines.push(line);
  }
  if (!newline) throw new Error('Invalid soak report');
  console.log(JSON.stringify(summarize(lines)));
} catch {
  console.log(JSON.stringify({ success: false }));
  process.exitCode = 1;
}
