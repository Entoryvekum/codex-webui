import { buildApprovalModel, permissionRows } from '../codex-surfaces.js';
import { codexIcon } from '../codex-icons.js';
import { shouldNotifyApproval } from '../ui-core.js';

// Approval cards are a separate bottom region; rendering cannot create turns
// or change message order. Only explicit button actions invoke the callback.
export function createApprovalView({
  state,
  $,
  t,
  shortPath,
  escapeHtml,
  diffForTurn,
  openReviewPanel,
  setApprovalWaiting,
  isActiveThreadEvent,
  respondToCodex,
  forgetPendingServerRequest,
  toast,
  scrollBottom,
}) {
  let approvalAudioContext = null;
  function approvalCardHost(root = $('#conversation'), create = true) {
    let host = root.querySelector(':scope > .approval-card-host');
    if (!host && create) {
      host = document.createElement('div');
      host.className = 'approval-card-host';
      root.append(host);
    } else if (host && root.lastElementChild !== host) root.append(host);
    return host;
  }
  function removeEmptyApprovalCardHost(root = $('#conversation')) {
    const host = approvalCardHost(root, false);
    if (host && !host.children.length) host.remove();
  }
  function removeApprovalCard(card, root = $('#conversation')) {
    const following = state.followConversationOutput;
    card.remove();
    removeEmptyApprovalCardHost(root);
    if (following) {
      root.scrollTop = root.scrollHeight;
      conversationLastScrollTop = root.scrollTop;
    }
  }
  function getApprovalAudioContext() {
    if (approvalAudioContext) return approvalAudioContext;
    const AudioContextClass = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!AudioContextClass) return null;
    try {
      approvalAudioContext = new AudioContextClass();
      return approvalAudioContext;
    } catch {
      return null;
    }
  }
  function unlockApprovalAudio() {
    const context = getApprovalAudioContext();
    if (context?.state === 'suspended') void context.resume().catch(() => {});
  }
  function playApprovalAlert() {
    const context = getApprovalAudioContext();
    if (!context) return;
    const play = () => {
      try {
        const now = context.currentTime,
          oscillator = context.createOscillator(),
          gain = context.createGain();
        oscillator.type = 'sine';
        oscillator.frequency.setValueAtTime(740, now);
        oscillator.frequency.setValueAtTime(988, now + 0.12);
        gain.gain.setValueAtTime(0.0001, now);
        gain.gain.exponentialRampToValueAtTime(0.09, now + 0.018);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.3);
        oscillator.connect(gain);
        gain.connect(context.destination);
        oscillator.start(now);
        oscillator.stop(now + 0.32);
      } catch {}
    };
    if (context.state === 'suspended')
      void context
        .resume()
        .then(play)
        .catch(() => {});
    else play();
  }
  function pendingMessageList(root = $('#conversation'), create = true) {
    let list = root.querySelector(':scope > .pending-message-list'),
      host = approvalCardHost(root, false);
    if (!list && create) {
      list = document.createElement('div');
      list.className = 'pending-message-list';
      host ? root.insertBefore(list, host) : root.append(list);
    } else if (list) {
      host = approvalCardHost(root, false);
      if (host && list.nextElementSibling !== host) root.insertBefore(list, host);
      else if (!host && root.lastElementChild !== list) root.append(list);
    }
    return list;
  }

  function approvalIcon(kind) {
    return kind === 'network'
      ? codexIcon('globe')
      : kind === 'patch'
        ? codexIcon('fileDiff')
        : kind === 'permission'
          ? codexIcon('shield')
          : codexIcon('terminal');
  }
  function approvalBody(model, p) {
    if (model.kind === 'exec' || model.kind === 'network')
      return `<div class="approval-command"><code>${escapeHtml(p.command || model.title)}</code></div>`;
    if (model.kind === 'patch') {
      const review = diffForTurn(p.turnId);
      return review?.hasChanges
        ? `<button type="button" class="approval-review-link">${codexIcon('fileDiff')}<span>Review ${review.fileCount} changed file${review.fileCount === 1 ? '' : 's'}</span><span class="plus">+${review.linesAdded}</span><span class="minus">−${review.linesDeleted}</span></button>`
        : '';
    }
    return permissionRows(p.permissions)
      .map(
        (row) =>
          `<div class="permission-row"><span>${escapeHtml(row.label)}</span><code>${escapeHtml(shortPath(row.value))}</code></div>`,
      )
      .join('');
  }
  function serverRequestActivity(params, create = false) {
    const turn = state.turns.get(params.turnId),
      row = params.itemId
        ? turn?.querySelector(`[data-item-id="${CSS.escape(String(params.itemId))}"]`)
        : null;
    return row?.closest('[data-agent-activity-group]') || state.activities.get(params.turnId);
  }

  async function render(req) {
    const p = req.params || {};
    const existing = state.requestCards.get(req.id);
    if (existing?.isConnected) {
      setApprovalWaiting(serverRequestActivity(p), p.itemId, true);
      return;
    }
    if (existing) state.requestCards.delete(req.id);
    if (
      ![
        'item/commandExecution/requestApproval',
        'item/fileChange/requestApproval',
        'item/permissions/requestApproval',
      ].includes(req.method)
    ) {
      void respondToCodex(req.id, null, { code: -32601, message: 'Unsupported request' })
        .then(() => forgetPendingServerRequest(req.id, req))
        .catch((error) => {
          if (!error?.silentTransportSwitch) toast(error.message);
        });
      return;
    }
    if (
      shouldNotifyApproval({
        following: state.followConversationOutput,
        pageFocused: document.visibilityState === 'visible' && document.hasFocus(),
      })
    )
      playApprovalAlert();
    const root = $('#conversation'),
      approvalItem = { id: p.itemId || '', type: 'commandExecution' };
    root.querySelector('#emptyState')?.remove();

    // A card can be restored while history is still loading. Avoid creating a
    // placeholder timeline that would cause the initial page to skip this turn.
    const group = serverRequestActivity(p, !state.history || state.history.initialized),
      model = buildApprovalModel(req),
      card = document.createElement('section');
    card.className = 'approval-card';
    card.dataset.codexApprovalSurface = '';
    card.innerHTML = `<div class="approval-content"><div class="approval-identity">${approvalIcon(model.kind)}<span>${escapeHtml(model.identity)}</span></div><div class="approval-title">${escapeHtml(model.title)}</div>${model.subtitle ? `<div class="approval-subtitle">${escapeHtml(shortPath(model.subtitle))}</div>` : ''}${model.reason ? `<div class="approval-reason"><span>Reason</span><p>${escapeHtml(model.reason)}</p></div>` : ''}</div><div class="approval-body">${approvalBody(model, p)}</div><form class="approval-actions">${model.leading ? `<button type="button" class="approval-leading">${escapeHtml(model.leading.label)}</button>` : ''}<div class="approval-actions-main"><button type="button" class="approval-deny">${escapeHtml(model.deny.label)}</button>${model.scoped ? `<div class="approval-split"><button type="submit" class="approval-primary">${escapeHtml(model.primary.label)}</button><button type="button" class="approval-menu-toggle" aria-label="Approval options" aria-expanded="false">${codexIcon('chevronDown')}</button><div class="approval-menu" hidden><button type="button" class="approval-scoped">${escapeHtml(model.scoped.label)}</button></div></div>` : `<button type="submit" class="approval-primary">${escapeHtml(model.primary.label)}</button>`}</div></form>`;
    approvalCardHost(root).append(card);
    pendingMessageList(root, false);
    state.requestCards.set(req.id, card);
    setApprovalWaiting(group, p.itemId, true);
    const answer = async (decision) => {
      if (card.getAttribute('aria-busy') === 'true') return;
      card.setAttribute('aria-busy', 'true');
      card.querySelectorAll('button').forEach((button) => (button.disabled = true));
      try {
        await respondToCodex(req.id, model.kind === 'permission' ? decision : { decision });
        forgetPendingServerRequest(req.id, req);
      } catch (error) {
        if (state.pendingServerRequests.get(req.id) !== req || !card.isConnected) return;
        card.removeAttribute('aria-busy');
        card.querySelectorAll('button').forEach((button) => (button.disabled = false));
        setApprovalWaiting(serverRequestActivity(p), p.itemId, true);
        if (!error?.silentTransportSwitch) toast(error.message);
      }
    };
    card.querySelector('form').onsubmit = (event) => {
      event.preventDefault();
      void answer(model.primary.decision);
    };
    card.querySelector('.approval-deny').onclick = () => void answer(model.deny.decision);
    card
      .querySelector('.approval-scoped')
      ?.addEventListener('click', () => void answer(model.scoped.decision));
    card
      .querySelector('.approval-leading')
      ?.addEventListener('click', () => void answer(model.leading.decision));
    card
      .querySelector('.approval-review-link')
      ?.addEventListener('click', () => openReviewPanel(diffForTurn(p.turnId)));
    const menuToggle = card.querySelector('.approval-menu-toggle'),
      menu = card.querySelector('.approval-menu');
    menuToggle?.addEventListener('click', () => {
      const open = menu.hidden;
      menu.hidden = !open;
      menuToggle.setAttribute('aria-expanded', String(open));
    });
    card.querySelector('.approval-primary')?.focus({ preventScroll: true });
    scrollBottom();
  }

  function forget(id, request) {
    const card = state.requestCards.get(id);
    state.requestCards.delete(id);
    if (request && isActiveThreadEvent(request.params || {}))
      setApprovalWaiting(
        serverRequestActivity(request.params || {}),
        request.params?.itemId,
        false,
      );
    if (card?.isConnected) removeApprovalCard(card);
  }
  return { render, forget, unlockApprovalAudio };
}
