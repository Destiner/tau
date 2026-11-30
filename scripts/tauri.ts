import { delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';

import { run } from '@tauri-apps/cli';

import runTauri from './tauri-command.ts';

const args = process.argv.slice(2);
if (args[0] === 'ios') {
  const toolchain = fileURLToPath(new URL('./ios-toolchain', import.meta.url));
  process.env.PATH = [toolchain, process.env.PATH].join(delimiter);
}

try {
  await runTauri(args, (cliArgs) => run(cliArgs, 'bun tauri'));
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
