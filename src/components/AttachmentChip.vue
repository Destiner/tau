<template>
  <div
    class="attachment"
    :class="{ disabled }"
  >
    <UiTooltip
      :text="file.name"
      :disabled="disabled || hidePreview || !(file.thumbnail || file.excerpt)"
      content-class="attachment-file-preview"
    >
      <template #content>
        <img
          v-if="file.thumbnail"
          class="preview-image"
          :src="file.image ?? file.thumbnail"
          alt=""
          draggable="false"
        />
        <pre
          v-else-if="file.excerpt"
          class="preview-text"
          >{{ file.excerpt }}</pre>
      </template>
      <component
        :is="opensViewer ? UiPreviewButton : 'span'"
        class="attachment-open"
        :aria-label="opensViewer ? `Preview ${file.name}` : undefined"
        :tabindex="disabled ? -1 : 0"
        :disabled="(disabled && opensViewer) || undefined"
        @click="handleClick"
      >
        <img
          v-if="file.thumbnail"
          class="chip-image"
          :src="file.thumbnail"
          alt=""
          draggable="false"
        />
        <span
          v-else
          class="file-glyph"
          aria-hidden="true"
          >{{ fileType(file.name) }}</span
        >
        <span class="file-label">{{ file.name }}</span>
        <span
          v-if="file.pending"
          class="reading"
          >Reading…</span
        >
        <span
          v-else-if="file.error"
          class="unreadable"
          >Unreadable</span
        >
      </component>
    </UiTooltip>
    <UiIconButton
      v-if="!sent"
      class="attachment-remove"
      :label="`Remove ${file.name}`"
      :tooltip="false"
      :disabled="disabled"
      size="sm"
      @pointerenter="dismissTooltip"
      @focus="dismissTooltip"
      @click="remove"
      ><UiIcon name="cross"
    /></UiIconButton>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';

import { fileType } from '../lib/attachment-preview';
import type { Attachment } from '../lib/attachments';

import UiIcon from './ui/UiIcon.vue';
import UiIconButton from './ui/UiIconButton.vue';
import UiPreviewButton from './ui/UiPreviewButton.vue';
import UiTooltip from './ui/UiTooltip.vue';
import { activeTooltipId } from './ui/action-tooltip';

const props = defineProps<{
  file: Attachment;
  sent?: boolean;
  disabled?: boolean;
  hidePreview?: boolean;
}>();
const emit = defineEmits<{ preview: [event: MouseEvent]; remove: [] }>();
const opensViewer = computed(() => !props.sent && !!props.file.image);

function dismissTooltip(): void {
  activeTooltipId.value = undefined;
}

function remove(): void {
  emit('remove');
}

function handleClick(event: MouseEvent): void {
  if (opensViewer.value && !props.disabled) emit('preview', event);
}
</script>

<style scoped>
.attachment {
  display: flex;
  flex: none;
  max-width: min(180px, 100%);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--canvas);
  font-size: var(--text-xs);
  line-height: var(--leading-tight);
}

.attachment:has(.attachment-open:focus-visible) {
  border-color: var(--accent);
}

.attachment:not(.disabled):is(:hover, :has(.attachment-open:focus-visible)) {
  background: color-mix(in srgb, var(--canvas) 94%, var(--text));
}

.attachment-open {
  display: flex;
  flex: 1;
  align-items: center;
  min-width: 0;
  padding: 2px;
  outline: none;
  background: transparent;
  color: var(--text);
  gap: 4px;
  text-align: left;
}

.attachment-open:only-child {
  padding-right: 6px;
}

.attachment-open:disabled {
  opacity: 1;
}

.attachment .attachment-remove {
  align-self: center;
  width: 20px;
  height: 20px;
}

.attachment-remove svg {
  box-sizing: content-box;
  width: 10px;
  height: 10px;
  padding: 2px;
  border-radius: var(--radius-xs);
}

.attachment-remove:not(:disabled):is(:hover, :focus-visible) svg {
  background: color-mix(in srgb, var(--text) 14%, transparent);
  color: var(--text);
}

.chip-image,
.file-glyph {
  flex: none;
  width: 16px;
  height: 16px;
  border-radius: var(--radius-xs);
  object-fit: cover;
}

.file-glyph {
  display: grid;
  min-width: max-content;
  padding: 0 2px;
  background: var(--sunk);
  color: var(--muted);
  place-items: center;
  font-size: var(--text-xs);
}

.file-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.reading {
  color: var(--muted);
}

.unreadable {
  color: var(--danger);
}

:global(.ui-tooltip.attachment-file-preview) {
  max-width: min(360px, calc(100vw - 12px));
  padding: 8px;
  border-radius: var(--radius-md);
  box-shadow: 0 2px 8px color-mix(in srgb, var(--shadow-soft) 40%, transparent);
  font-size: var(--text-sm);
  line-height: var(--leading-ui);
}

.preview-image {
  display: block;
  max-width: 100%;
  max-height: min(240px, 36vh);
  margin: 0 auto;
  border-radius: var(--radius-sm);
  object-fit: contain;
}

.preview-text {
  display: -webkit-box;
  max-height: 36vh;
  margin: 0;
  overflow: hidden;
  color: var(--muted);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  -webkit-line-clamp: 10;
  -webkit-box-orient: vertical;
}
</style>
