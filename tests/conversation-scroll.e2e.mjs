import { readFileSync } from 'node:fs';
import { chromium } from 'playwright';
import { launchOptions } from './browser-runtime.mjs';

// Real layout with production HTML, CSS and the layout observer. No server,
// account, app startup, or model/provider requests are involved.
const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const html = read('../public/index.html')
  .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
  .replace(/<link\b[^>]*>/gi, '');
const source = read('../public/conversation/layout.js').replace('export function', 'function');
const stylesheet = await Bun.build({
  entrypoints: [new URL('../public/style.css', import.meta.url).pathname],
  target: 'browser',
  write: false,
});
if (!stylesheet.success) throw new Error(`CSS build failed: ${stylesheet.logs.join('\n')}`);
const css = await stylesheet.outputs.find((output) => output.path.endsWith('.css')).text();
const browser = await chromium.launch(launchOptions());
const results = [];
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.route('**/*', (route) => route.abort());
  await page.setContent(html);
  await page.addStyleTag({ content: css });
  await page.evaluate(() => {
    document.body.classList.add('sidebar-hidden');
    document.querySelector('#composerProjectButton').hidden = true;
    const root = document.querySelector('#conversation');
    root.replaceChildren();
    for (let index = 0; index < 100; index++) {
      const item = document.createElement('article');
      item.className = 'turn';
      item.textContent = `Message ${index}: conversation scrolling layout fixture.`;
      root.append(item);
    }
  });
  await page.addScriptTag({
    content:
      source +
      '\nglobalThis.layout=mountConversationLayout({scroller:document.querySelector("#conversation"),composer:document.querySelector(".composer-dock"),onResize(){const root=document.querySelector("#conversation");root.scrollTop=root.scrollHeight}});',
  });
  for (const viewport of [
    { width: 1280, height: 800 },
    { width: 390, height: 844 },
    { width: 640, height: 360 },
  ]) {
    await page.setViewportSize(viewport);
    for (const height of [54, 190]) {
      await page.evaluate((height) => {
        document.querySelector('#prompt').style.height = `${height}px`;
      }, height);
      await page.waitForFunction(() => {
        const shell = document.querySelector('.conversation-shell'),
          dock = document.querySelector('.composer-dock');
        return (
          parseFloat(shell.style.getPropertyValue('--composer-height')) ===
          Math.ceil(dock.getBoundingClientRect().height)
        );
      });
      const result = await page.evaluate(() => {
        const root = document.querySelector('#conversation');
        root.scrollTop = root.scrollHeight;
        const shell = document.querySelector('.conversation-shell').getBoundingClientRect(),
          scroll = root.getBoundingClientRect(),
          dock = document.querySelector('.composer-dock').getBoundingClientRect(),
          last = root.lastElementChild.getBoundingClientRect();
        return {
          viewport: { width: innerWidth, height: innerHeight },
          fullHeight: Math.abs(scroll.bottom - shell.bottom) < 1,
          composerAtBottom: Math.abs(dock.bottom - shell.bottom) < 1,
          lastMessageVisible: last.bottom <= dock.top + 1,
          clearScrollbarTrack: dock.right < scroll.right - 1,
          horizontalOverflow: document.documentElement.scrollWidth > innerWidth,
        };
      });
      results.push(result);
      if (
        !result.fullHeight ||
        !result.composerAtBottom ||
        !result.lastMessageVisible ||
        !result.clearScrollbarTrack ||
        result.horizontalOverflow
      )
        throw new Error(JSON.stringify(result));
    }
  }
  console.log(JSON.stringify(results, null, 2));
} finally {
  await browser.close();
}
