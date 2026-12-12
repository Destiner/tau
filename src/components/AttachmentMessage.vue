<template>
  <div class="attachment-message">
    <div
      class="sent-attachments"
      aria-label="Attached files"
    >
      <AttachmentChip
        v-for="file in references?.files"
        :key="file.id"
        :file="file"
        sent
      />
    </div>
    <MarkdownText
      v-if="references?.text"
      class="transcript-markdown"
      :source="references.text"
      :search-entry-id="searchEntryId"
      :base-path="basePath"
      :copy-paths="copyPaths"
      :remote-project-path="remoteProjectPath"
    />
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';

import { attachmentReferences } from '../lib/attachment-references';

import AttachmentChip from './AttachmentChip.vue';
import MarkdownText from './ui/MarkdownText.vue';

const props = defineProps<{
  source: string;
  sessionKey?: string;
  searchEntryId?: string;
  basePath?: string;
  copyPaths?: boolean;
  remoteProjectPath?: string;
}>();
const references = computed(() =>
  attachmentReferences(props.source, props.sessionKey),
);
</script>

<style scoped>
.sent-attachments {
  display: flex;
  flex-wrap: wrap;
  min-width: 0;
  padding: 4px var(--transcript-content-inset);
  gap: 4px;

  --chip-size: 22px;
  --gap: 4px;
}
</style>
