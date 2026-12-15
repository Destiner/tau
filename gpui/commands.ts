import checkCommands from './command-check';
import { withDriver } from './driver';

// Standalone native-driver canary. Always use the in-memory sandbox, never
// inherit an isolated Pi runtime, attachment probe, or loopback SSH fixture.
await checkCommands(async (scenario, check) => {
  const env = { ...process.env };
  delete env.TAU_GPUI_RUNTIME;
  delete env.TAU_GPUI_TEST_ROOT;
  delete env.TAU_GPUI_ATTACHMENT_PROBE;
  delete env.TAU_GPUI_LOOPBACK;
  if (scenario) env.TAU_GPUI_SCENARIO = scenario;
  else delete env.TAU_GPUI_SCENARIO;
  await withDriver(env, check);
});
console.log('ok native commands');
