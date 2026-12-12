<template>
  <div class="activity-row">
    <UiCollapsible
      v-model:open="open"
      :disabled="!expandable"
    >
      <template #trigger>
        <UiButton
          class="activity-header"
          variant="plain"
          :label="name"
          :disabled="!expandable"
          :tooltip="false"
        >
          <template #caption>
            <span class="activity-name">{{ name }}</span>
            <span class="activity-argument">{{ argument }}</span>
            <span
              class="activity-end"
              :class="{ marked: entry.toolRunning || entry.toolErrored }"
            >
              <UiIcon
                v-if="expandable"
                class="activity-disclosure"
                :name="expanded ? 'chevron-up' : 'chevron-down'"
              />
              <span
                v-if="entry.toolRunning"
                class="activity-mark running"
                role="status"
                aria-label="Running"
              ></span>
              <UiIcon
                v-else-if="entry.toolErrored"
                class="activity-mark failed"
                name="cross"
                role="status"
                aria-label="Failed"
              />
            </span>
          </template>
        </UiButton>
      </template>
      <template #content>
        <div
          class="activity-details"
          :class="{ 'activity-tool-details': entry.kind === 'tool' }"
        >
          <!--
            Reasoning and instructions are prose the reader asked to see, so
            they are rendered rather than shown as the payload they arrived in.
          -->
          <template v-if="entry.kind === 'thinking'">
            <MarkdownText
              class="activity-prose activity-thinking-prose"
              :source="entry.text"
              :base-path="basePath"
              :copy-paths="copyPaths"
              :remote-project-path="remoteProjectPath"
            />
          </template>
          <template v-else-if="entry.kind === 'skill'">
            <div
              v-if="entry.skillPrompt"
              class="activity-detail"
            >
              <span class="activity-detail-label">Prompt</span>
              <component
                :is="
                  parseAttachmentReferences(entry.skillPrompt)
                    ? AttachmentMessage
                    : MarkdownText
                "
                class="activity-prose"
                :source="entry.skillPrompt"
                :base-path="basePath"
                :copy-paths="copyPaths"
                :remote-project-path="remoteProjectPath"
              />
            </div>
            <div class="activity-detail">
              <span class="activity-detail-label">Instructions</span>
              <MarkdownText
                class="activity-prose"
                :source="entry.text"
                :base-path="basePath"
                :copy-paths="copyPaths"
                :remote-project-path="remoteProjectPath"
              />
            </div>
          </template>
          <template v-else>
            <div
              v-if="entry.toolArguments"
              class="activity-detail"
            >
              <span class="activity-detail-label">Arguments</span>
              <pre class="activity-detail-body">{{ entry.toolArguments }}</pre>
            </div>
            <div
              v-if="entry.toolResult"
              class="activity-detail"
            >
              <span class="activity-detail-label">{{
                entry.toolErrored ? 'Error' : 'Result'
              }}</span>
              <pre
                class="activity-detail-body"
                :class="{ failed: entry.toolErrored }"
                >{{ entry.toolResult }}</pre>
            </div>
          </template>
        </div>
      </template>
    </UiCollapsible>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';

import { parseAttachmentReferences } from '../lib/attachment-references';
import type { TranscriptEntry } from '../lib/pi/transcript';

import AttachmentMessage from './AttachmentMessage.vue';
import MarkdownText from './ui/MarkdownText.vue';
import UiButton from './ui/UiButton.vue';
import UiCollapsible from './ui/UiCollapsible.vue';
import UiIcon from './ui/UiIcon.vue';

const props = defineProps<{
  entry: TranscriptEntry;
  expanded: boolean;
  basePath?: string;
  copyPaths?: boolean;
  remoteProjectPath?: string;
}>();

const emit = defineEmits<{ toggle: [] }>();

const open = computed({
  get: () => props.expanded,
  set: () => emit('toggle'),
});

const name = computed(() => {
  if (props.entry.kind === 'thinking') return 'thinking';
  if (props.entry.kind === 'skill') return 'skill';
  return props.entry.toolName || 'tool';
});

const argument = computed(() => {
  if (props.entry.kind === 'thinking') return '';
  if (props.entry.kind === 'skill') return props.entry.skillName ?? '';
  return props.entry.text;
});

