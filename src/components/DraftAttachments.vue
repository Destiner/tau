<template>
  <div
    v-if="files.length"
    class="draft-attachments"
    aria-label="Draft Attachments"
  >
    <AttachmentChip
      v-for="file in files"
      :key="file.id"
      :file="file"
      :hide-preview="hidePreview || Boolean(viewer)"
      @remove="() => emit('remove', file.id)"
      @preview="(event: MouseEvent) => open(file, event)"
    />
  </div>
  <DialogRoot
    :open="Boolean(viewer)"
    @update:open="handleViewerOpen"
  >
    <DialogPortal
      ><DialogContent
        class="draft-attachment-viewer"
        @keydown="viewerKey"
        @close-auto-focus="restoreFocus"
      >
        <header>
          <DialogTitle>{{ viewer?.name }}</DialogTitle
          ><span>{{ index + 1 }} of {{ images.length }}</span>
        </header>
        <DialogDescription class="viewer-description"
          >Draft image preview</DialogDescription
        >
        <UiIconButton
          class="viewer-close"
          label="Close Preview"
          :tooltip="false"
          variant="fill"
          size="lg"
          @click="close"
          ><UiIcon name="cross"
        /></UiIconButton>
        <img
          v-if="viewer"
          :src="viewer.image"
          :alt="viewer.name"
        />
        <footer>
          <UiButton
            label="Previous Image"
            :disabled="index <= 0"
            @click="previousImage"
          /><UiButton
            label="Next Image"
            :disabled="index >= images.length - 1"
            @click="nextImage"
          />
        </footer> </DialogContent
    ></DialogPortal>
  </DialogRoot>
</template>

<script setup lang="ts">
import {
  DialogContent,
  DialogDescription,
  DialogPortal,
  DialogRoot,
  DialogTitle,
} from 'reka-ui';
import { computed, onBeforeUnmount, ref, watch } from 'vue';

import { decodeAttachmentPreview } from '../lib/attachment-preview';
import type { Attachment } from '../lib/attachments';
import {
  registerFullscreenViewer,
  unregisterFullscreenViewer,
  type FullscreenViewer,
} from '../lib/fullscreen-viewer';

import AttachmentChip from './AttachmentChip.vue';
import UiButton from './ui/UiButton.vue';
import UiIcon from './ui/UiIcon.vue';
import UiIconButton from './ui/UiIconButton.vue';

const props = defineProps<{ files: Attachment[]; hidePreview?: boolean }>();
const emit = defineEmits<{ remove: [id: string] }>();
const viewer = ref<Attachment>();
const images = computed(() => props.files.filter((file) => file.image));
const index = computed(() =>
  images.value.findIndex((file) => file.id === viewer.value?.id),
);
let origin: HTMLElement | undefined;
let token: FullscreenViewer | undefined;
let alive = true;
const decoded = new WeakSet<Blob>();
watch(
  () => props.files.map((file) => file.blob),
  async () => {
    for (const file of props.files) {
      const blob = file.blob;
      if (!blob || decoded.has(blob)) continue;
      decoded.add(blob);
      const preview = await decodeAttachmentPreview(file);
      if (
        alive &&
        props.files.some(
          (current) => current.id === file.id && current.blob === blob,
        )
      )
        Object.assign(file, preview);
      else decoded.delete(blob);
    }
  },
  { immediate: true },
);
watch(
  () => props.files.map((file) => file.id),
  () => {
    if (
      viewer.value &&
      !props.files.some((file) => file.id === viewer.value?.id)
    )
      close();
  },
);
function open(file: Attachment, event: MouseEvent): void {
  origin = event.currentTarget as HTMLElement;
  viewer.value = file;
  if (!token) token = registerFullscreenViewer();
}
function close(): void {
  viewer.value = undefined;
  if (token) unregisterFullscreenViewer(token);
  token = undefined;
}
function handleViewerOpen(value: boolean): void {
  if (!value) close();
}
function previousImage(): void {
  browse(-1);
}
function nextImage(): void {
  browse(1);
}
function browse(delta: number): void {
  const file = images.value[index.value + delta];
  if (file) viewer.value = file;
}
function viewerKey(event: KeyboardEvent): void {
  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
  event.preventDefault();
  browse(event.key === 'ArrowLeft' ? -1 : 1);
}
function restoreFocus(event: Event): void {
  event.preventDefault();
  if (document.querySelector('[role="dialog"][data-state="open"]')) return;
  (origin?.isConnected
    ? origin
    : document.querySelector<HTMLTextAreaElement>('.composer textarea')
  )?.focus();
}
onBeforeUnmount(() => {
  alive = false;
  close();
});
</script>

<style scoped>
.draft-attachments {
  display: flex;
  min-width: 0;
  padding-bottom: 6px;
  overflow-x: auto;
  gap: 4px;
}

:global(.draft-attachment-viewer) {
  display: flex;
  position: fixed;
  z-index: 30;
  flex-direction: column;
  padding: 16px 24px;
  outline: none;
  background: var(--panel);
  color: var(--text);
  inset: 0;
}

:global(.draft-attachment-viewer header) {
  display: flex;
  align-items: baseline;
  justify-content: center;
  height: 36px;
  padding: 0 32px;
  gap: 12px;
}

:global(.draft-attachment-viewer h2) {
  margin: 0;
  overflow: hidden;
  font-size: var(--text-sm);
  font-weight: 400;
  text-overflow: ellipsis;
  white-space: nowrap;
}

:global(.draft-attachment-viewer header span) {
  flex: none;
  color: var(--muted);
  font-size: var(--text-sm);
}

:global(.draft-attachment-viewer > img) {
  flex: 1;
  width: 100%;
  min-height: 0;
  object-fit: contain;
}

:global(.draft-attachment-viewer footer) {
  display: flex;
  justify-content: center;
  padding-top: 14px;
  gap: 12px;
}

:global(.draft-attachment-viewer .viewer-close) {
  position: absolute;
  top: 9px;
  right: 12px;
}

:global(.draft-attachment-viewer .viewer-description) {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
}
</style>
