const count = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
export function contextUsageValue(tokenUsage) {
  const usedTokens = count(tokenUsage?.last?.totalTokens), window = count(tokenUsage?.modelContextWindow);
  const contextWindow = window > 0 ? window : null;
  return { usedTokens, contextWindow, percent: usedTokens !== null && contextWindow !== null ? usedTokens / contextWindow * 100 : null,
    remainingTokens: usedTokens !== null && contextWindow !== null ? Math.max(0, contextWindow - usedTokens) : null,
    input: count(tokenUsage?.last?.inputTokens), cached: count(tokenUsage?.last?.cachedInputTokens),
    output: count(tokenUsage?.last?.outputTokens), reasoning: count(tokenUsage?.last?.reasoningOutputTokens) };
}
const compact = value => value === null ? '—' : value >= 1e6 ? `${Math.round(value / 1e5) / 10}M` : value >= 1000 ? `${Math.round(value / 100) / 10}k` : String(value);

export function createContextUsageView({ root, translate = text => text }) {
  const document = root.ownerDocument, t = translate;
  root.innerHTML = '<button type="button" class="context-usage-trigger" aria-expanded="false" aria-controls="contextUsageDetails" aria-haspopup="dialog"><span class="context-usage-label"></span><span class="context-usage-value"></span><span class="context-usage-pending" hidden></span></button><div class="context-usage-panel" id="contextUsageDetails" role="dialog" tabindex="-1" hidden><strong></strong><div class="context-usage-bar" role="meter"><span></span></div><dl></dl><p class="context-usage-note"></p></div>';
  const trigger = root.querySelector('button'), panel = root.querySelector('[role="dialog"]'), bar = panel.querySelector('[role="meter"]');
  function close(focus = false) { panel.hidden = true; trigger.setAttribute('aria-expanded', 'false'); if (focus) trigger.focus({ preventScroll: true }) }
  trigger.onclick = () => { panel.hidden = !panel.hidden; trigger.setAttribute('aria-expanded', String(!panel.hidden)); if (!panel.hidden) panel.focus({ preventScroll: true }) };
  root.addEventListener('keydown', event => { if (event.key === 'Escape' && !panel.hidden) { event.preventDefault(); event.stopPropagation(); close(true) } });
  root.addEventListener('focusout', event => { if (!root.contains(event.relatedTarget)) close() });
  document.addEventListener('click', event => { if (!root.contains(event.target)) close() });
  function render(report = {}) {
    const usage = contextUsageValue(report.tokenUsage), format = value => value === null ? t('Not reported') : new Intl.NumberFormat().format(value);
    const percent = usage.percent === null ? '' : ` · ${Math.round(usage.percent)}%`;
    const summary = `${compact(usage.usedTokens)} / ${compact(usage.contextWindow)}${percent}`;
    root.querySelector('.context-usage-label').textContent = t('Context');
    root.querySelector('.context-usage-value').textContent = summary;
    trigger.setAttribute('aria-label', `${t('Context usage')}: ${summary}`);
    const pending = root.querySelector('.context-usage-pending'); pending.hidden = !report.awaitingUsageAfterCompaction; pending.textContent = t('Awaiting statistics after compaction');
    panel.setAttribute('aria-label', t('Context usage')); panel.querySelector('strong').textContent = t(report.awaitingUsageAfterCompaction ? 'Last report before compaction' : 'Last reported context usage');
    bar.hidden = usage.percent === null;
    const bounded = Math.max(0, Math.min(100, usage.percent || 0));
    bar.setAttribute('aria-label', t('Context usage')); bar.setAttribute('aria-valuemin', '0'); bar.setAttribute('aria-valuemax', '100'); bar.setAttribute('aria-valuenow', String(bounded));
    bar.firstElementChild.style.width = `${bounded}%`;
    const list = panel.querySelector('dl'); list.replaceChildren();
    for (const [label, value] of [['Reported tokens', usage.usedTokens], ['Context window', usage.contextWindow], ['Remaining context', usage.remainingTokens], ['Input tokens', usage.input], ['Cached input (included above)', usage.cached], ['Output tokens', usage.output], ['Reasoning output (included above)', usage.reasoning]]) {
      const term = document.createElement('dt'), detail = document.createElement('dd'); term.textContent = t(label); detail.textContent = format(value); list.append(term, detail);
    }
    if (report.updatedAt && Number.isFinite(Date.parse(report.updatedAt))) {
      const term = document.createElement('dt'), detail = document.createElement('dd'); term.textContent = t('Last reported'); detail.textContent = new Date(report.updatedAt).toLocaleString(); list.append(term, detail);
    }
    panel.querySelector('p').textContent = t(report.awaitingUsageAfterCompaction ? 'Context was compacted. These are the previous statistics until the model reports again.' : 'Latest model-reported statistics, not a live token count. Excludes unsent input. Cached input and reasoning output are subsets, not additional tokens.');
  }
  render(); return { render };
}
