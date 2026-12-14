<template>
  <div
    v-if="auth"
    class="auth-interaction"
  >
    <template v-if="interaction">
      <p>{{ interaction.label }}</p>
      <template v-if="interaction.url || interaction.kind === 'browser'">
        <UiButton
          v-if="browserUrl"
          label="Open Browser"
          :tooltip="false"
          :disabled="busy"
          @click="openBrowser"
        />
        <p
          v-else
          class="error"
          role="alert"
        >
          This sign-in link cannot be opened safely. Cancel and try again.
        </p>
      </template>
      <form
        v-if="interaction.kind === 'input'"
        class="answer-form"
        @submit.prevent="submitAnswer"
      >
        <UiInput
          :id="inputId"
          v-model="answer"
          :aria-label="interaction.label"
          :type="interaction.secret ? 'password' : 'text'"
          autocomplete="off"
          :spellcheck="false"
          :disabled="busy"
        />
        <UiButton
          label="Continue"
          :tooltip="false"
          type="submit"
          :disabled="busy || !answer"
        />
      </form>
      <div
        v-else-if="interaction.kind === 'select'"
        class="actions"
      >
        <UiButton
          v-for="option in interaction.options ?? []"
          :key="option.value"
          :label="option.label"
          :tooltip="false"
          :disabled="busy"
          @click="() => reply(option.value)"
        />
      </div>
    </template>
    <p
      v-else-if="
        auth.state.state === 'working' || auth.state.state === 'waiting'
      "
      role="status"
    >
      Waiting for authorization…
    </p>
    <p
      v-else-if="auth.state.state === 'error'"
      class="error"
      role="alert"
    >
      Sign-in could not be completed. Cancel and try again.
    </p>
    <p
      v-if="error"
      class="error"
      role="alert"
    >
      {{ error }}
    </p>
    <UiButton
      label="Cancel"
      :tooltip="false"
      variant="ghost"
      :disabled="busy"
      @click="cancel"
    />
  </div>
</template>

<script setup lang="ts">
import { openUrl } from '@tauri-apps/plugin-opener';
import { computed, onBeforeUnmount, ref, useId, watch } from 'vue';

import type { AgentSettingsStore } from '../../composables/useAgentSettings';
import UiButton from '../ui/UiButton.vue';
import UiInput from '../ui/UiInput.vue';

const props = defineProps<{ store: AgentSettingsStore }>();
const inputId = useId();
const answer = ref('');
const error = ref('');
const busy = ref(false);
const auth = computed(() => props.store.auth.value);
const interaction = computed(() => {
  const state = auth.value?.state;
  return state && (state.state === 'working' || state.state === 'waiting')
    ? state.interaction
    : undefined;
});
const browserUrl = computed(() => {
  try {
    const url = new URL(interaction.value?.url ?? '');
    return url.protocol === 'https:' && !url.username && !url.password
      ? url.href
      : null;
  } catch {
    return null;
  }
});
watch(
  [
    (): string | undefined => auth.value?.operationId,
    (): string | undefined => interaction.value?.id,
  ],
  () => {
    answer.value = '';
    error.value = '';
  },
);
async function openBrowser(): Promise<void> {
  const url = browserUrl.value;
  if (!url || busy.value) return;
  error.value = '';
  try {
    await openUrl(url);
  } catch {
    error.value = 'The browser could not be opened. Try again.';
  }
}
async function submitAnswer(): Promise<void> {
  await reply(answer.value);
}
async function reply(value: string): Promise<void> {
  const promptId = interaction.value?.id;
  const operationId = auth.value?.operationId;
  if (!promptId || busy.value) return;
  busy.value = true;
  error.value = '';
  try {
    await props.store.replyAuth(promptId, value);
    if (
      auth.value?.operationId === operationId &&
      interaction.value?.id === promptId
    )
      answer.value = '';
  } catch {
    if (
      auth.value?.operationId === operationId &&
      interaction.value?.id === promptId
    )
      error.value =
        'Your answer could not be sent. Checking the current sign-in step.';
  } finally {
    busy.value = false;
  }
}
async function cancel(): Promise<void> {
  if (busy.value) return;
  answer.value = '';
  busy.value = true;
  try {
    await props.store.cancelAuth();
  } catch {
    error.value = 'Sign-in could not be cancelled. Try again.';
  } finally {
    busy.value = false;
  }
}
onBeforeUnmount(() => {
  answer.value = '';
});
</script>

<style scoped>
.auth-interaction {
  display: grid;
  justify-items: start;
  padding: 8px 0;
  gap: 10px;
}

p {
  margin: 0;
}

.actions,
.answer-form {
  display: flex;
  align-items: center;
  gap: 8px;
}

.answer-form {
  width: 100%;
  max-width: 400px;
}

.error {
  color: var(--danger);
}
</style>
