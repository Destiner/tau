import { afterEach, describe, expect, it, vi } from 'vitest';

import installIosViewport from './ios-viewport';

function fixture(visualViewport?: EventTarget): {
  properties: Map<string, string>;
  attributes: Map<string, string>;
  window: EventTarget;
} {
  const properties = new Map<string, string>();
  const attributes = new Map<string, string>();
  const window = Object.assign(new EventTarget(), { visualViewport });
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', {
    documentElement: {
      setAttribute: attributes.set.bind(attributes),
      removeAttribute: attributes.delete.bind(attributes),
      style: {
        setProperty: properties.set.bind(properties),
        removeProperty: properties.delete.bind(properties),
      },
    },
  });
  return { properties, attributes, window };
}

afterEach(() => vi.unstubAllGlobals());

describe('installIosViewport', () => {
  it('clears iOS geometry and stops tracking the viewport on cleanup', () => {
    const viewport = Object.assign(new EventTarget(), {
      height: 310,
      offsetTop: 64,
      scale: 1,
    });
    const { properties, attributes, window } = fixture(viewport);
    const cleanup = installIosViewport();
    cleanup();
    viewport.dispatchEvent(new Event('resize'));
    viewport.dispatchEvent(new Event('scroll'));
    window.dispatchEvent(new Event('resize'));
    expect(attributes.has('data-tau-ios')).toBe(false);
    expect(properties.size).toBe(0);
  });

  it('keeps the CSS fallback when the visual viewport API is unavailable', () => {
    const { properties, attributes } = fixture();
    const cleanup = installIosViewport();
    expect(attributes.has('data-tau-ios')).toBe(true);
    expect(properties.size).toBe(0);
    cleanup();
    expect(attributes.has('data-tau-ios')).toBe(false);
  });

  it('does not reflow the app while pinch zoomed', () => {
    const viewport = Object.assign(new EventTarget(), {
      height: 844,
      offsetTop: 0,
      scale: 1,
    });
    const { properties } = fixture(viewport);
    const cleanup = installIosViewport();
    Object.assign(viewport, { height: 422, offsetTop: 80, scale: 2 });
    viewport.dispatchEvent(new Event('resize'));
    viewport.dispatchEvent(new Event('scroll'));
    expect(properties.get('--tau-viewport-height')).toBe('844px');
    expect(properties.get('--tau-viewport-top')).toBe('0px');
    cleanup();
  });
});
