<template>
  <div class="markdown-shell">
    <!-- eslint-disable vue/no-v-html -- renderMarkdown sanitizes with DOMPurify -->
    <UiContextMenu
      :items="contextMenuItems"
      :min-width="128"
    >
      <div
        v-bind="$attrs"
        ref="markdownRoot"
        class="markdown"
        @click="activate"
        @contextmenu.stop="prepareContextMenu"
        @keydown="handleKeydown"
        @pointerdown="beginPointerActivation"
        @pointermove="trackPointerActivation"
        @pointercancel="cancelPointerActivation"
        @pointerover="handleActionPointerOver"
        @pointerout="handleActionPointerOut"
        @focusin="handleActionFocus"
        @focusout="clearActionHint"
        v-html="rendered"
      ></div>
    </UiContextMenu>
    <Teleport to="body">
      <span
        v-if="pathFeedback"
        ref="feedbackElement"
        class="path-feedback"
        :class="pathFeedback.kind"
        :style="pathFeedback.style"
        role="status"
        >{{ pathFeedback.text }}</span
      >
    </Teleport>
    <!-- eslint-enable vue/no-v-html -->
    <UiTooltip
      v-if="actionHint"
      :anchor="actionHint.button"
      :text="actionHint.label"
      delegated
      @dismiss="clearActionHint"
    />
    <DiagramViewer
      v-if="viewer"
      :svg="viewer.svg"
      :x="viewer.x"
      :y="viewer.y"
      :width="viewer.width"
      :height="viewer.height"
      :return-focus="viewerReturnFocus"
      @close="closeViewer"
    />
  </div>
</template>

<script setup lang="ts">
import { homeDir } from '@tauri-apps/api/path';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { openPath, openUrl } from '@tauri-apps/plugin-opener';
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  watch,
} from 'vue';

import { useTranscriptSearchSurface } from '../../composables/useTranscriptSearch';
import { scopeDiagramSvg } from '../../lib/diagram-svg';
import {
  filePreviewDirectoryForPath,
  type FilePreviewDescriptor,
} from '../../lib/file-preview';
import {
  FILE_PATH_ATTRIBUTE,
  isPathOpenGesture,
  isWebUrl,
  type MarkdownAction,
  markdownActionAt,
  parseMarkdownFileDestination,
  renderMarkdown,
  resolveFilePath,
} from '../../lib/markdown';
import { invokeTraced } from '../../lib/telemetry';

import DiagramViewer from './DiagramViewer.vue';
import UiContextMenu from './UiContextMenu.vue';
import type { UiMenuItem } from './UiMenu.vue';
import UiTooltip from './UiTooltip.vue';
import { ACTION_TOOLTIP_DELAY } from './action-tooltip';

const props = defineProps<{
  source: string;
  searchEntryId?: string;
  inline?: boolean;
  basePath?: string;

  copyPaths?: boolean;
  remoteProjectPath?: string;
  /** An owner must handle file-preview and release its preview id. */
  previewFiles?: boolean;

  resolvePreviewPath?: (path: string) => string;
  /** Never resolve adjacent document images against the app origin. */
  restrictImages?: boolean;
}>();

const emit = defineEmits<{
  'file-preview': [preview: FilePreviewDescriptor, trigger: HTMLElement];
}>();

defineOptions({ inheritAttrs: false });

const markdownRoot = ref<HTMLElement>();
useTranscriptSearchSurface(
  () => markdownRoot.value,
  () => props.searchEntryId,
);

