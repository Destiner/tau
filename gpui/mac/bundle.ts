import { lstat, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Keep the build API local: the candidate does not add Bun types to the app.
interface BuildOptions {
  entrypoints: string[];
  target: 'bun';
  format: 'esm';
  packages: 'bundle';
  external: string[];
  splitting: false;
  sourcemap: 'none';
  env: 'disable';
  write: false;
  define: Record<string, string>;
}

interface BuildResult {
  success: boolean;
  outputs: { kind: string; text(): Promise<string> }[];
}

const { Bun } = globalThis as unknown as {
  Bun: { build(options: BuildOptions): Promise<BuildResult> };
};

async function bundle(): Promise<void> {
  const args = process.argv.slice(2);
  const directory = args[0];
  if (args.length !== 1 || !directory) throw new Error('Invalid arguments');
  const output = resolve(directory);
  const info = await lstat(output);
  if (!info.isDirectory() || (await readdir(output)).length !== 0)
    throw new Error('Output must be an empty directory');

  const artifacts: { name: string; code: string }[] = [];
  for (const name of ['host', 'render-worker']) {
    const result = await Bun.build({
      entrypoints: [fileURLToPath(new URL(`../${name}.ts`, import.meta.url))],
      target: 'bun',
      format: 'esm',
      packages: 'bundle',
      external: [],
      splitting: false,
      sourcemap: 'none',
      env: 'disable',
      write: false,
      define: {
        'process.env.NODE_ENV': JSON.stringify('production'),
        'import.meta.env': JSON.stringify({
          DEV: false,
          PROD: true,
          TAURI_ENV_PLATFORM: 'macos',
        }),
      },
    });
    const artifact = result.outputs[0];
    if (
      !result.success ||
      result.outputs.length !== 1 ||
      artifact?.kind !== 'entry-point'
    )
      throw new Error('Standalone build failed');
    artifacts.push({ name: `${name}.js`, code: await artifact.text() });
  }

  for (const artifact of artifacts)
    await writeFile(join(output, artifact.name), artifact.code, {
      flag: 'wx',
      mode: 0o644,
    });
}

try {
  await bundle();
  console.log('GPUI bundle ready');
} catch {
  console.error('GPUI bundle failed');
  process.exitCode = 1;
}
