import { describe, expect, it, vi } from 'vitest';
import { createSSRApp, h, type VNode } from 'vue';
import { renderToString } from 'vue/server-renderer';

import type { SessionController } from '../composables/state';
import { rememberAttachmentPreviews } from '../lib/attachment-references';

import AttachmentMessage from './AttachmentMessage.vue';

vi.mock('./ui/MarkdownText.vue', () => ({
  default: {
    props: ['source'],
    render(this: { source: string }): VNode {
      return h('p', this.source);
    },
  },
}));

const suffix =
  'Attached files:\n/tmp/tau-attachments-42-abcdef/12345678-abcd-4abc-8abc-123456789abc/1-screenshot.png';

function render(source: string, sessionKey?: string): Promise<string> {
  return renderToString(
    createSSRApp({
      render: () => h(AttachmentMessage, { source, sessionKey }),
    }),
  );
}

describe('sent attachment message', () => {
  it('renders history as filename chips without path links or draft controls', async () => {
    const html = await render(suffix);
    expect(html).toContain('1-screenshot.png');
    expect(html).toContain('file-label');
    expect(html).not.toContain('/tmp/');
    expect(html).not.toContain('Attached files:');
    expect(html).not.toContain('href=');
    expect(html).not.toContain('Remove ');
    expect(html).not.toContain('Preview ');
  });

  it('shows ephemeral thumbnails before text without opening a sent viewer', async () => {
    const controller = {
      key: 'render-owner',
      runtimeId: 'runtime',
      generation: 1,
    } as SessionController;
    rememberAttachmentPreviews(controller, suffix, [
      {
        id: 'photo',
        name: 'Original screenshot.png',
        size: 10,
        thumbnail: 'data:image/png;base64,aGVsbG8=',
        image: 'full-image',
      },
    ]);
    const html = await render(`Look here\n\n${suffix}`, controller.key);
    expect(html).toContain('Original screenshot.png');
    expect(html).toContain('data:image/png;base64,aGVsbG8=');
    expect(html.indexOf('sent-attachments')).toBeLessThan(
      html.indexOf('Look here'),
    );
    expect(html).not.toContain('/tmp/');
    expect(html).not.toContain('full-image');
    expect(html).not.toContain('Preview Original');
    expect(html).not.toContain('Remove Original');
  });
});
