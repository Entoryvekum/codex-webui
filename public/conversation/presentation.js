import { agentMessageText, renderAssistantMarkdown, renderItemImages } from '../rendering.js';
import { codexIcon } from '../codex-icons.js';
import {
  summarizeActivity,
  parseUnifiedDiff,
  unifiedDiffFromFileChanges,
} from '../codex-surfaces.js';
import lottie from 'lottie-web/build/player/lottie_light.js';
import { UNSAFE_MESSAGE_EDIT } from './edit-policy.js';
import { createActivityOutputs } from './activity-outputs.js';
import {
  turnDurationMs,
  formatWorkedDuration,
  completionDate,
  formatCompletionTime,
} from './turn-summary.js';

// Content and interaction presenters. All arguments are view caches, display
// helpers, or explicit user-action callbacks; no protocol merging occurs here.
export function createConversationPresentation({
  state,
  $,
  t,
  displayStorage,
  shortPath,
  imageCwd,
  activeTurnId,
  canEditUserMessage,
  userMessageEditBlockReason,
  submitEditedUserMessage,
  restoreSubmittedInput,
  discardSubmittedInput,
  forkConversationAt,
  toast,
  icons,
  reviewLineHtml,
  escapeHtml,
}) {
  const activityOutputs = createActivityOutputs(renderActivityOutput),
    motionRequests = new WeakMap();
  function codexErrorType(error) {
    const info = error?.codexErrorInfo;
    if (!info) return '';
    const key = typeof info === 'string' ? info : Object.keys(info)[0],
      details = typeof info === 'object' ? info[key] : null,
      labels = {
        contextWindowExceeded: 'Context window exceeded',
        sessionBudgetExceeded: 'Session budget exceeded',
        usageLimitExceeded: 'Usage limit exceeded',
        rateLimitExceeded: 'Rate limit exceeded',
        serverOverloaded: 'Server overloaded',
        cyberPolicy: 'Blocked by cyber safety policy',
        misalignmentPolicyViolation: 'Blocked by safety policy',
        httpConnectionFailed: 'HTTP connection failed',
        responseStreamConnectionFailed: 'Response stream connection failed',
        internalServerError: 'Internal server error',
        unauthorized: 'Unauthorized',
        badRequest: 'Bad request',
        threadRollbackFailed: 'Thread rollback failed',
        sandboxError: 'Sandbox error',
        responseStreamDisconnected: 'Response stream disconnected',
        responseTooManyFailedAttempts: 'Too many failed response attempts',
        activeTurnNotSteerable: 'Active turn cannot be steered',
        other: 'Other API error',
      },
      label = t(labels[key] || key),
      rawStatus = details?.httpStatusCode,
      httpStatus = rawStatus == null ? NaN : Number(rawStatus);
    return Number.isFinite(httpStatus) ? `${label} (HTTP ${httpStatus})` : label;
  }
  function failedTurnNote(error) {
    if (typeof error === 'string') error = { message: error };
    const type = codexErrorType(error),
      heading = [t('API request failed'), type].filter(Boolean).join(' · '),
      details = [error?.message, error?.additionalDetails].filter(
        (value, index, all) => value && value !== heading && all.indexOf(value) === index,
      );
    return [heading, ...details].join('\n');
  }
  function syncWorkedForDivider(turnId, durationMs, status, error, metadata) {
    const turn = state.turns.get(turnId),
      divider = state.dividers.get(turnId);
    if (!turn || !divider) return;
    if (Number.isFinite(durationMs)) turn.dataset.durationMs = String(durationMs);
    const ended = completionDate(metadata);
    if (ended) turn.dataset.completedAt = ended.toISOString();
    if (metadata?.model) turn.dataset.model = metadata.model;
    if (status) turn.dataset.status = status;
    if (error) turn.dataset.errorMessage = failedTurnNote(error);
    else if (status && status !== 'failed') delete turn.dataset.errorMessage;
    const terminal = ['completed', 'failed', 'interrupted'].includes(turn.dataset.status);
    divider.hidden = !terminal;
    const duration = formatWorkedDuration(Number(turn.dataset.durationMs)),
      label = divider.querySelector('span');
    label.hidden = false;
    label.dataset.i18nIgnore = '';
    const endedAt = turn.dataset.completedAt ? new Date(turn.dataset.completedAt) : null;
    label.replaceChildren();
    label.append(t(duration ? `Worked for ${duration}` : 'Worked for unknown duration'));
    if (endedAt) {
      const time = document.createElement('time');
      time.dateTime = endedAt.toISOString();
      time.textContent = formatCompletionTime(
        endedAt,
        new Date(),
        document.documentElement.lang || 'en',
      );
      time.title = endedAt.toLocaleString();
      label.append(' · ', time);
    }
    const model = document.createElement('span');
    model.dataset.turnModel = '';
    model.textContent = turn.dataset.model || t('Unknown model');
    label.append(' · ', model);
    const note = turn.querySelector('[data-turn-end-note]'),
      message =
        turn.dataset.status === 'failed'
          ? turn.dataset.errorMessage || t('API request failed')
          : turn.dataset.status === 'interrupted'
            ? t(
                turn.dataset.interruptionSource === 'user'
                  ? 'Turn interrupted by user'
                  : 'Turn interrupted',
              )
            : '';
    note.hidden = !message;
    note.textContent = message;
  }

  function messageActionButton(label, icon) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'message-action-button';
    button.title = label;
    button.setAttribute('aria-label', label);
    button.innerHTML = codexIcon(icon);
    return button;
  }
  function syncMessageActionAvailability() {
    const busy = Boolean(activeTurnId());
    for (const button of document.querySelectorAll(
      '.message-action-button:not([data-copy-response])',
    )) {
      const edit = button.hasAttribute('data-edit-message'),
        safe = !edit || canEditUserMessage(button.closest('.user-turn'));
      button.disabled = busy || !safe;
      if (edit) button.title = t(safe ? 'Edit' : UNSAFE_MESSAGE_EDIT);
    }
    for (const turn of document.querySelectorAll('.user-turn.editing')) syncUserMessageEditor(turn);
  }
  function syncUserMessageEditor(turn) {
    const form = turn.querySelector('.user-message-editor');
    if (!form) return;
    const busy = form.getAttribute('aria-busy') === 'true',
      reason = userMessageEditBlockReason(turn);
    const textarea = form.querySelector('textarea'),
      status = form.querySelector('[data-edit-status]');
    const message = busy ? t('Sending edited message…') : reason || form.dataset.error || '';
    textarea.disabled = busy;
    form.querySelector('.user-message-edit-submit').disabled =
      busy || Boolean(reason) || !textarea.value.trim();
    form.querySelector('.user-message-edit-cancel').disabled = busy;
    status.hidden = !message;
    status.textContent = message;
    status.classList.toggle('error', !busy && Boolean(reason || form.dataset.error));
  }
  function setUserMessageEditState(turn, { busy, error } = {}) {
    const form = turn.querySelector('.user-message-editor');
    if (!form) return;
    if (busy !== undefined) {
      if (busy) form.setAttribute('aria-busy', 'true');
      else form.removeAttribute('aria-busy');
    }
    if (error !== undefined) {
      if (error) form.dataset.error = error;
      else delete form.dataset.error;
    }
    syncUserMessageEditor(turn);
  }
  function cancelUserMessageEdit(turn) {
    turn.classList.remove('editing');
    turn.querySelector('.user-message-editor')?.remove();
    turn.querySelector('.message-action-button')?.focus();
  }
  function beginUserMessageEdit(turn) {
    if (activeTurnId() || !state.active?.id || !canEditUserMessage(turn)) return;
    for (const other of document.querySelectorAll('.user-turn.editing'))
      cancelUserMessageEdit(other);
    const text = turn.querySelector('.user-message')?.textContent || '',
      form = document.createElement('form');
    form.className = 'user-message-editor';
    form.innerHTML =
      '<textarea aria-label="Edit message" rows="1"></textarea><div class="user-message-edit-status" data-edit-status role="status" hidden></div><div class="user-message-editor-actions"><button type="button" class="user-message-edit-cancel">Cancel</button><button type="submit" class="user-message-edit-submit">Send</button></div>';
    const textarea = form.querySelector('textarea');
    textarea.value = text;
    const resize = () => {
      textarea.style.height = 'auto';
      textarea.style.height = Math.min(260, textarea.scrollHeight) + 'px';
    };
    textarea.oninput = () => {
      delete form.dataset.error;
      resize();
      syncUserMessageEditor(turn);
    };
    textarea.onkeydown = (event) => {
      if (form.getAttribute('aria-busy') === 'true') return;
      if (event.key === 'Escape') {
        event.preventDefault();
        cancelUserMessageEdit(turn);
      } else if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        form.requestSubmit();
      }
    };
    form.querySelector('.user-message-edit-cancel').onclick = () => cancelUserMessageEdit(turn);
    form.onsubmit = (event) => {
      event.preventDefault();
      void submitEditedUserMessage(turn, textarea.value.trim());
    };
    turn.append(form);
    turn.classList.add('editing');
    syncUserMessageEditor(turn);
    requestAnimationFrame(() => {
      resize();
      textarea.focus();
      textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    });
  }
  function renderUserMessageActions(turn, item, turnId) {
    turn.dataset.turnId = turnId;
    turn.dataset.itemId = item.id;
    const local = String(item.id).startsWith('local-'),
      persisted = !local && turnId !== 'optimistic';
    const recoverable =
      local &&
      (turnId !== 'optimistic' ||
        ['failed', 'awaiting-confirmation'].includes(turn.dataset.delivery));
    const kind = persisted ? 'edit' : recoverable ? 'recovery' : '';
    let actions = turn.querySelector('.message-actions'),
      note = turn.querySelector('.user-message-recovery');
    if (actions?.dataset.kind !== kind) {
      actions?.remove();
      actions = null;
    }
    turn.classList.toggle('unconfirmed-user-turn', recoverable);
    if (!recoverable) note?.remove();
    else if (!note) {
      note = document.createElement('div');
      note.className = 'user-message-recovery';
      note.textContent = t('Unconfirmed local copy');
      turn.append(note);
    }
    if (!kind || actions) return;
    actions = document.createElement('div');
    actions.className = 'message-actions user-message-actions';
    actions.dataset.kind = kind;
    if (persisted) {
      const edit = messageActionButton('Edit', 'pencil');
      edit.dataset.editMessage = '';
      edit.onclick = () => beginUserMessageEdit(turn);
      actions.append(edit);
    } else {
      const restore = messageActionButton(t('Restore to input'), 'pencil');
      restore.classList.add('restore-input-button');
      const label = document.createElement('span');
      label.textContent = t('Restore to input');
      restore.append(label);
      restore.onclick = () => restoreSubmittedInput(item.clientId);
      const discard = messageActionButton(t('Discard local copy'), 'trash2');
      discard.onclick = () => discardSubmittedInput(item.clientId);
      actions.append(restore, discard);
    }
    turn.append(actions);
  }
  async function writeClipboardText(text) {
    if (navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        return;
      } catch {}
    }
    // HTTP LAN access may not expose the Clipboard API. Preserve focus and the
    // reader's selection while using the browser's legacy copy command.
    const focused = document.activeElement,
      selection = document.getSelection(),
      ranges = [];
    for (let index = 0; index < (selection?.rangeCount || 0); index++)
      ranges.push(selection.getRangeAt(index).cloneRange());
    const buffer = document.createElement('textarea');
    buffer.value = text;
    buffer.readOnly = true;
    buffer.tabIndex = -1;
    buffer.setAttribute('aria-hidden', 'true');
    buffer.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none';
    document.body.append(buffer);
    try {
      buffer.focus({ preventScroll: true });
      buffer.select();
      if (!document.execCommand?.('copy')) throw new Error('Clipboard unavailable');
    } finally {
      buffer.remove();
      focused?.focus?.({ preventScroll: true });
      if (selection) {
        selection.removeAllRanges();
        for (const range of ranges) selection.addRange(range);
      }
    }
  }
  async function copyAssistantResponse(response, button) {
    if (button.getAttribute('aria-busy') === 'true') return;
    button.setAttribute('aria-busy', 'true');
    try {
      await writeClipboardText(
        agentMessageText({ text: response.querySelector('.message-text')?.dataset.raw || '' }),
      );
      toast(t('Response copied'));
    } catch {
      toast(t('Could not copy this response'), 4200);
    } finally {
      button.removeAttribute('aria-busy');
    }
  }
  function renderAssistantMessageActions(response, turnId, commentary, turnFinished) {
    response.dataset.turnId = turnId;
    let actions = response.querySelector('.message-actions');
    if (commentary || !turnFinished) {
      actions?.remove();
      return;
    }
    if (!actions) {
      actions = document.createElement('div');
      actions.className = 'message-actions assistant-message-actions';
      const fork = messageActionButton('Fork', 'gitBranch');
      fork.onclick = () => forkConversationAt(turnId, fork);
      const copy = messageActionButton('Copy', 'copy');
      copy.dataset.copyResponse = '';
      copy.onclick = () => void copyAssistantResponse(response, copy);
      actions.append(fork, copy);
      response.append(actions);
    }
  }

  function activityGroupExpansionKey(activity) {
    const threadId = state.active?.id,
      turnId = activity.closest('[data-turn-id]')?.dataset.turnId,
      anchor = activity.dataset.activityGroupAnchor;
    return threadId && turnId && anchor
      ? `codex-webui-activity-group:${threadId}:${turnId}:${anchor}`
      : null;
  }
  function savedActivityGroupExpansion(activity) {
    const key = activityGroupExpansionKey(activity),
      saved = key && displayStorage.getItem(key);
    return saved === 'open' ? true : saved === 'closed' ? false : null;
  }
  function setActivityGroupOpen(activity, open, persist = false) {
    const button = activity.querySelector('.activity-summary'),
      items = activity.querySelector('.activity-items');
    button.classList.toggle('open', open);
    items.classList.toggle('open', open);
    for (const row of items.querySelectorAll('.activity-item'))
      activityOutputs.sync(row, open && row.classList.contains('expanded'));
    if (persist && !activity.classList.contains('single')) {
      const key = activityGroupExpansionKey(activity);
      if (key) displayStorage.setItem(key, open ? 'open' : 'closed');
    }
  }
  function createActivityGroup(turnId, itemId, standalone = false) {
    const activity = document.createElement('div');
    activity.className = 'activity-group active';
    activity.dataset.agentActivityGroup = '';
    activity.dataset.activityGroupAnchor = String(itemId);
    if (standalone) activity.dataset.standalone = 'true';
    activity.innerHTML = `<button class="activity-summary open"><span class="activity-summary-icon" aria-hidden="true"></span><span class="activity-summary-copy loading-shimmer">Working</span>${icons.chevron}</button><div class="activity-items open"></div>`;
    activity.querySelector('.activity-summary').onclick = () =>
      setActivityGroupOpen(
        activity,
        !activity.querySelector('.activity-summary').classList.contains('open'),
        true,
      );
    state.activities.set(turnId, activity);
    return activity;
  }

  function joinActivityText(value) {
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) return value.filter((part) => typeof part === 'string').join('\n');
    return '';
  }
  function activityOutput(item) {
    if (item.type === 'reasoning')
      return joinActivityText(item.summary) || joinActivityText(item.content);
    const output = item.aggregatedOutput ?? item.output?.aggregatedOutput ?? item.output;
    if (typeof output === 'string') return output;
    if (Array.isArray(output)) return output.join('\n');
    return (
      joinActivityText(item.content) || (item.result ? JSON.stringify(item.result, null, 2) : '')
    );
  }
  function commandText(item) {
    return (
      item.command ||
      (item.commandActions || [])
        .map((action) => action?.command)
        .filter(Boolean)
        .join('\n') ||
      ''
    );
  }
  function commandExitCode(item) {
    return item.exitCode ?? item.output?.exitCode;
  }
  function commandFooter(item, data) {
    if (data.active) return { label: '', icon: '' };
    if (
      item.executionStatus === 'interrupted' ||
      item.status === 'interrupted' ||
      item.status === 'cancelled'
    )
      return { label: 'Stopped', icon: '' };
    const exitCode = commandExitCode(item);
    if (data.tone === 'error')
      return { label: exitCode == null ? 'Failed' : `Exit code ${exitCode}`, icon: '' };
    return { label: 'Success', icon: icons.check };
  }
  function renderCommandShell(out, item, data) {
    if (out.dataset.outputKind !== 'command') {
      out.dataset.outputKind = 'command';
      out.className = 'activity-output command-shell-wrap';
      out.innerHTML =
        '<div class="command-shell"><div class="command-shell-body"><div class="command-shell-command"><span aria-hidden="true">$</span><code></code></div><div class="command-shell-output"><pre></pre></div></div><div class="command-shell-footer"></div></div>';
    }
    const output = activityOutput(item),
      pre = out.querySelector('.command-shell-output pre'),
      footer = commandFooter(item, data);
    out.querySelector('.command-shell-command code').textContent = commandText(item);
    const nextOutput = output || (data.active ? '' : 'No output');
    if (pre.textContent !== nextOutput) pre.textContent = nextOutput;
    pre.classList.toggle('empty', !output);
    out.querySelector('.command-shell-footer').innerHTML =
      `${footer.icon}<span>${footer.label}</span>`;
  }
  function inlineFileChangeDiff(change) {
    const raw = unifiedDiffFromFileChanges([change]),
      review = parseUnifiedDiff(raw);
    if (!review.hasChanges) {
      const diff = change.diff || change.unified_diff || '';
      return diff ? `<pre>${escapeHtml(diff)}</pre>` : '';
    }
    return `<div class="file-change-inline-diff">${review.files.flatMap((file) => file.hunks.map((hunk) => `<div class="file-change-inline-hunk"><div class="review-hunk-head">${escapeHtml(hunk.header)}</div><div class="review-lines">${hunk.lines.map(reviewLineHtml).join('')}</div></div>`)).join('')}</div>`;
  }
  function renderFileChangeOutput(out, item, data) {
    out.dataset.outputKind = 'file-change';
    out.className = 'activity-output file-change-output';
    const changes = item.changes || [],
      legacy = activityOutput(item);
    if (!changes.length) {
      out.innerHTML = `<div class="file-change-progress ${data.active ? 'loading-shimmer' : ''}">${escapeHtml(legacy || (data.active ? 'Waiting for patch details…' : 'No patch details'))}</div>`;
      return;
    }
    out.innerHTML = changes
      .map((change) => {
        const path = change.path || change.filePath || 'Changed file',
          kind = typeof change.kind === 'string' ? change.kind : change.kind?.type || 'update';
        return `<section class="file-change-output-item"><div class="file-change-output-head">${codexIcon('fileDiff')}<span>${escapeHtml(shortPath(path))}</span><small>${escapeHtml(kind)}</small></div>${inlineFileChangeDiff(change)}</section>`;
      })
      .join('');
  }
  function isExplorationActivity(item, data = summarizeActivity(item)) {
    return item.type === 'commandExecution' && ['read', 'search', 'list'].includes(data.category);
  }
  function renderActivityOutput(out, item, data) {
    if (item.type === 'imageView') {
      out.dataset.outputKind = 'image';
      out.className = 'activity-output activity-image-output';
      out.innerHTML =
        renderItemImages(item, { cwd: imageCwd(item), className: 'activity-image-grid' }) ||
        '<div class="message-image-unavailable" data-i18n-ui>Image unavailable</div>';
      return;
    }
    if (item.type === 'commandExecution' && data.category === 'command') {
      renderCommandShell(out, item, data);
      return;
    }
    if (item.type === 'fileChange') {
      renderFileChangeOutput(out, item, data);
      return;
    }
    if (item.type === 'reasoning') {
      const text = activityOutput(item);
      out.dataset.outputKind = 'reasoning';
      out.className = 'activity-output reasoning-output message-text';
      const signature = JSON.stringify([text, imageCwd(item)]);
      if (out.dataset.renderedReasoning !== signature) {
        out.innerHTML = text ? renderAssistantMarkdown(text, { cwd: imageCwd(item) }) : '';
        out.dataset.renderedReasoning = signature;
      }
      return;
    }
    out.dataset.outputKind = 'plain';
    out.className = 'activity-output';
    const output = isExplorationActivity(item, data) ? '' : activityOutput(item) || '';
    if (out.textContent !== output) out.textContent = output;
  }
  function activityItemExpansionKey(row) {
    const threadId = state.active?.id,
      turnId = row.closest('[data-turn-id]')?.dataset.turnId,
      itemId = row.dataset.itemId;
    return threadId && turnId && itemId
      ? `codex-webui-activity-item:${threadId}:${turnId}:${itemId}`
      : null;
  }
  function savedActivityItemExpansion(row) {
    const key = activityItemExpansionKey(row),
      saved = key && displayStorage.getItem(key);
    return saved === 'open' ? true : saved === 'closed' ? false : null;
  }
  function setActivityExpanded(row, expanded, persist = false) {
    row.classList.toggle('expanded', expanded);
    row.setAttribute('aria-expanded', String(expanded));
    activityOutputs.sync(row, expanded && row.parentElement?.classList.contains('open'));
    if (persist) {
      const key = activityItemExpansionKey(row);
      if (key) displayStorage.setItem(key, expanded ? 'open' : 'closed');
    }
  }
  function motionIcon(name) {
    return `<span class="activity-motion" data-animation="${name}"></span>`;
  }
  function releaseMotion(row) {
    motionRequests.delete(row);
    state.motion.get(row)?.destroy();
    state.motion.delete(row);
  }
  function disposeActivity(row) {
    releaseMotion(row);
    activityOutputs.remove(row);
  }
  async function mountMotion(row, name) {
    const holder = row.querySelector('.activity-motion');
    if (!holder) return;
    releaseMotion(row);
    const request = {};
    motionRequests.set(row, request);
    try {
      const animationData = await fetch(`/assets/codex-motion/${name}.json`).then((r) => r.json());
      if (!holder.isConnected || motionRequests.get(row) !== request) return;
      const animation = lottie.loadAnimation({
        container: holder,
        renderer: 'svg',
        loop: true,
        autoplay: true,
        animationData,
        rendererSettings: { preserveAspectRatio: 'xMidYMid meet' },
      });
      state.motion.set(row, animation);
    } catch {
      if (holder.isConnected && motionRequests.get(row) === request)
        holder.innerHTML = codexIcon('loaderCircle', 'motion-fallback');
    }
  }
  function activityIconName(item, data = summarizeActivity(item)) {
    if (item.type === 'reasoning') return null;
    if (data.tone === 'error') return 'triangleAlert';
    if (item.type === 'fileChange') return 'fileDiff';
    if (data.category === 'image') return 'image';
    if (data.category === 'read') return 'file';
    if (data.category === 'search' || item.type === 'webSearch') return 'search';
    if (data.category === 'list') return 'list';
    if (data.category === 'command') return 'terminal';
    return 'wrench';
  }
  function stopMotion(row, tone) {
    releaseMotion(row);
    const holder = row.querySelector('.activity-motion'),
      turnId = row.closest('[data-turn-id]')?.dataset.turnId,
      item = state.activityItems.get(turnId)?.get(row.dataset.itemId),
      data = item ? summarizeActivity(item) : { tone };
    if (!holder) return;
    const icon = activityIconName(item || {}, data);
    holder.innerHTML = icon ? codexIcon(icon) : '';
  }
  function activityItemId(item) {
    return String(item.id || item.callId || item.requestId || `${item.type}-${Date.now()}`);
  }
  function joinActivityParts(parts) {
    return parts.length < 2
      ? parts[0] || 'Worked'
      : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`;
  }
  function completedActivitySummary(items) {
    const summaries = items.map((item) => ({ item, data: summarizeActivity(item) })),
      commands = summaries.filter(
        ({ item, data }) => item.type === 'commandExecution' && data.category === 'command',
      ).length,
      explored = summaries.some(
        ({ data }) => ['read', 'search', 'list'].includes(data.category) && data.tone !== 'error',
      ),
      edits = summaries
        .filter(({ item, data }) => item.type === 'fileChange' && data.tone !== 'error')
        .reduce((count, { item }) => count + Math.max(1, item.changes?.length || 0), 0),
      web = summaries.some(({ item, data }) => item.type === 'webSearch' && data.tone !== 'error'),
      images = summaries.some(({ data }) => data.category === 'image' && data.tone !== 'error'),
      failed = summaries.some(({ data }) => data.tone === 'error'),
      parts = [],
      add = (leading, following) => parts.push(parts.length ? following : leading);
    if (edits)
      add(
        edits === 1 ? 'Edited a file' : 'Edited files',
        edits === 1 ? 'edited a file' : 'edited files',
      );
    if (explored) add('Read files', 'read files');
    if (commands)
      add(
        commands === 1 ? 'Ran a command' : 'Ran commands',
        commands === 1 ? 'ran a command' : 'ran commands',
      );
    if (web) add('Searched the web', 'searched the web');
    if (images) add('Viewed images', 'viewed images');
    if (!parts.length && failed) return 'Activity failed';
    return joinActivityParts(parts);
  }
  function completedActivityPrimaryItem(items) {
    const summaries = items.map((item) => ({ item, data: summarizeActivity(item) })),
      find = (predicate) => summaries.find(predicate)?.item;
    return (
      find(({ item, data }) => item.type === 'fileChange' && data.tone !== 'error') ||
      find(
        ({ data }) => ['read', 'search', 'list'].includes(data.category) && data.tone !== 'error',
      ) ||
      find(({ data }) => data.category === 'command' && data.tone !== 'error') ||
      find(({ item, data }) => item.type === 'webSearch' && data.tone !== 'error') ||
      find(({ data }) => data.category === 'image' && data.tone !== 'error') ||
      items.find((item) => summarizeActivity(item).tone === 'error') ||
      items[0]
    );
  }
  function setActivitySummaryIcon(activity, item) {
    const holder = activity.querySelector('.activity-summary-icon'),
      icon = item && activityIconName(item);
    if (holder) {
      holder.hidden = !icon;
      holder.innerHTML = icon ? codexIcon(icon) : '';
    }
  }
  function commandRowSummary(item, data, expanded) {
    if (data.active) return data.label;
    const interrupted =
        item.executionStatus === 'interrupted' ||
        item.status === 'interrupted' ||
        item.status === 'cancelled',
      command = commandText(item);
    if (expanded) return interrupted ? 'Stopped command' : 'Ran command';
    return `${interrupted ? 'Stopped' : 'Ran'}${command ? ` ${command}` : ' command'}`;
  }
  function updateCommandRowSummary(row, item, data, expanded = row.classList.contains('expanded')) {
    const summary = row.querySelector('.activity-name');
    if (summary) summary.textContent = commandRowSummary(item, data, expanded);
  }
  function updateActivitySummary(activity) {
    const turn = activity.closest('[data-turn-id]'),
      turnId = turn?.dataset.turnId,
      allItems = state.activityItems.get(turnId),
      rows = [...activity.querySelectorAll('.activity-item')],
      items = rows.map((row) => allItems?.get(row.dataset.itemId)).filter(Boolean),
      summary = activity.querySelector('.activity-summary-copy');
    if (!turn || !summary) return;
    activity.classList.toggle('single', items.length === 1);
    const activeItem =
        items.findLast?.((item) => summarizeActivity(item).active) ||
        [...items].reverse().find((item) => summarizeActivity(item).active),
      savedOpen = savedActivityGroupExpansion(activity);
    if (activeItem) {
      const data = summarizeActivity(activeItem);
      setActivitySummaryIcon(activity, activeItem);
      summary.textContent = data.label;
      summary.classList.add('loading-shimmer');
      activity.classList.add('active');
      setActivityGroupOpen(activity, items.length === 1 || (savedOpen ?? true));
    } else {
      setActivitySummaryIcon(activity, completedActivityPrimaryItem(items));
      summary.textContent = completedActivitySummary(items);
      summary.classList.remove('loading-shimmer');
      activity.classList.remove('active');
      setActivityGroupOpen(activity, items.length === 1 || (savedOpen ?? false));
    }
    syncWorkedForDivider(turnId);
  }
  function addActivity(item, activity, id = activityItemId(item)) {
    const data = summarizeActivity(item),
      turn = activity.closest('[data-turn-id]'),
      turnId = turn.dataset.turnId,
      box = activity.querySelector('.activity-items');
    let row = box.querySelector(`[data-item-id="${CSS.escape(id)}"]`);
    if (!row) {
      row = document.createElement('div');
      row.className = 'activity-item entering';
      row.dataset.itemId = id;
      box.append(row);
      const out = document.createElement('div');
      out.className = 'activity-output';
      box.append(out);
    }
    const imageView = item.type === 'imageView',
      reasoning = item.type === 'reasoning',
      command = item.type === 'commandExecution' && data.category === 'command',
      fileChange = item.type === 'fileChange',
      wasActive = row.dataset.activityWasActive === 'true',
      savedExpanded = savedActivityItemExpansion(row),
      existingExpanded = row.dataset.expansionInitialized
        ? row.classList.contains('expanded')
        : imageView,
      expanded = reasoning
        ? data.active
          ? true
          : wasActive
            ? false
            : (savedExpanded ?? existingExpanded)
        : (savedExpanded ?? existingExpanded);
    row.dataset.expansionInitialized = 'true';
    row.dataset.activityWasActive = String(data.active);
    row.className = `activity-item ${command ? 'command-activity ' : ''}${reasoning ? 'reasoning-activity ' : ''}${imageView ? 'image-activity ' : ''}${fileChange ? 'file-change-activity ' : ''}${data.active ? 'active' : 'settled'} ${data.tone}`;
    if (command) {
      releaseMotion(row);
      row.innerHTML = `<span class="activity-command-icon">${icons.terminal}</span><div class="activity-copy"><div class="activity-name ${data.active ? 'loading-shimmer' : ''}">${escapeHtml(commandRowSummary(item, data, expanded))}</div></div><span class="activity-command-chevron">${icons.chevron}</span>`;
    } else if (reasoning) {
      releaseMotion(row);
      row.innerHTML = `<div class="activity-copy"><div class="activity-name ${data.active ? 'loading-shimmer' : ''}">${escapeHtml(t(data.label))}</div></div><span class="activity-reasoning-chevron">${icons.chevron}</span>`;
    } else {
      const detail = shortPath(data.detail || '');
      row.innerHTML = `${motionIcon(data.animation)}<div class="activity-copy"><div class="activity-name ${data.active ? 'loading-shimmer' : ''}"><span class="activity-label">${escapeHtml(t(data.label))}</span>${detail ? ` <span class="activity-detail">${escapeHtml(detail)}</span>` : ''}</div></div><span class="activity-result">${fileChange ? icons.chevron : ''}</span>`;
    }
    const out = row.nextElementSibling;
    activityOutputs.update(row, out, item, data);
    const reasoningOutput = reasoning && !!activityOutput(item),
      expandable =
        imageView ||
        command ||
        fileChange ||
        (reasoning && !data.active && reasoningOutput) ||
        (!reasoning && !isExplorationActivity(item, data) && !!activityOutput(item));
    if (reasoning && data.active && reasoningOutput) {
      row.removeAttribute('role');
      row.removeAttribute('aria-expanded');
      row.tabIndex = -1;
      row.classList.add('expanded');
    } else if (expandable) {
      row.setAttribute('role', 'button');
      row.tabIndex = 0;
      setActivityExpanded(row, expanded);
    } else {
      row.removeAttribute('role');
      row.removeAttribute('aria-expanded');
      row.tabIndex = -1;
      row.classList.remove('expanded');
    }
    activityOutputs.sync(row, row.classList.contains('expanded') && box.classList.contains('open'));
    row.onclick = expandable
      ? () => {
          const next = !row.classList.contains('expanded');
          setActivityExpanded(row, next, true);
          if (command) updateCommandRowSummary(row, item, data, next);
        }
      : null;
    row.onkeydown = expandable
      ? (event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            row.click();
          }
        }
      : null;
    if (!command && !reasoning) {
      if (data.active) mountMotion(row, data.animation);
      else stopMotion(row, data.tone);
    }
    return row;
  }

  function setApprovalWaiting(group, itemId, waiting) {
    if (!group) return;
    const row = itemId ? group.querySelector(`[data-item-id="${CSS.escape(itemId)}"]`) : null,
      summary = group.querySelector('.activity-summary-copy');
    group.classList.toggle('waiting-approval', waiting);
    if (waiting) {
      summary.textContent = 'Waiting for approval';
      summary.classList.remove('loading-shimmer');
      if (row) {
        row.querySelector('.activity-name')?.classList.remove('loading-shimmer');
        state.motion.get(row)?.pause();
      }
    } else {
      if (row) {
        const item = state.activityItems
            .get(group.closest('[data-turn-id]')?.dataset.turnId)
            ?.get(String(itemId)),
          active = item && summarizeActivity(item).active;
        row.querySelector('.activity-name')?.classList.toggle('loading-shimmer', Boolean(active));
        if (active) state.motion.get(row)?.play();
        else state.motion.get(row)?.pause();
      }
      updateActivitySummary(group);
    }
  }

  return {
    renderUserMessageActions,
    renderAssistantMessageActions,
    createActivityGroup,
    addActivity,
    disposeActivity,
    syncWorkedForDivider,
    turnDurationMs,
    syncMessageActionAvailability,
    setUserMessageEditState,
    setApprovalWaiting,
    updateActivitySummary,
  };
}
