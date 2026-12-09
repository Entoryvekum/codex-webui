// The scroller fills the conversation pane; the composer covers its lower part.
// Reserve the composer's measured height so the last message remains visible.
export function mountConversationLayout({
  scroller,
  composer,
  onResize,
  ResizeObserver = scroller.ownerDocument.defaultView.ResizeObserver,
}) {
  const shell = scroller.parentElement,
    view = scroller.ownerDocument.defaultView;
  let viewport = '';
  const update = () => {
    const height = `${Math.ceil(composer.getBoundingClientRect().height)}px`;
    // Overlay scrollbars have no layout width, but still need a clear track.
    const gutter = `${Math.max(0, scroller.offsetWidth - scroller.clientWidth) || 12}px`;
    const size = `${scroller.clientWidth}:${scroller.clientHeight}`;
    if (
      viewport === size &&
      shell.style.getPropertyValue('--composer-height') === height &&
      shell.style.getPropertyValue('--conversation-scrollbar-width') === gutter
    )
      return;
    viewport = size;
    shell.style.setProperty('--composer-height', height);
    shell.style.setProperty('--conversation-scrollbar-width', gutter);
    onResize?.();
  };
  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(update) : null;
  observer?.observe(composer);
  observer?.observe(scroller, { box: 'border-box' });
  view.addEventListener('resize', update);
  update();
  return {
    update,
    dispose() {
      observer?.disconnect();
      view.removeEventListener('resize', update);
    },
  };
}
