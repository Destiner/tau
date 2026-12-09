<template>
  <div
    class="message-copy"
    :class="{ feedback }"
  >
    <UiIconButton
      :label="feedback === 'copied' ? 'Copied' : 'Copy Message'"
      size="sm"
      variant="fill"
      @click="copy"
    >
      <UiIcon :name="feedback === 'copied' ? 'check' : 'copy'" />
    </UiIconButton>
    <span
      v-if="feedback === 'failed'"
      role="status"
      >Couldn’t copy message. Try again.</span
    >
  </div>
</template>

<script setup lang="ts">
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { onBeforeUnmount, ref } from 'vue';

import UiIcon from './ui/UiIcon.vue';
import UiIconButton from './ui/UiIconButton.vue';

const props = defineProps<{ source: string }>();
const feedback = ref<'copied' | 'failed'>();
let pending = false;
let disposed = false;
let timer: ReturnType<typeof setTimeout> | undefined;

async function copy(): Promise<void> {
  if (pending) return;
  pending = true;
  clearTimeout(timer);
  try {
    await writeText(props.source);
    if (disposed) return;
    feedback.value = 'copied';
    timer = setTimeout(() => {
      feedback.value = undefined;
    }, 1400);
  } catch {
    if (!disposed) feedback.value = 'failed';
  } finally {
    pending = false;
  }
}

onBeforeUnmount(() => {
  disposed = true;
  clearTimeout(timer);
});
</script>

<style scoped>
.message-copy {
  display: flex;
  align-items: center;
  gap: 4px;
  padding-top: 4px;
  padding-left: calc(
    var(--transcript-content-inset) - (var(--control-sm) - 12px) / 2
  );
  opacity: var(--message-copy-opacity, 0);
  color: var(--danger);
  font-size: var(--text-sm);
  pointer-events: var(--message-copy-pointer-events, none);
}

.message-copy svg {
  width: 12px;
  height: 12px;
}

.message-copy:focus-within,
.message-copy.feedback,
:root[data-tau-ios] .message-copy {
  opacity: 1;
  pointer-events: auto;
}
</style>
