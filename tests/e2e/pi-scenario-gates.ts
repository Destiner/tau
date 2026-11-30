import type { Page } from '@playwright/test';

async function waitForGate(page: Page, gate: string): Promise<void> {
  await page.waitForFunction(() => Boolean(window.__TAU_PI_SCENARIO__));
  await page.evaluate(async (name) => {
    const scenario = window.__TAU_PI_SCENARIO__;
    if (!scenario) throw new Error('Expected the browser Pi scenario API.');
    await scenario.waitForGate(name);
  }, gate);
}

async function releaseGate(page: Page, gate: string): Promise<void> {
  await page.evaluate(async (name) => {
    const scenario = window.__TAU_PI_SCENARIO__;
    if (!scenario) throw new Error('Expected the browser Pi scenario API.');
    await scenario.releaseGate(name);
  }, gate);
}

export { releaseGate, waitForGate };
