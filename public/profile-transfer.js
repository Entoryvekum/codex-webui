import { withCodexProfile, withCodexThread } from '../profile-routing.js';

export function mountProfileTransfer({
  dialog,
  profile,
  fetch,
  translate: t,
  canCopy,
  navigate,
  canNavigate = () => true,
}) {
  const $ = (selector) => dialog.querySelector(selector);
  const form = $('form'),
    select = $('select'),
    submit = $('[data-copy-submit]');
  const cancel = $('[data-copy-cancel]'),
    status = $('[data-copy-status]');
  const targetLink = $('[data-copy-target]');
  let generation = 0,
    source = null,
    operationId = null,
    busy = false,
    submitted = false,
    returnFocus = null;
  function controls() {
    select.disabled = busy || submitted;
    submit.disabled = busy || submitted || !source || !select.options.length || !canCopy(source.id);
    cancel.disabled = busy && submitted;
    form.setAttribute('aria-busy', String(busy));
  }
  function targetPath(threadId = null) {
    return withCodexThread(withCodexProfile('/', select.value || null), threadId);
  }
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy || submitted || !source || submit.disabled) return;
    const requestGeneration = generation;
    if (!canCopy(source.id)) {
      controls();
      return;
    }
    busy = true;
    submitted = true;
    controls();
    status.textContent = t('Copying chat…');
    try {
      const response = await fetch(withCodexProfile('/api/thread/copy-profile', profile), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          threadId: source.id,
          targetProfile: select.value || null,
          operationId,
        }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Could not copy this chat');
      if (requestGeneration !== generation) return;
      if (
        result.profile !== (select.value || null) ||
        typeof result.thread?.id !== 'string' ||
        result.thread.id === source.id
      )
        throw new Error('Could not confirm the chat copy');
      targetLink.href = targetPath(result.thread.id);
      targetLink.hidden = false;
      status.textContent = t(result.warning || 'Chat copied');
      if (!result.warning && canNavigate()) navigate(targetLink.getAttribute('href'));
    } catch (error) {
      if (requestGeneration !== generation) return;
      status.textContent = `${t(error.message || 'Could not copy this chat')} ${t('The original chat is unchanged. Check the target profile before trying again.')}`;
      targetLink.href = targetPath();
      targetLink.hidden = false;
    } finally {
      if (requestGeneration === generation) {
        busy = false;
        controls();
      }
    }
  });
  cancel.addEventListener('click', () => {
    if (!busy || !submitted) dialog.close();
  });
  dialog.addEventListener('cancel', (event) => {
    if (busy && submitted) event.preventDefault();
  });
  dialog.addEventListener('close', () => {
    generation++;
    source = null;
    busy = false;
    submitted = false;
    returnFocus?.isConnected && returnFocus.focus();
  });
  return {
    refresh: controls,
    async open(thread, focusTarget = null) {
      if (!canCopy(thread.id)) return;
      const requestGeneration = ++generation;
      source = thread;
      returnFocus = focusTarget;
      busy = true;
      submitted = false;
      operationId = dialog.ownerDocument.defaultView.crypto.randomUUID();
      $('[data-copy-title]').textContent = thread.name || thread.preview || t('New task');
      select.replaceChildren();
      targetLink.hidden = true;
      status.textContent = t('Loading profiles…');
      controls();
      dialog.showModal();
      try {
        const response = await fetch(withCodexProfile('/api/profiles', profile), {
          cache: 'no-store',
        });
        const result = await response.json();
        if (!response.ok || !Array.isArray(result.data))
          throw new Error(result.error || 'Could not load profiles');
        if (generation !== requestGeneration) return;
        for (const entry of result.data) {
          if (
            entry.profile === profile ||
            (entry.profile !== null &&
              (typeof entry.profile !== 'string' || !/^[A-Za-z0-9_-]+$/.test(entry.profile)))
          )
            continue;
          const option = dialog.ownerDocument.createElement('option');
          option.value = entry.profile || '';
          option.textContent = `${entry.profile || t('Default profile')} · ${entry.modelProvider}`;
          select.append(option);
        }
        status.textContent = select.options.length ? '' : t('No other profiles are configured.');
      } catch (error) {
        if (generation === requestGeneration)
          status.textContent = t(error.message || 'Could not load profiles');
      } finally {
        if (generation === requestGeneration) {
          busy = false;
          controls();
        }
      }
    },
  };
}