const expandable = computed(() => {
  const entry = props.entry;
  if (entry.kind === 'thinking' || entry.kind === 'skill') {
    return Boolean(entry.text);
  }
  return Boolean(entry.toolArguments || entry.toolResult);
});
</script>

<style scoped>
.activity-header {
  display: grid;
  position: relative;
  grid-template-columns: auto minmax(0, 1fr);
  align-items: center;
  width: 100%;
  min-width: 0;
  padding: 3px 6px;
  border-radius: var(--radius-sm);
  background: transparent;
  color: inherit;
  text-align: left;
  gap: 8px;
}

.activity-header:focus-visible,
.activity-header:enabled:hover {
  outline: 0;
  background: var(--hover);
}

.activity-end {
  display: flex;
  position: absolute;
  top: 50%;
  right: 6px;
  align-items: center;
  padding-left: 3px;
  transform: translateY(-50%);
  gap: 6px;
}

.activity-end.marked {
  background: var(--canvas);
}

.activity-header:focus-visible .activity-end,
.activity-header:enabled:hover .activity-end {
  background: linear-gradient(var(--hover), var(--hover)), var(--canvas);
}

.activity-mark {
  flex: none;
  width: 11px;
  height: 11px;
}

.activity-mark.running {
  position: relative;
}

.activity-mark.running::after {
  content: '';
  position: absolute;
  top: 3px;
  left: 3px;
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--status-working);
}

.activity-mark.failed {
  width: 10px;
  height: 10px;
  color: var(--danger);
  font-size: 10px;
}

.activity-name {
  color: var(--muted);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: var(--text-xs);
  line-height: var(--leading-tight);
}

.activity-header:enabled:hover .activity-name {
  color: var(--text);
}

.activity-argument {
  overflow: hidden;
  color: var(--faint);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: var(--text-xs);
  line-height: var(--leading-tight);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.activity-disclosure {
  display: none;
  flex: none;
  color: var(--faint);
  font-size: 11px;
}

.activity-header:enabled:hover .activity-disclosure,
.activity-header:enabled:focus-visible .activity-disclosure {
  display: block;
}

:global(:root[data-tau-ios] .activity-header:enabled) {
  grid-template-columns: auto minmax(0, 1fr) auto;
}

:global(:root[data-tau-ios] .activity-header:enabled .activity-end) {
  position: static;
  transform: none;
}

:global(:root[data-tau-ios] .activity-disclosure) {
  display: block;
}

.activity-details {
  display: flex;
  flex-direction: column;
  margin: 4px 0 2px 14px;
  padding-left: 10px;
  border-left: 1px solid var(--border);
  gap: 8px;
}

.activity-tool-details {
  max-height: min(520px, 65vh);
  overflow-y: auto;
}

.activity-detail {
  display: flex;
  flex-direction: column;
  min-width: 0;
  gap: 3px;
}

.activity-detail-label {
  color: var(--faint);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: var(--text-xs);
  line-height: var(--leading-tight);
}

.activity-detail-body {
  margin: 0;
  color: var(--muted);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: var(--text-xs);
  line-height: var(--leading-ui);
  white-space: pre-wrap;
  overscroll-behavior: contain;
  overflow-wrap: anywhere;
  cursor: text;
  /* stylelint-disable-next-line property-no-vendor-prefix -- WKWebView needs the prefix before Safari 17.4 */
  -webkit-user-select: text;
  user-select: text;
}

.activity-detail-body.failed {
  color: var(--danger);
}

/* MarkdownText owns the rendered element, so the scoped rule must cross the
 * component boundary rather than styling the fallthrough class locally. */
.activity-row :deep(.markdown.activity-prose) {
  max-height: min(520px, 65vh);
  overflow: auto;
  color: var(--muted);
  font-size: var(--text-sm);
  overscroll-behavior: contain;
}

.activity-row :deep(.markdown.activity-thinking-prose strong) {
  color: inherit;
  font-weight: inherit;
}

.activity-row :deep(.markdown.activity-thinking-prose p) {
  margin: 0;
}

.activity-row :deep(.markdown.activity-thinking-prose p + p) {
  margin-top: 6px;
}
</style>
