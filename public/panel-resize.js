const WIDTH_KEY = 'codex-webui-panel-widths';
const LIMITS = { left: [220, 520], right: [280, 800] };
const MAIN_MIN_WIDTH = 440;
const clamp = (value, min, max) => Math.min(Math.max(value, min), max);

// Widths are preferences, independent of conversation state. Keep the main pane
// readable and leave mobile/overlay panels under their existing CSS rules.
export function mountPanelResize({ root, storage, onResize = () => {} }) {
  const document = root.ownerDocument,
    view = document.defaultView;
  const body = document.body,
    styles = document.documentElement.style;
  const handles = [...root.querySelectorAll('[data-resize-panel]')];
  let preferred = {},
    drag = null,
    widths = {},
    ranges = {};
  try {
    const saved = JSON.parse(storage.getItem(WIDTH_KEY) || '{}');
    for (const side of ['left', 'right'])
      if (Number.isFinite(saved?.[side])) preferred[side] = clamp(saved[side], ...LIMITS[side]);
  } catch {}

  function enabled(handle) {
    const mobile =
      view.innerWidth <= 720 || document.documentElement.classList.contains('mobile-device');
    if (mobile || handle.parentElement.hidden) return false;
    return handle.dataset.resizePanel === 'left'
      ? !body.classList.contains('sidebar-hidden')
      : view.innerWidth > 1200;
  }
  function update() {
    const viewport = view.innerWidth;
    const leftOpen = handles.some(
      (handle) => handle.dataset.resizePanel === 'left' && enabled(handle),
    );
    const rightOpen = handles.some(
      (handle) => handle.dataset.resizePanel === 'right' && enabled(handle),
    );
    const [leftMin, leftMax] = LIMITS.left;
    const [rightMin, rightMax] = LIMITS.right;
    ranges.left = [
      leftMin,
      Math.max(leftMin, Math.min(leftMax, viewport - MAIN_MIN_WIDTH - (rightOpen ? rightMin : 0))),
    ];
    const left = clamp(preferred.left ?? 275, ...ranges.left);
    ranges.right = [
      rightMin,
      Math.max(rightMin, Math.min(rightMax, viewport - MAIN_MIN_WIDTH - (leftOpen ? left : 0))),
    ];
    const review =
      body.classList.contains('review-split-open') && body.classList.contains('side-panel-open');
    const right = clamp(
      preferred.right ?? (review ? Math.min(viewport * 0.4, 560) : 340),
      ...ranges.right,
    );
    const changed = widths.left !== left || widths.right !== right;
    widths = { left, right };
    styles.setProperty('--sidebar-preferred-w', `${left}px`);
    styles.setProperty('--right-panel-preferred-w', `${right}px`);
    for (const handle of handles) {
      const side = handle.dataset.resizePanel;
      const active = enabled(handle);
      handle.tabIndex = active ? 0 : -1;
      handle.setAttribute('aria-disabled', String(!active));
      handle.setAttribute('aria-valuemin', String(ranges[side][0]));
      handle.setAttribute('aria-valuemax', String(ranges[side][1]));
      handle.setAttribute('aria-valuenow', String(Math.round(widths[side])));
    }
    if (drag && !enabled(drag.handle)) finish(false);
    if (changed) onResize();
  }
  function persist() {
    if (Object.keys(preferred).length) storage.setItem(WIDTH_KEY, JSON.stringify(preferred));
    else storage.removeItem(WIDTH_KEY);
  }
  function finish(commit) {
    if (!drag) return;
    const current = drag;
    drag = null;
    if (!commit) preferred = current.previous;
    else if (current.changed) persist();
    body.classList.remove('resizing-panels');
    if (current.handle.hasPointerCapture?.(current.pointerId))
      current.handle.releasePointerCapture(current.pointerId);
    update();
  }
  function setWidth(side, value) {
    preferred[side] = Math.round(clamp(value, ...ranges[side]));
    update();
  }
  function start(event) {
    const handle = event.currentTarget;
    if (event.button !== 0 || event.isPrimary === false || !enabled(handle)) return;
    event.preventDefault();
    finish(true);
    const side = handle.dataset.resizePanel;
    body.classList.add('resizing-panels');
    drag = {
      handle,
      side,
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth: handle.parentElement.getBoundingClientRect().width || widths[side],
      previous: { ...preferred },
      changed: false,
    };
    handle.focus({ preventScroll: true });
    handle.setPointerCapture?.(event.pointerId);
  }
  function move(event) {
    if (!drag || event.pointerId !== drag.pointerId) return;
    event.preventDefault();
    const delta = (event.clientX - drag.startX) * (drag.side === 'left' ? 1 : -1);
    if (!delta && !drag.changed) return;
    drag.changed = true;
    setWidth(drag.side, drag.startWidth + delta);
  }
  function end(event) {
    if (event.pointerId === drag?.pointerId) finish(true);
  }
  function reset(event) {
    const handle = event.currentTarget;
    if (!enabled(handle)) return;
    finish(false);
    delete preferred[handle.dataset.resizePanel];
    persist();
    update();
  }
  function key(event) {
    if (event.key === 'Escape' && drag) {
      event.preventDefault();
      finish(false);
      return;
    }
    const handle = event.target;
    if (!handles.includes(handle) || !enabled(handle)) return;
    const side = handle.dataset.resizePanel;
    let width;
    if (event.key === 'Home') width = ranges[side][0];
    else if (event.key === 'End') width = ranges[side][1];
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      const direction = (event.key === 'ArrowRight' ? 1 : -1) * (side === 'left' ? 1 : -1);
      width = widths[side] + direction * (event.shiftKey ? 50 : 10);
    } else return;
    event.preventDefault();
    setWidth(side, width);
    persist();
  }
  const blur = () => finish(true);
  const resize = () => {
    finish(false);
    update();
  };
  for (const handle of handles) {
    handle.addEventListener('pointerdown', start);
    handle.addEventListener('dblclick', reset);
    handle.addEventListener('lostpointercapture', end);
  }
  document.addEventListener('pointermove', move);
  document.addEventListener('pointerup', end);
  document.addEventListener('pointercancel', end);
  document.addEventListener('keydown', key);
  view.addEventListener('blur', blur);
  view.addEventListener('resize', resize);
  const observer = new view.MutationObserver(update);
  observer.observe(body, { attributes: true, attributeFilter: ['class'] });
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
  update();
  return {
    dispose() {
      finish(false);
      observer.disconnect();
      for (const handle of handles) {
        handle.removeEventListener('pointerdown', start);
        handle.removeEventListener('dblclick', reset);
        handle.removeEventListener('lostpointercapture', end);
      }
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', end);
      document.removeEventListener('pointercancel', end);
      document.removeEventListener('keydown', key);
      view.removeEventListener('blur', blur);
      view.removeEventListener('resize', resize);
    },
  };
}
