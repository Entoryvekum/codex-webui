import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { mountProfileTransfer } from '../public/profile-transfer.js';

const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const flush = async () => {
  for (let i = 0; i < 15; i++) await Promise.resolve();
};
function fixture(profile: string | null = null, handler?: any, canNavigate = () => true) {
  const dom = new JSDOM(html, { url: 'http://localhost' });
  const dialog = dom.window.document.querySelector('#profileCopyDialog') as HTMLDialogElement;
  dialog.showModal = () => dialog.setAttribute('open', '');
  dialog.close = () => {
    dialog.removeAttribute('open');
    dialog.dispatchEvent(new dom.window.Event('close'));
  };
  let idle = true;
  const calls: any[] = [],
    navigations: string[] = [];
  const copy = mountProfileTransfer({
    dialog,
    profile,
    translate: (text) => text,
    canCopy: () => idle,
    navigate: (path) => navigations.push(path),
    canNavigate,
    fetch: async (url, options) => {
      calls.push({ url, options });
      if (handler) return handler(url, options);
      if (url.startsWith('/api/profiles'))
        return Response.json({
          data: [
            { profile: null, modelProvider: 'openai' },
            { profile: 'relay', modelProvider: 'relay-provider' },
          ],
        });
      const body = JSON.parse(options.body);
      return Response.json({
        profile: body.targetProfile,
        thread: { id: 'new-thread' },
        model: 'old-model',
      });
    },
  });
  return {
    dom,
    dialog,
    copy,
    calls,
    navigations,
    setIdle(value) {
      idle = value;
    },
    submit() {
      dialog
        .querySelector('form')!
        .dispatchEvent(new dom.window.Event('submit', { cancelable: true, bubbles: true }));
    },
    close() {
      dom.window.close();
    },
  };
}

test('loads destination profiles and copies the selected conversation before navigating', async () => {
  const f = fixture();
  try {
    await f.copy.open({ id: 'source', name: '<script>Title</script>' });
    const select = f.dialog.querySelector('select')!;
    expect([...select.options].map((option) => option.value)).toEqual(['relay']);
    expect(f.dialog.querySelector('[data-copy-title]')!.textContent).toBe('<script>Title</script>');
    f.submit();
    await flush();
    const body = JSON.parse(f.calls[1].options.body);
    expect(body).toMatchObject({ threadId: 'source', targetProfile: 'relay' });
    expect(body.operationId).toMatch(/^[A-Za-z0-9_-]{16,128}$/);
    expect(f.navigations).toEqual(['/?profile=relay&thread=new-thread']);
    expect(f.calls).toHaveLength(2);
  } finally {
    f.close();
  }
});

test('default profile routing clears the source profile instead of retaining it', async () => {
  const f = fixture('relay');
  try {
    await f.copy.open({ id: 'source' });
    f.submit();
    await flush();
    expect(f.calls[1].url).toBe('/api/thread/copy-profile?profile=relay');
    expect(JSON.parse(f.calls[1].options.body).targetProfile).toBeNull();
    expect(f.navigations).toEqual(['/?thread=new-thread']);
  } finally {
    f.close();
  }
});

test('a draft or active conversation can keep its page open and use the completed copy link', async () => {
  const f = fixture(null, undefined, () => false);
  try {
    await f.copy.open({ id: 'source' });
    f.submit();
    await flush();
    expect(f.navigations).toEqual([]);
    expect(f.dialog.querySelector('a')!.getAttribute('href')).toBe(
      '/?profile=relay&thread=new-thread',
    );
    expect(f.dialog.querySelector('[data-copy-status]')!.textContent).toBe('Chat copied');
  } finally {
    f.close();
  }
});

test('busy chats cannot open the dialog or submit after their status changes', async () => {
  const f = fixture();
  try {
    f.setIdle(false);
    await f.copy.open({ id: 'source' });
    expect(f.calls).toEqual([]);
    f.setIdle(true);
    await f.copy.open({ id: 'source' });
    f.setIdle(false);
    f.copy.refresh();
    f.submit();
    await flush();
    expect(f.calls).toHaveLength(1);
    expect(f.navigations).toEqual([]);
  } finally {
    f.close();
  }
});

test('a lost response offers the target list without resubmitting the copy', async () => {
  const f = fixture(null, async (url) => {
    if (url.startsWith('/api/profiles'))
      return Response.json({ data: [{ profile: 'relay', modelProvider: 'relay' }] });
    throw new TypeError('Network disconnected');
  });
  try {
    await f.copy.open({ id: 'source' });
    f.submit();
    await flush();
    expect(f.dialog.querySelector('[data-copy-status]')!.textContent).toContain(
      'Check the target profile',
    );
    expect(f.dialog.querySelector('a')!.getAttribute('href')).toBe('/?profile=relay');
    f.submit();
    await flush();
    expect(f.calls).toHaveLength(2);
    expect(f.navigations).toEqual([]);
  } finally {
    f.close();
  }
});

test('duplicate submits and cancellation cannot detach a pending copy', async () => {
  let finish: any;
  const f = fixture(null, async (url) => {
    if (url.startsWith('/api/profiles'))
      return Response.json({ data: [{ profile: 'relay', modelProvider: 'relay' }] });
    return new Promise((resolve) => {
      finish = resolve;
    });
  });
  try {
    await f.copy.open({ id: 'source' });
    f.submit();
    f.submit();
    await flush();
    const event = new f.dom.window.Event('cancel', { cancelable: true });
    f.dialog.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(f.calls).toHaveLength(2);
    finish(Response.json({ profile: 'relay', thread: { id: 'new-thread' } }));
    await flush();
    expect(f.navigations).toHaveLength(1);
  } finally {
    f.close();
  }
});

test('a stale profiles response cannot repopulate a closed dialog', async () => {
  let finish: any;
  const f = fixture(
    null,
    async () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  try {
    const opened = f.copy.open({ id: 'source' });
    await flush();
    expect((f.dialog.querySelector('[data-copy-cancel]') as HTMLButtonElement).disabled).toBe(
      false,
    );
    (f.dialog.querySelector('[data-copy-cancel]') as HTMLButtonElement).click();
    finish(Response.json({ data: [{ profile: 'relay', modelProvider: 'relay' }] }));
    await opened;
    expect(f.dialog.querySelector('select')!.options).toHaveLength(0);
    expect(f.navigations).toEqual([]);
  } finally {
    f.close();
  }
});

test('a successfully created copy with a warning remains accessible without another submission', async () => {
  const f = fixture(null, async (url) =>
    url.startsWith('/api/profiles')
      ? Response.json({ data: [{ profile: 'relay', modelProvider: 'relay' }] })
      : Response.json({
          profile: 'relay',
          thread: { id: 'copied' },
          warning: 'Chat copied, but its name could not be preserved.',
        }),
  );
  try {
    await f.copy.open({ id: 'source' });
    f.submit();
    await flush();
    expect(f.navigations).toEqual([]);
    expect(f.dialog.querySelector('a')!.getAttribute('href')).toBe('/?profile=relay&thread=copied');
    expect(f.dialog.querySelector('[data-copy-status]')!.textContent).toContain('Chat copied');
    f.submit();
    await flush();
    expect(f.calls).toHaveLength(2);
  } finally {
    f.close();
  }
});
