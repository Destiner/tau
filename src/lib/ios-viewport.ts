export default function installIosViewport(): () => void {
  const root = document.documentElement;
  const viewport = window.visualViewport;
  const heightProperty = '--tau-viewport-height';
  const topProperty = '--tau-viewport-top';

  function update(): void {
    if (!viewport || viewport.height <= 0) return;
    // Let users pan over the existing layout when they pinch to zoom.
    if (viewport.scale > 1) return;
    root.style.setProperty(heightProperty, `${viewport.height}px`);
    root.style.setProperty(topProperty, `${viewport.offsetTop}px`);
  }

  root.setAttribute('data-tau-ios', '');
  update();
  viewport?.addEventListener('resize', update);
  viewport?.addEventListener('scroll', update);
  if (viewport) window.addEventListener('resize', update);

  return () => {
    viewport?.removeEventListener('resize', update);
    viewport?.removeEventListener('scroll', update);
    if (viewport) window.removeEventListener('resize', update);
    root.style.removeProperty(heightProperty);
    root.style.removeProperty(topProperty);
    root.removeAttribute('data-tau-ios');
  };
}
