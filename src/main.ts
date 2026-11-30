import { isTauri } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { createApp } from 'vue';

import App from './App.vue';
import { loadAdminMode } from './lib/admin-mode';
import isIosTarget from './lib/native-target';
import {
  initTelemetry,
  installFrontendErrorCapture,
  vueErrorHandler,
} from './lib/telemetry';
import {
  installLongTaskObserver,
  startHeartbeat,
} from './lib/telemetry/heartbeat';
import '@fontsource-variable/inter/wght.css';
import '@fontsource-variable/inter/wght-italic.css';
import './styles.css';
import './components/ui/surface.css';

// All four are synchronous, do no I/O, and never throw, so none delays

initTelemetry();
installFrontendErrorCapture();
startHeartbeat();
installLongTaskObserver();

// Telemetry records nothing until this resolves and says the run is in

// answer arrives as early as it can, and never awaited: nothing on screen

void loadAdminMode();

async function mountApp(): Promise<void> {
  const fixture = new URLSearchParams(window.location.search).get('fixture');
  if (import.meta.env.DEV && fixture === 'quit-confirmation') {
    const { default: QuitConfirmationFixture } =
      await import('./dev/QuitConfirmationFixture.vue');
    const app = createApp(QuitConfirmationFixture);
    app.config.errorHandler = vueErrorHandler;
    app.mount('#app');
    return;
  }
  if (import.meta.env.DEV && fixture === 'long-transcript') {
    const { default: TranscriptFixture } =
      await import('./dev/TranscriptFixture.vue');
    const app = createApp(TranscriptFixture);
    app.config.errorHandler = vueErrorHandler;
    app.mount('#app');
    return;
  }
  if (import.meta.env.DEV && fixture === 'issue-report') {
    const { default: IssueReportFixture } =
      await import('./dev/IssueReportFixture.vue');
    const app = createApp(IssueReportFixture);
    app.config.errorHandler = vueErrorHandler;
    app.mount('#app');
    return;
  }
  if (import.meta.env.DEV && fixture === 'archive') {
    const { default: ArchiveFixture } =
      await import('./dev/ArchiveFixture.vue');
    const app = createApp(ArchiveFixture);
    app.config.errorHandler = vueErrorHandler;
    app.mount('#app');
    return;
  }
  if (import.meta.env.DEV && fixture === 'session-tooltip') {
    const { default: SessionTooltipFixture } =
      await import('./dev/SessionTooltipFixture.vue');
    const app = createApp(SessionTooltipFixture);
    app.config.errorHandler = vueErrorHandler;
    app.mount('#app');
    return;
  }
  if (import.meta.env.DEV && fixture === 'session-picker') {
    const { default: SessionPickerFixture } =
      await import('./dev/SessionPickerFixture.vue');
    const app = createApp(SessionPickerFixture);
    app.config.errorHandler = vueErrorHandler;
    app.mount('#app');
    return;
  }
  if (import.meta.env.DEV && fixture === 'session-order') {
    const { default: SessionOrderFixture } =
      await import('./dev/SessionOrderFixture.vue');
    const app = createApp(SessionOrderFixture);
    app.config.errorHandler = vueErrorHandler;
    app.mount('#app');
    return;
  }
  if (import.meta.env.DEV && fixture === 'extension-dialog') {
    const { default: ExtensionDialogFixture } =
      await import('./dev/ExtensionDialogFixture.vue');
    const app = createApp(ExtensionDialogFixture);
    app.config.errorHandler = vueErrorHandler;
    app.mount('#app');
    return;
  }

  if (import.meta.env.DEV && fixture === 'model-selector') {
    const { default: ModelSelectorFixture } =
      await import('./dev/ModelSelectorFixture.vue');
    const app = createApp(ModelSelectorFixture);
    app.config.errorHandler = vueErrorHandler;
    app.mount('#app');
    return;
  }

  if (import.meta.env.DEV && fixture === 'remote-dialog') {
    const { default: RemoteDialogFixture } =
      await import('./dev/RemoteDialogFixture.vue');
    const app = createApp(RemoteDialogFixture);
    app.config.errorHandler = vueErrorHandler;
    app.mount('#app');
    return;
  }

  if (import.meta.env.DEV) {
    const testScenario = new URLSearchParams(window.location.search).get(
      'test-scenario',
    );
    if (testScenario) {
      const { default: installPiScenarioAdapter } =
        await import('./dev/pi-scenario-adapter');
      installPiScenarioAdapter(testScenario);
    } else if (!isTauri()) {
      const { default: installBrowserSandbox } =
        await import('./dev/browser-sandbox');
      installBrowserSandbox();
    }
  }

  const app = createApp(App);
  app.config.errorHandler = vueErrorHandler;
  app.mount('#app');
}

/**
 * The window is created hidden so that no empty frame is ever on screen, and is
 * shown once the app has mounted the DOM it is about to draw.
 *
 * Nothing may be awaited before the call: a hidden webview has both its frames
 * and its timers throttled, so a wait on either can fail to resume and would
 * leave the window hidden for the rest of the run.
 */
function revealWindow(): void {
  if (isIosTarget) return;
  try {
    // that case degrades the same way: log and move on, never an uncaught

    getCurrentWindow()
      .show()
      .catch((error: unknown) => {
        console.debug('Could not show the window', error);
      });
  } catch (error) {
    console.debug('Could not show the window', error);
  }
}

void mountApp().finally(revealWindow);
