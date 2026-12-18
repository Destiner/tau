import seed from './bench/fixture';
import type { Driver, Element } from './driver';
import { withIsolatedPi } from './isolated-pi';

// Opt in from gpui/: bun --no-env-file focus-check.ts (real-Pi prerequisites apply).
// Phases: 0 sandbox, 1 isolated mixed history. No composer focus repair or sends.
const selectors = [
  'id:composer',
  'id:palette',
  'id:search',
  'id:projects-dialog',
  'id:find-input',
];
const states = (
  elements: Element[],
): {
  count: number;
  present: boolean;
  states: {
    present: Element['visible'];
    focused: Element['focused'];
    disabled: Element['disabled'];
  }[];
} => ({
  count: elements.length,
  present: elements.length > 0,
  states: elements.map(({ visible, focused, disabled }) => ({
    present: visible,
    focused,
    disabled,
  })),
});
let phase = 0;
let checkpoint = 0;
let launches = 0;
let failures = 0;
let submissions = 0;
let observed: ReturnType<typeof states>[] = [];

async function exercise(driver: Driver): Promise<void> {
  const { run, until } = driver;
  const expect = async (
    selector: string,
    expected: Partial<Element> | null = {},
  ): Promise<void> => {
    checkpoint++;
    observed = [];
    await until(async () => {
      const elements = await run(`find ${selector}`);
      observed = [states(elements)];
      const element = elements[0];
      return expected === null
        ? elements.length === 0
        : elements.length === 1 &&
            !!element?.visible &&
            Object.entries(expected).every(
              ([key, value]) => element[key as keyof Element] === value,
            );
    }, String(checkpoint));
  };
  const type = async (text: string, value: string): Promise<void> => {
    await run(`type ${JSON.stringify(text)}`);
    await expect('id:composer', { focused: true, value });
  };
  const select = async (name: string, value: string): Promise<void> => {
    await expect(`role:button label:"${name}"`);
    await run(`click role:button label:"${name}"`);
    await expect('id:session-title', { label: name });
    await expect('id:composer', { focused: true, value });
  };
  const history = phase === 0 ? 'Release checklist' : 'History review';
  try {
    // The initial focus assertion must precede any modal-absence polling.
    await expect('id:composer', { focused: true, value: '' });
    await expect('id:palette', null);
    await type('Focus draft', 'Focus draft');
    await run('key secondary-k');
    await expect('id:search', { focused: true });
    await run('key escape');
    await expect('id:palette', null);
    await expect('id:composer', { focused: true, value: 'Focus draft' });
    await type(' retained', 'Focus draft retained');
    await select('Navigation review', '');
    await type('Other draft', 'Other draft');
    await run('resize 780 640');
    await expect('id:composer', { focused: true, value: 'Other draft' });
    await type(' narrow', 'Other draft narrow');
    await select(history, '');
    await type('History draft', 'History draft');
    await run('key secondary-f');
    await expect('id:find-input', { focused: true });
    await run('key escape');
    await expect('id:find-input', null);
    await expect('id:composer', { focused: true, value: 'History draft' });
    await type(' returned', 'History draft returned');
    await run('resize 1100 740');
    await expect('id:composer', {
      focused: true,
      value: 'History draft returned',
    });
    await select('Workspace overview', 'Focus draft retained');
    await type(' final', 'Focus draft retained final');
    await select('Navigation review', 'Other draft narrow');
    await select(history, 'History draft returned');
  } catch {
    const snapshot = [];
    for (const selector of selectors) {
      try {
        snapshot.push(states(await run(`find ${selector}`)));
      } catch {
        break;
      }
    }
    observed.push(...snapshot);
    throw new Error();
  }
}

try {
  const raw = process.env.TAU_GPUI_FOCUS_PAIRS ?? '3';
  const pairs = Number(raw);
  if (
    !/^\d+$/.test(raw) ||
    !Number.isSafeInteger(pairs) ||
    pairs < 1 ||
    pairs > 10
  )
    throw new Error();
  const { withDriver } = await import('./driver');
  for (let pair = 0; pair < pairs; pair++) {
    for (phase = 0; phase < 2; phase++) {
      checkpoint = 0;
      observed = [];
      launches++;
      try {
        if (phase === 0) {
          const env = { ...process.env };
          delete env.TAU_GPUI_RUNTIME;
          delete env.TAU_GPUI_SCENARIO;
          await withDriver(env, exercise, 180000);
        } else {
          await withIsolatedPi(
            async () => {
              submissions++;
              throw new Error();
            },
            async (profile) => {
              const { env } = await seed(profile, 'gpui', 'mixed');
              await withDriver(env, exercise, 180000);
            },
          );
        }
      } catch {
        failures++;
        console.error(
          JSON.stringify({
            phase,
            checkpoint,
            launches,
            failures,
            submissions,
            observed,
          }),
        );
      }
    }
  }
} catch {
  failures++;
  console.error(
    JSON.stringify({ phase, checkpoint, launches, failures, submissions }),
  );
}
if (failures > 0 || submissions > 0) process.exitCode = 1;
else console.log('ok focus launches=' + launches);
