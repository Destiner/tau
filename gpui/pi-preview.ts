import { setTimeout as wait } from 'node:timers/promises';

import { openWindow } from './driver';
import { withIsolatedPi } from './isolated-pi';

await withIsolatedPi(
  async (prompt, write, signal) => {
    const text = `You sent: ${prompt}\n\nThis is a scripted local reply. Pi is handling the conversation and saving it in the temporary workspace.`;
    for (const chunk of text.match(/\S+\s*/gu) ?? []) {
      if (signal.aborted) return;
      write(chunk);
      await wait(120);
    }
  },
  async ({ env }) => {
    console.log(
      'Local Pi with scripted replies. This temporary workspace is discarded on exit.',
    );
    await openWindow(env);
    if (process.argv.includes('--reopen')) {
      await openWindow({ ...env, TAU_GPUI_RESUME: '1' });
    }
  },
);
