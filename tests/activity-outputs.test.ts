import { expect, test } from 'bun:test';
import { JSDOM } from 'jsdom';
import { createActivityOutputs } from '../public/conversation/activity-outputs.js';

test('a thousand collapsed outputs keep no hidden output DOM or rendered string copies', () => {
  const dom = new JSDOM('<main></main>');let paints = 0;
  try {
    const cache = createActivityOutputs((out, item) => { paints++;out.textContent = item.output });
    const root = dom.window.document.querySelector('main')!;
    for (let index = 0; index < 1000; index++) {
      const row = dom.window.document.createElement('div'), out = dom.window.document.createElement('div');root.append(row, out);
      cache.update(row, out, { output: 'source content '.repeat(1000) }, {});cache.sync(row, false);
      expect(out.childNodes.length).toBe(0);
    }
    expect(paints).toBe(0);expect(root.textContent).toBe('');
  } finally { dom.window.close() }
});

test('opening renders the latest snapshot; closing releases the tree and permits reopening', () => {
  const dom = new JSDOM('<div id="row"></div><div id="out"></div>');let paints = 0;
  try {
    const row = dom.window.document.querySelector('#row')!, out = dom.window.document.querySelector('#out')! as HTMLElement;
    const cache = createActivityOutputs((node, item) => { paints++;node.innerHTML = '<pre></pre>';node.firstElementChild.textContent = item.output;node.dataset.outputKind = 'command';node.dataset.renderedReasoning = 'cached rendering' });
    for (let i = 0; i < 50; i++) { cache.update(row, out, { output: `version ${i}` }, {});cache.sync(row, false) }
    expect(paints).toBe(0);cache.sync(row, true);expect(paints).toBe(1);expect(out.textContent).toBe('version 49');
    cache.sync(row, true);expect(paints).toBe(1);
    cache.sync(row, false);expect(out.childNodes.length).toBe(0);expect(out.dataset.outputKind).toBeUndefined();expect(out.dataset.renderedReasoning).toBeUndefined();
    cache.sync(row, true);expect(paints).toBe(2);expect(out.textContent).toBe('version 49');
    cache.remove(row);cache.sync(row, true);expect(out.childNodes.length).toBe(0);expect(paints).toBe(2);
  } finally { dom.window.close() }
});
