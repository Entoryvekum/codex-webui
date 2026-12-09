import { expect, test } from 'bun:test';
import { JSDOM } from 'jsdom';
import { mountPanelResize } from '../public/panel-resize.js';

const KEY = 'codex-webui-panel-widths';

function fixture(saved?: string) {
  const dom = new JSDOM(`<body class="side-panel-open"><div id="app">
    <aside><span data-resize-panel="left"></span></aside>
    <aside><span data-resize-panel="right"></span></aside>
    <aside hidden><span data-resize-panel="right"></span></aside>
  </div></body>`);
  const { document } = dom.window;
  const handles = [...document.querySelectorAll<HTMLElement>('[data-resize-panel]')];
  const values = new Map(saved === undefined ? [] : [[KEY, saved]]);
  let captures = new Set<number>(),
    changes = 0;
  for (const handle of handles) {
    handle.setPointerCapture = (id) => {
      captures.add(id);
    };
    handle.hasPointerCapture = (id) => captures.has(id);
    handle.releasePointerCapture = (id) => {
      captures.delete(id);
    };
  }
  Object.defineProperty(dom.window, 'innerWidth', { value: 1600, writable: true });
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, raw: string) => {
      values.set(key, raw);
    },
    removeItem: (key: string) => {
      values.delete(key);
    },
  };
  const resize = mountPanelResize({
    root: document.querySelector('#app'),
    storage,
    onResize: () => changes++,
  });
  const pointer = (target: EventTarget, type: string, x = 0, id = 1, button = 0) => {
    const event = new dom.window.MouseEvent(type, {
      bubbles: true,
      cancelable: true,
      clientX: x,
      button,
    });
    Object.defineProperty(event, 'pointerId', { value: id });
    target.dispatchEvent(event);
  };
  const key = (target: EventTarget, value: string) =>
    target.dispatchEvent(
      new dom.window.KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true }),
    );
  return {
    dom,
    document,
    handles,
    values,
    pointer,
    key,
    width: (side: string) =>
      document.documentElement.style.getPropertyValue(
        side === 'left' ? '--sidebar-preferred-w' : '--right-panel-preferred-w',
      ),
    viewport(width: number) {
      dom.window.innerWidth = width;
      dom.window.dispatchEvent(new dom.window.Event('resize'));
    },
    captures: () => captures.size,
    changes: () => changes,
    dispose: () => {
      resize.dispose();
      dom.window.close();
    },
    controller: resize,
  };
}

test('drags the sidebar, captures the pointer, and saves only the completed gesture', () => {
  const f = fixture();
  try {
    f.pointer(f.handles[0], 'pointerdown', 275);
    f.pointer(f.document, 'pointermove', 395, 2);
    expect(f.width('left')).toBe('275px');
    f.pointer(f.document, 'pointermove', 395);
    expect(f.width('left')).toBe('395px');
    f.pointer(f.document, 'pointermove', 275);
    expect(f.width('left')).toBe('275px');
    f.pointer(f.document, 'pointermove', 395);
    expect(f.values.has(KEY)).toBe(false);
    expect(f.captures()).toBe(1);
    f.pointer(f.document, 'pointerup', 395);
    expect(JSON.parse(f.values.get(KEY)!)).toEqual({ left: 395 });
    expect(f.captures()).toBe(0);
    expect(f.document.body.classList.contains('resizing-panels')).toBe(false);
  } finally {
    f.dispose();
  }
});

test('Escape cancels a drag without overwriting the saved preference', () => {
  const f = fixture(JSON.stringify({ left: 320 }));
  try {
    f.pointer(f.handles[0], 'pointerdown', 320);
    f.pointer(f.document, 'pointermove', 460);
    expect(f.width('left')).toBe('460px');
    f.key(f.document, 'Escape');
    expect(f.width('left')).toBe('320px');
    expect(JSON.parse(f.values.get(KEY)!)).toEqual({ left: 320 });
    expect(f.captures()).toBe(0);
  } finally {
    f.dispose();
  }
});

test('right panels resize in the opposite direction and share their saved width', async () => {
  const f = fixture();
  try {
    f.pointer(f.handles[1], 'pointerdown', 1260);
    f.pointer(f.document, 'pointermove', 1160);
    f.pointer(f.document, 'pointerup', 1160);
    expect(f.width('right')).toBe('440px');
    expect(JSON.parse(f.values.get(KEY)!)).toEqual({ right: 440 });
    f.handles[1].parentElement!.hidden = true;
    f.handles[2].parentElement!.hidden = false;
    f.document.body.className = 'summary-panel-open';
    await Promise.resolve();
    expect(f.handles[2].getAttribute('aria-valuenow')).toBe('440');
    f.key(f.handles[2], 'ArrowLeft');
    expect(f.width('right')).toBe('450px');
  } finally {
    f.dispose();
  }
});

test('keyboard bounds reserve room for the main pane and reset restores the default', () => {
  const f = fixture();
  try {
    f.viewport(1280);
    f.key(f.handles[0], 'End');
    f.key(f.handles[1], 'End');
    expect(f.width('left')).toBe('520px');
    expect(f.width('right')).toBe('320px');
    expect(f.handles[1].getAttribute('aria-valuemax')).toBe('320');
    f.handles[0].dispatchEvent(new f.dom.window.MouseEvent('dblclick', { bubbles: true }));
    f.handles[1].dispatchEvent(new f.dom.window.MouseEvent('dblclick', { bubbles: true }));
    expect(f.width('left')).toBe('275px');
    expect(f.width('right')).toBe('340px');
    expect(f.values.has(KEY)).toBe(false);
  } finally {
    f.dispose();
  }
});

test('temporary viewport limits preserve saved widths and disable overlay/mobile handles', async () => {
  const raw = JSON.stringify({ left: 400, right: 700 });
  const f = fixture(raw);
  try {
    f.viewport(2000);
    expect(f.width('right')).toBe('700px');
    f.viewport(1300);
    expect(f.width('right')).toBe('460px');
    f.viewport(1100);
    expect(f.handles[1].tabIndex).toBe(-1);
    f.key(f.handles[1], 'ArrowLeft');
    f.viewport(390);
    expect(f.handles[0].tabIndex).toBe(-1);
    f.key(f.handles[0], 'End');
    f.viewport(2000);
    expect(f.width('left')).toBe('400px');
    expect(f.width('right')).toBe('700px');
    expect(f.values.get(KEY)).toBe(raw);
    f.document.body.classList.add('sidebar-hidden');
    await Promise.resolve();
    expect(f.handles[0].getAttribute('aria-disabled')).toBe('true');
    expect(f.width('right')).toBe('700px');
  } finally {
    f.dispose();
  }
});

test('disposal cancels an unfinished gesture and removes pointer and keyboard listeners', () => {
  const f = fixture('invalid JSON');
  try {
    f.pointer(f.handles[0], 'pointerdown', 275);
    f.pointer(f.document, 'pointermove', 400);
    f.controller.dispose();
    expect(f.width('left')).toBe('275px');
    expect(f.captures()).toBe(0);
    const changes = f.changes();
    f.key(f.handles[0], 'End');
    f.pointer(f.document, 'pointermove', 500);
    expect(f.changes()).toBe(changes);
    expect(f.values.get(KEY)).toBe('invalid JSON');
  } finally {
    f.dispose();
  }
});