const rendered = computed(() => {
  const html = renderMarkdown(props.source, {
    ...(props.inline ? { inline: true } : {}),
    ...(props.basePath ? { basePath: props.basePath } : {}),
    ...(props.copyPaths ? { copyPaths: true } : {}),
  });
  if (!props.restrictImages) return html;
  const template = document.createElement('template');
  template.innerHTML = html;
  for (const image of template.content.querySelectorAll('img')) {
    const source = image.getAttribute('src') ?? '';
    if (/^https?:\/\//i.test(source) || /^data:image\//i.test(source)) continue;
    image.replaceWith(document.createTextNode(image.alt));
  }
  return template.innerHTML;
});

const COPIED_FEEDBACK_MS = 1_200;

let homePath: Promise<string> | null = null;
let copiedTimer: ReturnType<typeof setTimeout> | undefined;
let copiedElement: HTMLElement | undefined;
let feedbackAnchor: HTMLElement | undefined;
let feedbackRevision = 0;
let mounted = true;
let filePreviewPending = false;
let pointerActivation:
  | { link: HTMLElement; x: number; y: number; moved: boolean }
  | undefined;
interface PathFeedback {
  text: string;
  kind: 'success' | 'error' | 'loading';
  style: Record<string, string>;
}
const pathFeedback = ref<PathFeedback | null>(null);
const feedbackElement = ref<HTMLElement | null>(null);

function homeDirectory(): Promise<string> {
  if (!homePath) {
    homePath = homeDir().catch((error: unknown) => {
      homePath = null;
      throw error;
    });
  }
  return homePath;
}

function linkAt(target: EventTarget | null): HTMLElement | null {
  if (!(target instanceof Element)) return null;
  const link = target.closest(`a[href], a[${FILE_PATH_ATTRIBUTE}]`);
  return link instanceof HTMLElement ? link : null;
}

/**
 * The path a link points at, whether it was written as one in the text or is a
 * markdown link that names a file rather than a page.
 */
function filePath(link: HTMLElement): string | null {
  const written = link.getAttribute(FILE_PATH_ATTRIBUTE);
  if (written !== null) return written || null;

  const href = link.getAttribute('href');
  return href ? parseMarkdownFileDestination(href) : null;
}

function actionIsCurrent(revision: number): boolean {
  return mounted && revision === feedbackRevision;
}

async function openLocalPath(
  path: string,
  basePath: string,
  anchor: HTMLElement,
): Promise<void> {
  const revision = ++feedbackRevision;
  try {
    const home = path.startsWith('~/') ? await homeDirectory() : undefined;
    if (!actionIsCurrent(revision)) return;
    await openPath(resolveFilePath(basePath, path, home));
  } catch (error) {
    console.error('Could not open the path', error);
    if (actionIsCurrent(revision))
      showPathFeedback(anchor, 'Couldn’t open path. Try again.', 'error');
  }
}

async function openWebLink(href: string): Promise<void> {
  try {
    await openUrl(href);
  } catch (error) {
    console.error('Could not open link in the default browser', error);
  }
}

const actionHint = ref<MarkdownAction>();
let actionHintTimer: ReturnType<typeof setTimeout> | undefined;

function clearActionHint(): void {
  clearTimeout(actionHintTimer);
  actionHint.value = undefined;
}

function crossedAction(event: PointerEvent): MarkdownAction | undefined {
  const action = markdownActionAt(event.target, markdownRoot.value);
  if (
    event.relatedTarget instanceof Node &&
    action?.button.contains(event.relatedTarget)
  )
    return;
  return action;
}

function handleActionPointerOver(event: PointerEvent): void {
  if (event.pointerType === 'touch' || event.buttons) return;
  const action = crossedAction(event);
  if (!action) return;
  clearActionHint();
  actionHintTimer = setTimeout(() => {
    if (action.button.isConnected) actionHint.value = action;
  }, ACTION_TOOLTIP_DELAY);
}

function handleActionPointerOut(event: PointerEvent): void {
  if (crossedAction(event)) clearActionHint();
}

function handleActionFocus(event: FocusEvent): void {
  const action = markdownActionAt(event.target, markdownRoot.value);
  if (!action?.button.matches(':focus-visible')) return;
  clearActionHint();
  actionHint.value = action;
}

interface DiagramView {
  svg: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

const viewer = ref<DiagramView | null>(null);
let viewerTrigger: HTMLElement | undefined;

/** The natural coordinate bounds the renderer named on the drawing. */
function diagramBounds(svg: SVGSVGElement): {
  x: number;
  y: number;
  width: number;
  height: number;
} {
  const box = svg.viewBox.baseVal;
  if (box.width > 0 && box.height > 0) {
    return { x: box.x, y: box.y, width: box.width, height: box.height };
  }

  const width = Number.parseFloat(svg.getAttribute('width') ?? '');
  const height = Number.parseFloat(svg.getAttribute('height') ?? '');
  return { x: 0, y: 0, width, height };
}

function openDiagram(button: HTMLElement): void {
  const svg =
    button.parentElement?.querySelector<SVGSVGElement>(':scope > svg');
  if (!svg) return;
  const bounds = diagramBounds(svg);
  if (!(bounds.width > 0 && bounds.height > 0)) return;
  viewerTrigger = button;
  viewer.value = { svg: scopeDiagramSvg(svg.outerHTML), ...bounds };
}

/** The viewer hands focus back to the button that opened it, if it is still here. */
function viewerReturnFocus(): HTMLElement | undefined {
  return viewerTrigger?.isConnected ? viewerTrigger : undefined;
}

function closeViewer(): void {
  viewer.value = null;
}

async function releaseFilePreview(id: string): Promise<void> {
  try {
    await invokeTraced('release_file_preview', { id });
  } catch {
    console.error('Could not release the file preview');
  }
}

/** Marks the copied code button, so its icon reports that the copy landed. */
function showCopied(element: HTMLElement): void {
  clearCopied();
  copiedElement = element;
  copiedElement.dataset.copied = 'true';
  copiedTimer = setTimeout(clearCopied, COPIED_FEEDBACK_MS);
}

function showPathFeedback(
  anchor: HTMLElement,
  text: string,
  kind: PathFeedback['kind'],
): void {
  clearCopied();
  const rect = anchor.getBoundingClientRect();
  if (!anchor.isConnected) return;
  feedbackAnchor = anchor;
  const feedback: PathFeedback = {
    text,
    kind,
    style: { left: '8px', top: '8px', visibility: 'hidden' },
  };
  pathFeedback.value = feedback;
  const renderedFeedback = pathFeedback.value;
  void nextTick(() => {
    if (pathFeedback.value !== renderedFeedback || !feedbackAnchor?.isConnected)
      return;
    pathFeedback.value.style = feedbackPosition(
      rect,
      feedbackElement.value?.getBoundingClientRect(),
    );
  });
  if (kind !== 'loading')
    copiedTimer = setTimeout(clearCopied, COPIED_FEEDBACK_MS);
}

function clearCopied(): void {
  clearTimeout(copiedTimer);
  copiedTimer = undefined;
  delete copiedElement?.dataset.copied;
  copiedElement = undefined;
  feedbackAnchor = undefined;
  pathFeedback.value = null;
}

function feedbackPosition(
  anchor: DOMRect,
  surface?: DOMRect,
): Record<string, string> {
  const margin = 8;
  const width = surface?.width ?? 240;
  const height = surface?.height ?? 36;
  return {
    left: `${Math.min(Math.max(margin, anchor.left), Math.max(margin, window.innerWidth - width - margin))}px`,
    top: `${Math.min(Math.max(margin, anchor.bottom + 6), Math.max(margin, window.innerHeight - height - margin))}px`,
  };
}

function updateFeedbackPosition(): void {
  if (!pathFeedback.value || !feedbackAnchor?.isConnected) {
    clearCopied();
    return;
  }
  pathFeedback.value.style = feedbackPosition(
    feedbackAnchor.getBoundingClientRect(),
    feedbackElement.value?.getBoundingClientRect(),
  );
}

async function copyCodeBlock(button: HTMLElement): Promise<void> {
  const code = button.parentElement?.querySelector('pre')?.textContent;
  if (!code) return;
  try {
    await writeText(code);
  } catch (error) {
    console.error('Could not copy the code block', error);
    return;
  }
  showCopied(button);
}

async function copyPath(path: string, anchor: HTMLElement): Promise<void> {
  const revision = ++feedbackRevision;
  try {
    await writeText(path);
  } catch (error) {
    console.error('Could not copy the path', error);
    if (revision === feedbackRevision)
      showPathFeedback(anchor, 'Couldn’t copy path. Try again.', 'error');
    return;
  }
  if (revision === feedbackRevision)
    showPathFeedback(anchor, 'Copied', 'success');
}

/** A remote home is unknown, so a tilde path cannot truthfully be made full. */
function canCopyFullPath(path: string): boolean {
  return (
    path.startsWith('/') ||
    (Boolean(props.basePath) && (!props.copyPaths || !path.startsWith('~/')))
  );
}

async function copyFullPath(path: string, anchor: HTMLElement): Promise<void> {
  const revision = ++feedbackRevision;
  try {
    const home = path.startsWith('~/') ? await homeDirectory() : undefined;
    if (!actionIsCurrent(revision)) return;
    await writeText(resolveFilePath(props.basePath ?? '', path, home));
  } catch (error) {
    console.error('Could not copy the full path', error);
    if (actionIsCurrent(revision))
      showPathFeedback(anchor, 'Couldn’t copy path. Try again.', 'error');
    return;
  }
  if (actionIsCurrent(revision)) showPathFeedback(anchor, 'Copied', 'success');
}

interface ContextCopyTarget {
  kind: 'url' | 'path';
  value: string;
}

let contextCopyTarget: ContextCopyTarget | null = null;
let contextCopyAnchor: HTMLElement | null = null;

/** Keeps the webview menu suppressed unless the pointer names something copyable. */
function prepareContextMenu(event: MouseEvent): void {
  const link = linkAt(event.target);
  const href = link?.getAttribute('href');
  contextCopyAnchor = link;
  if (href && isWebUrl(href)) {
    contextCopyTarget = { kind: 'url', value: href };
    return;
  }

  const path = link ? filePath(link) : null;
  if (path) {
    contextCopyTarget = { kind: 'path', value: path };
    return;
  }

  contextCopyTarget = null;
  contextCopyAnchor = null;
  event.preventDefault();
}

async function copyUrl(url: string): Promise<void> {
  try {
    await writeText(url);
  } catch (error) {
    console.error('Could not copy the URL', error);
  }
}

function contextMenuItems(): UiMenuItem[] {
  const target = contextCopyTarget;
  const anchor = contextCopyAnchor;
  if (!target || !anchor) return [];
  if (target.kind === 'url') {
    return [{ label: 'Copy URL', run: () => void copyUrl(target.value) }];
  }

  const items: UiMenuItem[] = [
    { label: 'Copy Path', run: () => void copyPath(target.value, anchor) },
  ];
  if (canCopyFullPath(target.value)) {
    items.push({
      label: 'Copy Full Path',
      run: () => void copyFullPath(target.value, anchor),
    });
  }
  return items;
}

type PreparedFilePreview =
  | {
      kind: 'ready';
      id: string;
      assetPath: string;
      filename: string;
      sourcePath: string;
      byteLength: number;
    }
  | { kind: 'directory' }
  | { kind: 'busy' };

async function activateFilePath(
  path: string,
  anchor: HTMLElement,
): Promise<void> {
  if (props.copyPaths && !props.remoteProjectPath) {
    await copyPath(path, anchor);
    return;
  }
  if (!props.previewFiles || !props.basePath || filePreviewPending) return;

  filePreviewPending = true;
  const revision = ++feedbackRevision;
  let loading: ReturnType<typeof setTimeout> | undefined;
  try {
    loading = setTimeout(() => {
      if (actionIsCurrent(revision))
        showPathFeedback(anchor, 'Opening…', 'loading');
    }, 200);
    const result = await invokeTraced<PreparedFilePreview>(
      'prepare_file_preview',
      {
        projectPath: props.remoteProjectPath ?? null,
        basePath: props.basePath,
        path: props.resolvePreviewPath?.(path) ?? path,
      },
    );
    clearTimeout(loading);
    if (!actionIsCurrent(revision)) {
      if (result.kind === 'ready') void releaseFilePreview(result.id);
      return;
    }

    if (result.kind === 'directory') {
      if (props.remoteProjectPath) await copyPath(path, anchor);
      else await openLocalPath(path, props.basePath, anchor);
      return;
    }
    if (result.kind === 'busy') {
      showPathFeedback(anchor, 'Can’t open right now', 'error');
      return;
    }

    clearCopied();
    emit(
      'file-preview',
      {
        id: result.id,
        assetPath: result.assetPath,
        filename: result.filename,
        directory: filePreviewDirectoryForPath(
          result.sourcePath,
          props.basePath,
        ),
        byteLength: result.byteLength,
        sourcePath: result.sourcePath,
        projectRoot: props.basePath,
        remoteIdentity: props.remoteProjectPath,
      },
      anchor,
    );
  } catch {
    clearTimeout(loading);
    if (actionIsCurrent(revision)) {
      showPathFeedback(anchor, 'Preview unavailable', 'error');
    }
  } finally {
    filePreviewPending = false;
  }
}

async function activate(event: Event): Promise<void> {
  const action = markdownActionAt(event.target, markdownRoot.value);
  if (action) {
    clearActionHint();
    if (action.kind === 'copyCode') await copyCodeBlock(action.button);
    else openDiagram(action.button);
    return;
  }

  const link = linkAt(event.target);
  if (!link) return;

  // What was written, not what the webview resolved it to: a fragment or a
  // relative link would otherwise read as a link to the app's own address.
  const href = link.getAttribute('href');
  if (href && isWebUrl(href)) {
    event.preventDefault();
    await openWebLink(href);
    return;
  }

  // No non-web Markdown destination may navigate Tau's own webview, including
  // malformed or unsupported destinations.
  event.preventDefault();
  const path = filePath(link);
  const remoteButtonSpace =
    event instanceof KeyboardEvent &&
    event.key === ' ' &&
    props.copyPaths &&
    link.hasAttribute(FILE_PATH_ATTRIBUTE);
  if (
    !path ||
    (!remoteButtonSpace && !isPathOpenGesture(event, window.navigator.platform))
  )
    return;
  if (
    event instanceof MouseEvent &&
    (pointerActivation?.moved ||
      (window.getSelection()?.isCollapsed === false &&
        Boolean(window.getSelection()?.toString())))
  )
    return;
  await activateFilePath(path, link);
}

function handleKeydown(event: KeyboardEvent): void {
  // A copy or expand button is a button: the browser turns Enter and Space
  // into a click, so handling those here as well would act twice.
  if (markdownActionAt(event.target, markdownRoot.value)) return;
  const remotePathButton =
    props.copyPaths &&
    event.key === ' ' &&
    linkAt(event.target)?.hasAttribute(FILE_PATH_ATTRIBUTE);
  if (remotePathButton) event.preventDefault();
  if (event.key === 'Enter' || remotePathButton) void activate(event);
}

function beginPointerActivation(event: PointerEvent): void {
  clearActionHint();
  const link = linkAt(event.target);
  pointerActivation =
    event.button === 0 && link
      ? { link, x: event.clientX, y: event.clientY, moved: false }
      : undefined;
}

function trackPointerActivation(event: PointerEvent): void {
  if (!pointerActivation) return;
  if (
    Math.abs(event.clientX - pointerActivation.x) > 4 ||
    Math.abs(event.clientY - pointerActivation.y) > 4
  )
    pointerActivation.moved = true;
}

function cancelPointerActivation(): void {
  pointerActivation = undefined;
}

function invalidateFeedback(): void {
  feedbackRevision += 1;
  clearCopied();
}

watch(
  () => [
    props.source,
    props.basePath,
    props.remoteProjectPath,
    props.copyPaths,
  ],
  invalidateFeedback,
);
watch(rendered, clearActionHint);

onMounted(() => {
  window.addEventListener('resize', updateFeedbackPosition);
  document.addEventListener('scroll', updateFeedbackPosition, true);
});
onBeforeUnmount(() => {
  mounted = false;
  clearActionHint();
  window.removeEventListener('resize', updateFeedbackPosition);
  document.removeEventListener('scroll', updateFeedbackPosition, true);
  clearCopied();
});
</script>

<style scoped>
.markdown-shell {
  display: contents;
}

.markdown {
  color: var(--text);
  line-height: 1.62;
  cursor: text;
  /* stylelint-disable-next-line property-no-vendor-prefix -- WKWebView needs the prefix before Safari 17.4 */
  -webkit-user-select: text;
  user-select: text;
  overflow-wrap: anywhere;
}

.markdown :deep(> :first-child) {
  margin-top: 0;
}

.markdown :deep(> :last-child) {
  margin-bottom: 0;
}

/* Prose keeps a readable measure without taking width away from figures and
 * structured content that benefit from the whole message column. */
.markdown
  :deep(
    > :where(
      p:not(:has(> img:only-child)),
      ul,
      ol,
      blockquote,
      h1,
      h2,
      h3,
      h4,
      h5,
      h6,
      hr
    )
  ) {
  max-width: 80ch;
}

/* Only transcript messages share these rails; nested structures keep their
 * parent-relative indentation and other Markdown surfaces retain their measure. */
.markdown.transcript-markdown
  :deep(> :is(p, ul, ol, blockquote, h1, h2, h3, h4, h5, h6, hr)) {
  max-width: none;
  margin-right: var(--transcript-content-inset);
  margin-left: var(--transcript-content-inset);
}

.markdown.transcript-markdown :deep(> .code-block pre),
.markdown.transcript-markdown :deep(> .diagram),
.markdown.transcript-markdown :deep(> table :is(th, td)) {
  padding-right: calc(var(--transcript-content-inset) - 1px);
  padding-left: calc(var(--transcript-content-inset) - 1px);
}

.markdown :deep(p),
.markdown :deep(ul),
.markdown :deep(ol),
.markdown :deep(.code-block),
.markdown :deep(.diagram),
.markdown :deep(blockquote) {
  margin: 0.7em 0;
}

.markdown :deep(ul),
.markdown :deep(ol) {
  padding-left: 1.4em;
}

.markdown :deep(li) {
  margin: 0.28em 0;
}

.markdown :deep(li::marker) {
  color: var(--faint);
}

/*
 * A sublist and a loose item's paragraphs are inside an item rather than
 * beside it, so they keep the list's own item spacing instead of picking up
 * the full block margin the shared rule above would give them.
 */
.markdown :deep(li > ul),
.markdown :deep(li > ol) {
  margin: 0.15em 0 0;
}

.markdown :deep(li > p) {
  margin: 0.28em 0;
}

.markdown :deep(li:first-child) {
  margin-top: 0;
}

.markdown :deep(li:last-child) {
  margin-bottom: 0;
}

.markdown :deep(li:has(> input[type='checkbox'])) {
  list-style: none;
}

.markdown :deep(li > input[type='checkbox']) {
  width: 0.95em;
  height: 0.95em;
  margin: 0 0.45em 0 -1.4em;
  opacity: 1;
  vertical-align: -0.1em;
}

.markdown :deep(strong) {
  font-weight: 600;
}

.markdown :deep(:where(h1, h2, h3, h4, h5, h6) strong) {
  font-weight: inherit;
}

.markdown :deep(h1),
.markdown :deep(h2),
.markdown :deep(h3),
.markdown :deep(h4),
.markdown :deep(h5),
.markdown :deep(h6) {
  margin: 1.2em 0 0.55em;
  font-weight: 650;
  line-height: 1.25;
}

.markdown :deep(h1) {
  font-size: 1.35em;
}

.markdown :deep(h2) {
  font-size: 1.2em;
}

.markdown :deep(h3) {
  font-size: 1.08em;
}

/*
 * Past the third level the size has run out, so the deeper headings are said
 * with weight and colour instead: browser defaults shrink h5 and h6 below the
 * body text they introduce.
 */
.markdown :deep(h4) {
  font-size: 1em;
}

.markdown :deep(h5) {
  font-size: 0.95em;
  font-weight: 600;
}

.markdown :deep(h6) {
  color: var(--muted);
  font-size: 0.9em;
  font-weight: 600;
}

/*
 * A heading that opens a section under another heading needs no gap for the
 * text between them, because there is none.
 */
.markdown
  :deep(:where(h1, h2, h3, h4, h5, h6) + :where(h1, h2, h3, h4, h5, h6)) {
  margin-top: 0.6em;
}

.markdown :deep(hr) {
  margin: 1.2em 0;
  border: 0;
  border-top: 1px solid var(--border);
}

.markdown :deep(img) {
  max-width: 100%;
  height: auto;
  border-radius: 6px;
}

.markdown :deep(del) {
  color: var(--muted);
}

.markdown :deep(kbd) {
  padding: 0.1em 0.35em;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--sunk);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 0.85em;
}

.markdown :deep(code) {
  padding: 0.12em 0.3em;
  border-radius: 4px;
  background: var(--sunk);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 0.88em;
}

.markdown :deep(pre) {
  margin: 0;
  padding: 11px 12px;
  overflow-x: auto;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: var(--sunk);
  line-height: 1.5;
  tab-size: 2;
}

.markdown :deep(.tau-highlight),
.markdown :deep(.tau-highlight span) {
  color: var(--tau-code-light);
  font-style: var(--tau-code-light-font-style, normal);
  font-weight: var(--tau-code-light-font-weight, inherit);
  text-decoration: var(--tau-code-light-text-decoration, none);
}

@media (prefers-color-scheme: dark) {
  .markdown :deep(.tau-highlight),
  .markdown :deep(.tau-highlight span) {
    color: var(--tau-code-dark);
    font-style: var(--tau-code-dark-font-style, normal);
    font-weight: var(--tau-code-dark-font-weight, inherit);
    text-decoration: var(--tau-code-dark-text-decoration, none);
  }
}

.markdown :deep(.diagram) {
  position: relative;
  width: 100%;
  padding: 4px;
  border: 1px solid var(--border);
  border-radius: 9px;
}

/*
 * Centred in the message column, and held to it rather than widening it: a
 * diagram wider than the column scales down whole, which is how a picture is
 * read, instead of scrolling sideways the way its source would.
 */
.markdown :deep(.diagram > svg) {
  display: block;
  max-width: 100%;
  height: auto;
  margin: 0 auto;
}

.markdown :deep(.code-block) {
  position: relative;
}

.markdown :deep(.diagram-expand) {
  display: grid;
  position: absolute;
  top: 8px;
  right: 8px;
  padding: 4px;
  border-radius: 4px;
  opacity: 0;
  background: var(--canvas);
  color: var(--muted);
  font-size: 13px;
  cursor: default;
  /* stylelint-disable-next-line property-no-vendor-prefix -- WKWebView needs the prefix before Safari 17.4 */
  -webkit-user-select: none;
  user-select: none;
}

.markdown :deep(.diagram:hover .diagram-expand) {
  opacity: 0.45;
}

.markdown :deep(.diagram .diagram-expand:focus-visible),
.markdown :deep(.diagram:hover .diagram-expand:hover) {
  outline: 0;
  opacity: 1;
}

.markdown :deep(.diagram-expand svg) {
  display: block;
  width: 1em;
  height: 1em;
  fill: currentcolor;
}

.markdown :deep(.code-block[data-tau-lang]::before) {
  content: attr(data-tau-lang);
  position: absolute;
  top: 10px;
  right: 30px;
  opacity: 0;
  color: var(--muted);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: var(--text-xs);
  line-height: 1;
}

.markdown :deep(.code-block[data-tau-lang]:hover::before) {
  opacity: 0.7;
}

.markdown :deep(.code-copy) {
  display: grid;
  position: absolute;
  top: 5px;
  right: 5px;
  padding: 4px;
  border-radius: 4px;
  opacity: 0;
  background: transparent;
  color: var(--muted);
  font-size: 13px;
  cursor: default;
  /* stylelint-disable-next-line property-no-vendor-prefix -- WKWebView needs the prefix before Safari 17.4 */
  -webkit-user-select: none;
  user-select: none;
}

.markdown :deep(.code-block:hover .code-copy) {
  opacity: 0.45;
}

/*
 * Each of these has to carry the block as well: `.code-block:hover .code-copy`
 * above is the more specific selector, so a bare `.code-copy:hover` would lose
 * to it and the icon would never brighten. The copied state is hover-scoped
 * for the same reason it is revealed by hover — the button belongs to the
 * block under the pointer, and leaving takes the acknowledgement with it.
 */
.markdown :deep(.code-block .code-copy:focus-visible),
.markdown :deep(.code-block:hover .code-copy:hover),
.markdown :deep(.code-block:hover .code-copy[data-copied]) {
  outline: 0;
  opacity: 1;
}

.markdown :deep(.code-copy svg) {
  display: block;
  width: 1em;
  height: 1em;
  fill: currentcolor;
}

.markdown :deep(.code-copy .check),
.markdown :deep(.code-copy[data-copied] .copy) {
  display: none;
}

.markdown :deep(.code-copy[data-copied] .check) {
  display: block;
}

.markdown :deep(pre code) {
  padding: 0;
  background: transparent;
}

.markdown :deep(blockquote) {
  padding-left: 14px;
  border-left: 2px solid var(--border);
  color: var(--muted);
}

.markdown :deep(blockquote blockquote) {
  margin: 0.4em 0;
}

/*
 * A table is laid out as a block so that a wider one scrolls within the text
 * rather than stretching whatever holds it; `max-content` is what keeps the
 * columns at their natural width instead of collapsing to the space left.
 * Separate borders are what let the table carry a single outer rule and a
 * radius, which collapsed borders hand to the cells instead.
 */
.markdown :deep(table) {
  display: block;
  width: max-content;
  max-width: 100%;
  margin: 0.7em 0;
  overflow-x: auto;
  border-spacing: 0;
  border-collapse: separate;
  border: 1px solid var(--border);
  border-radius: 8px;
  font-size: 0.94em;
  overflow-wrap: normal;
}

.markdown :deep(th),
.markdown :deep(td) {
  padding: 6px 12px;
}

.markdown :deep(thead th) {
  border-bottom: 1px solid var(--border);
}

.markdown :deep(tbody tr + tr > td) {
  border-top: 1px solid var(--border);
}

.markdown :deep(th) {
  background: var(--sunk);
  font-weight: 600;
}

.markdown :deep(thead th:first-child) {
  border-top-left-radius: 8px;
}

.markdown :deep(thead th:last-child) {
  border-top-right-radius: 8px;
}

.markdown :deep(th:not([align])),
.markdown :deep(td:not([align])) {
  text-align: left;
}

.markdown :deep(a) {
  color: var(--link);
  cursor: pointer;
  text-decoration-thickness: 1px;
  text-underline-offset: 2px;
}

.markdown :deep(.file-link) {
  text-decoration: none;
}

.markdown :deep(.file-link:hover),
.markdown :deep(.file-link:focus-visible) {
  outline: 0;
  text-decoration: underline;
}

.path-feedback {
  position: fixed;
  z-index: 1000;
  box-sizing: border-box;
  max-width: min(240px, calc(100vw - 16px));
  padding: 5px 8px;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--panel-raised);
  box-shadow: 0 8px 20px var(--shadow-soft);
  color: var(--text);
  font-size: var(--text-xs);
  line-height: 1.3;
  white-space: normal;
  overflow-wrap: anywhere;
  pointer-events: none;
}

.path-feedback.error {
  color: var(--danger);
}

.markdown :deep(a),
.markdown :deep(img) {
  -webkit-user-drag: none;
}
</style>
