import { createBridgeTransport, transportSwitchError } from './bridge.js';
import { mountPanelResize } from './panel-resize.js';
import { mountProfileTransfer } from './profile-transfer.js';
import { createApprovalView } from './conversation/approvals-view.js';
import { createConversationDiagnostics } from './conversation/diagnostics.js';
import { mountConversationDiagnostics } from './conversation/diagnostics-view.js';
import { createConversationStore } from './conversation/store.js';
import { recoveryStorageErrorMessage } from './conversation/submission-backup.js';
import { createBrowserStorage } from './storage/index.js';
import { createConversationActions, threadFromModelResult } from './conversation/actions.js';
import { createConversationController, isExplicitRejection } from './conversation/controller.js';
import { historyEvent, snapshotEvent } from './conversation/events.js';
import { createConversationView } from './conversation/view.js';
import { mountConversationLayout } from './conversation/layout.js';
import {
  DEFAULT_TURN_PAGE_SIZE,
  applyComposerSuggestion,
  createLatestRequestGate,
  filterAppModels,
  getComposerAutocomplete,
  mergeThreadSummaries,
  resolveComposerPlaceholder,
  resolveConversationFollow,
  resolveModelSpeed,
  selectModelState,
} from './ui-core.js';
import { renderAssistantMarkdown } from './rendering.js';
import { codexIcon, hydrateCodexIcons } from './codex-icons.js';
import { codexInterfaceMark } from './codex-brand.js';
import { createDomI18n, createI18n } from './i18n.js';
import {
  createReviewPreferences,
  parseUnifiedDiff,
  splitDiffHunk,
  unifiedDiffFromFileChanges,
} from './codex-surfaces.js';
import { browserSandboxFor, normalizeBrowserUrl } from './browser-panel.js';
import {
  THREAD_INPUT_LOCKED_MESSAGE,
  createBridgeError,
  threadInputErrorMessage,
} from './bridge-errors.js';
import {
  normalizeCodexProfile,
  profileStorageKey,
  withCodexProfile,
  withCodexThread,
} from '../profile-routing.js';
import { createConversationPresentation } from './conversation/presentation.js';
import { isTurnOpeningMessage, UNSAFE_MESSAGE_EDIT } from './conversation/edit-policy.js';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { createTerminalConnection } from './terminal-connection.js';
import { createFilesPanel } from './files-panel.js';
import { createContextUsageView } from './context-usage.js';
import { createModelSettings } from './model-settings.js';
import {
  createThreadActivityTracker,
  nativeThreadActivity,
  threadActivityValue,
} from '../thread-activity.js';
globalThis.__renderAssistantMarkdown = renderAssistantMarkdown;
const $ = (s) => document.querySelector(s);
const i18n = globalThis.__codexWebuiI18n || createI18n();
globalThis.__codexWebuiI18n = i18n;
globalThis.__codexWebuiDomI18n = globalThis.__codexWebuiDomI18n || createDomI18n(i18n);
const t = (message, values) => i18n.t(message, values);
const codexProfile = normalizeCodexProfile(new URLSearchParams(location.search).get('profile'));
const profilePath = (path) => withCodexProfile(path, codexProfile, location.origin);
const threadPath = (id, path = '/') => withCodexThread(profilePath(path), id, location.origin);
const routedThreadId = () => new URLSearchParams(location.search).get('thread');
const cacheBustPath = (path) => {
  const url = new URL(path, location.origin);
  url.searchParams.set('v', String(Date.now()));
  return `${url.pathname}${url.search}`;
};
const browserStorage = createBrowserStorage({
  profile: codexProfile,
  onError: (area, error) =>
    toast(
      t(
        area === 'recovery'
          ? recoveryStorageErrorMessage(error)
          : 'Could not save conversation display settings',
      ),
      5200,
    ),
});
const profileStorage = browserStorage.preferences;
const displayStorage = browserStorage.display;
const modelSettings = createModelSettings(profileStorage);
let preferredPermissionMode = profileStorage.getItem('codex-webui-permission-mode') || 'default';
let threadInputStatus = null;
let sideTaskRead = null,
  sideTaskReadAt = 0;
const state = {
  ws: null,
  events: null,
  transport: 'connecting',
  wsFallbackTimer: null,
  rpcId: 1,
  pending: new Map(),
  threads: [],
  active: null,
  speed: profileStorage.getItem('codex-webui-speed') || 'default',
  fastModeEnabled: true,
  models: [],
  selectedModel: '',
  approvalModels: [],
  approvalModel: profileStorage.getItem('codex-webui-approval-model') || '',
  workspaceContext: null,
  projectless: false,
  composerMode: 'local',
  planMode: false,
  permissionMode: preferredPermissionMode,
  permissionProfiles: [],
  permissionVisibility: {
    autoReview: profileStorage.getItem('codex-webui-permission-auto-review') === 'true',
    fullAccess: profileStorage.getItem('codex-webui-permission-full-access') !== 'false',
  },
  goalMode: false,
  backgroundAgentsVisible: false,
  cloudStartingState: null,
  placeholderText: null,
  composerMentions: [],
  history: null,
  tokenUsage: new Map(),
  items: new Map(),
  turns: new Map(),
  activities: new Map(),
  activityItems: new Map(),
  sideTasks: new Map(),
  dividers: new Map(),
  changes: new Map(),
  requestCards: new Map(),
  pendingServerRequests: new Map(),
  motion: new Map(),
  turnDiffs: new Map(),
  activeReview: null,
  account: null,
  accountUsage: null,
  connected: false,
  everConnected: false,
  recovering: false,
  followConversationOutput: true,
  config: { home: '', defaultCwd: '', profile: codexProfile },
};
const conversationDiagnostics = createConversationDiagnostics();
const threadActivities = createThreadActivityTracker();
const submissionJournal = browserStorage.recovery;
const conversationStore = createConversationStore(
  { profile: codexProfile },
  { diagnostics: conversationDiagnostics, submissionJournal },
);
const restoredReasoningTokens = new Map();
const conversationController = createConversationController({
  store: conversationStore,
  rpc: (method, params) => rpc(method, params),
  trace: (event, reason) => conversationDiagnostics.record(event, conversationStore.state, reason),
  canPoll: () => Boolean(state.active) && (!state.history || state.history.initialized),
  pollDelay: (delay) => (document.visibilityState === 'hidden' ? Math.max(delay, 6000) : delay),
  onContextUsage: receiveContextUsage,
  onInputStatus: receiveThreadInputStatus,
  onPoll: (turn) => {
    renderPendingServerRequests();
    void syncSideTaskActivities();
    if (turn && turn.status !== 'inProgress') void startNextQueuedSubmission();
  },
});
const conversationActions = createConversationActions({
  state,
  store: conversationStore,
  controller: conversationController,
  journal: submissionJournal,
  rpc,
  models: modelSettings,
  inputLocked: composerInputLocked,
  ensureContext: ensureConversationContext,
  queuePolicy: () => ({
    ...speedRequestPolicy(),
    ...(usesApiApprovalModels() ? permissionTurnPolicy(state.active.cwd) : {}),
  }),
  effects: {
    threadChanged: () => {
      renderHeader();
      renderModels();
    },
    error: (error) => {
      if (!error?.silentTransportSwitch) toast(t(threadInputErrorMessage(error)), 5200);
    },
    sync: () => scheduleActiveThreadSync(0),
  },
  switchError: transportSwitchError,
});
let folderBrowse = { path: '~', parent: null, selected: null };
const reviewPreferences = createReviewPreferences(
  JSON.parse(profileStorage.getItem('codex-webui-review-preferences') || '{}'),
);
let reviewPatchState = 'undo';
let sidePanelReturnFocus = null,
  summaryPanelReturnFocus = null,
  imageViewerReturnFocus = null;
let bottomPanelLastView = null;
let sidebarLayoutMobile = null;
let pendingFullAccessAction = 'select';
const profileTransfer = mountProfileTransfer({
  dialog: $('#profileCopyDialog'),
  profile: codexProfile,
  fetch: (...args) => fetch(...args),
  translate: t,
  canCopy: canCopyThreadToProfile,
  canNavigate: () =>
    !$('#prompt').value &&
    !document.querySelector('.user-message-editor') &&
    !conversationStore.state.activeTurnId &&
    !conversationStore.pending().length,
  navigate: (path) => location.assign(path),
});
let settingsMobileLayout = matchMedia('(max-width:480px)').matches;
const createTerminalState = (hostId, panelId) => ({
  hostId,
  panelId,
  term: null,
  fit: null,
  ws: null,
  connection: null,
  resizeObserver: null,
  reconnectTimer: null,
});
const terminalStates = {
  bottom: createTerminalState('terminalHost', 'bottomPanel'),
  side: createTerminalState('sideTerminalHost', 'sidePanel'),
};
const contextUsageView = createContextUsageView({ root: $('#contextUsage'), translate: t });
mountPanelResize({
  root: $('#app'),
  storage: profileStorage,
  onResize: () => {
    for (const terminalState of Object.values(terminalStates))
      requestAnimationFrame(() => fitTerminal(terminalState));
  },
});
const contextUsageMetadata = new Map();
const filesPanel = createFilesPanel({
  root: $('#filesPanel'),
  getCwd: currentComposerCwd,
  fetch: (...args) => fetch(...args),
  translate: t,
  icon: codexIcon,
});
function syncFilesPanel() {
  if (!$('#filesPanel').hidden) void filesPanel.sync();
}
const browserState = { history: [], index: -1, loadTimer: null, loadRequest: 0 };
const accountRequestGate = createLatestRequestGate();
const accountUsageRequestGate = createLatestRequestGate();
const workspaceContextRequestGate = createLatestRequestGate();
const permissionProfileRequestGate = createLatestRequestGate();
const conversationRequestGate = createLatestRequestGate();
const autocompleteState = { match: null, items: [], selected: 0, requestId: 0, message: '' };
const ACTIVE_THREAD_STORAGE_KEY = 'codex-webui-active-thread';
const SIDEBAR_PROJECT_EXPANSION_KEY = 'codex-webui-sidebar-project-expansion';
const sidebarProjectExpansion = (() => {
  try {
    return JSON.parse(profileStorage.getItem(SIDEBAR_PROJECT_EXPANSION_KEY) || '{}');
  } catch {
    return {};
  }
})();
const ACTIVE_THREAD_SYNC_IDLE_MS = 2400,
  THREAD_LIST_POLL_MS = 3000,
  THREAD_PAGE_SIZE = 50,
  THREAD_SEARCH_DEBOUNCE_MS = 180;
let threadListTimer = null,
  threadListInFlight = false,
  threadListSignature = '',
  threadListCursor = null,
  threadListPages = 0,
  threadListQuery = '',
  threadListGeneration = 0,
  threadListLoading = false,
  threadListError = '',
  threadSearchTimer = null;
let conversationLastScrollTop = 0;
let conversationLayout = null;
let threadActionTarget = null,
  threadActionAnchor = null,
  renamingThreadId = null,
  renamingThreadDraft = '',
  renamingThreadSaving = false,
  pendingDeleteThread = null;

const icons = {
  chevron: codexIcon('chevronRight', 'activity-chevron'),
  terminal: codexIcon('terminal'),
  file: codexIcon('file'),
  search: codexIcon('search'),
  tool: codexIcon('wrench'),
  check: codexIcon('check'),
};
const {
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
} = createConversationPresentation({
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
});
const conversationView = createConversationView({
  root: $('#conversation'),
  caches: state,
  cwd: imageCwd,
  translate: t,
  userActions: renderUserMessageActions,
  assistantActions: renderAssistantMessageActions,
  createActivity: createActivityGroup,
  paintActivity: addActivity,
  requestFrame: (callback) => requestAnimationFrame(callback),
  cancelFrame: (id) => globalThis.cancelAnimationFrame?.(id),
  onStreamPaint: scrollBottom,
  finishActivity: updateActivitySummary,
  disposeItem: disposeActivity,
  finishTurn: (turn) =>
    syncWorkedForDivider(
      turn.id,
      turnDurationMs(turn),
      turn.status,
      turn.error || turn.failure,
      turn,
    ),
  itemChanged: (item, turnId) => {
    if (item.type === 'fileChange') {
      for (const change of item.changes || [])
        state.changes.set(change.path || change.filePath || 'Changed file', change);
      syncTurnReviewFromItems(turnId);
      renderChanges();
    }
    if (item.type === 'collabAgentToolCall' || item.type === 'subAgentActivity')
      updateSideTasks(item);
  },
});
const projectedConversationItems = new Map();
function ensureConversationContext() {
  if (conversationStore.state.context?.threadId !== state.active?.id)
    conversationStore.reset({ threadId: state.active?.id, profile: codexProfile });
}
function ingestConversation(event) {
  ensureConversationContext();
  return conversationStore.dispatch(event);
}
conversationStore.subscribe((event) => {
  if (!state.active || state.active.id !== conversationStore.state.context.threadId) return;
  if (event.type === 'delta') {
    const entity = conversationStore.lookup(event.turnId, event.itemId),
      cached = entity && projectedConversationItems.get(entity.key);
    const item = cached && conversationStore.item(event.turnId, event.itemId, true);
    if (item) {
      Object.assign(cached, entity.data);
      state.activityItems.get(event.turnId)?.set(String(item.id), item);
      if (conversationView.streamDelta(conversationStore, event, item)) return;
    }
  }
  for (const turn of conversationStore.state.turns.values()) {
    const signature = turn.order
      .filter((key) => conversationStore.state.entities.get(key)?.data.type === 'reasoning')
      .join(',');
    if (!signature || restoredReasoningTokens.get(turn.key) === signature) continue;
    restoredReasoningTokens.set(turn.key, signature);
    const stored = storedReasoningGroups(state.active.id, turn.id);
    if (stored.groups.length)
      conversationStore.dispatch({
        type: 'restoreReasoning',
        turnId: turn.id,
        groups: stored.groups,
        silent: true,
      });
  }
  const turns = state.active.turns || (state.active.turns = []);
  turns.splice(0, turns.length, ...conversationStore.turns());
  projectedConversationItems.clear();
  for (const turn of turns)
    for (const item of turn.items) projectedConversationItems.set(item._key, item);
  state.activityItems = new Map(
    conversationStore
      .turns(true)
      .map((turn) => [turn.id, new Map(turn.items.map((item) => [String(item.id), item]))]),
  );
  try {
    conversationView.render(conversationStore);
  } catch (error) {
    conversationDiagnostics.record({ type: 'snapshot' }, conversationStore.state, 'render');
    throw error;
  }
  $('#sendButton').dataset.turnId = conversationStore.state.activeTurnId;
  syncComposerSubmitState();
  syncMessageActionAvailability();
  scrollBottom();
});
const approvalView = createApprovalView({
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
});
const { unlockApprovalAudio } = approvalView;
mountConversationDiagnostics({
  root: document.querySelector('[data-settings-content="general-settings"]'),
  diagnostics: conversationDiagnostics,
});
hydrateCodexIcons();
$('#windowCodexMark').innerHTML = codexInterfaceMark('window-codex-mark');
$('#emptyCodexMark').innerHTML = codexInterfaceMark('empty-codex-mark');

function renderConnectionStatus() {
  const notice = $('#connectionNotice');
  notice.hidden = !state.recovering;
  $('#connectionNoticeText').textContent = t('Reconnecting to Codex…');
}
const bridge = createBridgeTransport({
  state,
  profilePath,
  effects: {
    status: setStatus,
    disconnected: () => {
      threadActivities.disconnect();
      renderThreadActivities();
    },
    clearRequests: clearPendingServerRequests,
    connected: ({ restored }) => {
      void loadInitial(restored).then(() => {
        if (state.active?.id) void syncThreadQueue(state.active.id);
      });
      if (settingsRoutePage() === 'usage') loadAccountUsage();
      if (restored) {
        scheduleActiveThreadSync(0);
        toast(t('Connection restored'));
      }
    },
    message: (message) => {
      if (message.type === 'codex/notification')
        onNotification(message.payload.method, message.payload.params || {});
      if (message.type === 'codex/request') void onServerRequest(message.payload);
    },
  },
});
function connect() {
  return bridge.connect();
}
function rpc(method, params = {}) {
  return bridge.rpc(method, params);
}
function respondToCodex(requestId, result, error) {
  return bridge.respond(requestId, result, error);
}
function setStatus(kind, text) {
  $('#statusDot').className =
    'status-dot' + (kind === 'connected' ? ' connected' : kind === 'error' ? ' error' : '');
  $('#statusText').textContent = t(text || kind);
  renderConnectionStatus();
}
async function loadInitial(refreshAccount = false) {
  loadAccount(refreshAccount);
  try {
    const [models, , profiles] = await Promise.all([
      rpc('model/list', { limit: 100, includeHidden: true }),
      reloadThreadList($('#threadSearch').value, { resetScroll: false }),
      rpc('permissionProfile/list', { cwd: permissionProfileCwd(), limit: 100 }).catch(() => ({
        data: [],
      })),
    ]);
    state.fastModeEnabled = models.fastModeEnabled !== false;
    state.approvalModels = models.data || [];
    state.models = filterAppModels(
      state.approvalModels.filter((model) => !model.hidden),
      { allowAll: Boolean(codexProfile) },
    );
    renderModels();
    setPermissionProfiles(profiles.data || []);
    scheduleThreadListRefresh();
    const rememberedThread = routedThreadId() || profileStorage.getItem(ACTIVE_THREAD_STORAGE_KEY);
    if (!state.active && rememberedThread) await openThread(rememberedThread);
  } catch (e) {
    if (!e?.silentTransportSwitch) toast(e.message);
  }
}
async function loadAccount(refresh = false) {
  const requestId = accountRequestGate.next();
  try {
    const response = await fetch(profilePath(`/api/account${refresh ? '?refresh=1' : ''}`), {
        cache: 'no-store',
      }),
      account = await response.json();
    if (!response.ok) throw new Error(account.error || 'Cannot load account');
    if (!accountRequestGate.isCurrent(requestId)) return;
    state.account = account;
    renderAccount(account);
  } catch {
    if (accountRequestGate.isCurrent(requestId))
      renderAccount({ displayName: null, avatarUrl: null, planType: null, initials: '?' });
  }
}
function renderAccount(account) {
  state.account = account;
  const displayName = account?.displayName?.trim() || t('Settings'),
    initials = account?.initials?.trim() || '?',
    type = account?.type || 'unknown',
    plan = account?.planType
      ? `${account.planType.charAt(0).toUpperCase()}${account.planType.slice(1)} plan`
      : type === 'apiKey'
        ? t('API key mode')
        : type === 'amazonBedrock'
          ? 'Amazon Bedrock'
          : '';
  const profileMenuAvailable = type === 'chatgpt';
  $('#accountName').textContent = displayName;
  $('#accountMenuName').textContent = displayName;
  $('#settingsAccountName').textContent = displayName;
  $('#accountFooterMeta').textContent = '';
  $('#accountMenuSubtitle').textContent = plan;
  $('#settingsAccountMeta').textContent = plan || t('Codex account');
  $('#accountButton').setAttribute(
    'aria-label',
    profileMenuAvailable ? 'Open profile menu' : 'Open settings',
  );
  const avatarUrl =
      profileMenuAvailable &&
      typeof account?.avatarUrl === 'string' &&
      account.avatarUrl.startsWith('/api/account/avatar')
        ? profilePath(account.avatarUrl)
        : '',
    profileAvatars = [$('#accountMenuAvatar'), $('#settingsAccountAvatar')],
    footerAvatar = $('#accountAvatar'),
    profileAvatarClass = (avatar) =>
      `account-avatar${avatar.id === 'accountMenuAvatar' ? ' account-menu-avatar' : ''}`;
  for (const avatar of profileAvatars) {
    avatar.dataset.imageUrl = avatarUrl;
    avatar.className = `${profileAvatarClass(avatar)} account-initials`;
    avatar.textContent = initials;
  }
  if (profileMenuAvailable) {
    footerAvatar.dataset.imageUrl = avatarUrl;
    footerAvatar.className = 'account-avatar account-initials';
    footerAvatar.textContent = initials;
    profileAvatars.unshift(footerAvatar);
  } else {
    footerAvatar.dataset.imageUrl = '';
    footerAvatar.className = 'account-avatar account-settings-icon';
    footerAvatar.innerHTML = codexIcon('wrench');
  }
  if (avatarUrl) {
    const image = new Image();
    image.alt = '';
    image.src = cacheBustPath(avatarUrl);
    image.onload = () => {
      for (const avatar of profileAvatars) {
        if (avatar.dataset.imageUrl !== avatarUrl) continue;
        avatar.className = profileAvatarClass(avatar);
        avatar.replaceChildren(image.cloneNode());
      }
    };
    image.onerror = () => {
      for (const avatar of profileAvatars) {
        if (avatar.dataset.imageUrl !== avatarUrl) continue;
        avatar.className = `${profileAvatarClass(avatar)} account-initials`;
        avatar.textContent = initials;
      }
    };
  }
  if (!profileMenuAvailable) toggleAccountMenu(false);
  const apiMode = !profileMenuAvailable;
  $('#accountProfile').hidden = apiMode;
  $('#accountUsage').hidden = apiMode;
  $('#accountLogout').hidden = apiMode;
  const accountSettingsPages = [
    ...document.querySelectorAll('[data-settings-page="profile"],[data-settings-page="usage"]'),
  ];
  for (const page of accountSettingsPages) page.dataset.settingsAvailable = String(!apiMode);
  if (apiMode && accountSettingsPages.some((page) => page.classList.contains('active')))
    setSettingsPage('general-settings');
  filterSettingsNavigation($('#settingsSearch')?.value || '');
  syncPermissionSettings();
  syncPermissionControl();
}
function toggleAccountMenu(force) {
  const menu = $('#accountMenu'),
    open = force ?? menu.hidden;
  menu.hidden = !open;
  $('#accountButton').setAttribute('aria-expanded', String(open));
}
const settingsPageAliases = {
  general: 'general-settings',
  account: 'profile',
  keyboard: 'keyboard-shortcuts',
};
const settingsPages = {
  'general-settings': { title: 'General' },
  appearance: {
    title: 'Appearance',
    rows: [
      ['Theme', 'System'],
      ['Language', 'System default'],
      ['Interface scale', 'Default'],
    ],
  },
  agent: { title: 'Configuration' },
  profile: { title: 'Profile' },
  usage: { title: 'Usage' },
  'keyboard-shortcuts': { title: 'Keyboard shortcuts' },
  'plugins-settings': {
    title: 'Plugins',
    rows: [
      ['Installed plugins', 'None'],
      ['Plugin sources', 'Not configured'],
    ],
  },
  'skills-settings': { title: 'Skills', rows: [['Installed skills', 'Not configured']] },
  'browser-use': {
    title: 'Browser',
    rows: [
      ['Browser access', 'Not configured'],
      ['Network access', 'Inherited from permissions'],
    ],
  },
  'computer-use': { title: 'Computer use', rows: [['Computer use', 'Not configured']] },
  connections: { title: 'Connections', rows: [['Connected services', 'None']] },
  'cloud-settings': {
    title: 'Cloud preferences',
    rows: [
      ['Diff view', 'Unified'],
      ['Branch format', 'Default'],
    ],
  },
  'cloud-environments': { title: 'Cloud environments', rows: [['Environments', 'None']] },
  'code-review': { title: 'Code review', rows: [['Review instructions', 'Not configured']] },
  'git-settings': { title: 'Git', rows: [['Git integration', 'System default']] },
  'hooks-settings': { title: 'Hooks', rows: [['Configured hooks', 'None']] },
  worktrees: { title: 'Worktrees', rows: [['Worktree behavior', 'Default']] },
  'data-controls': { title: 'Archived chats', rows: [['Archived chats', 'None']] },
};
function normalizeSettingsPage(page = 'general-settings') {
  const candidate = settingsPageAliases[page] || page;
  return settingsPages[candidate] ? candidate : 'general-settings';
}
function settingsRoutePage(pathname = location.pathname) {
  const match = pathname.match(/^\/settings(?:\/([^/]+))?\/?$/);
  return match ? normalizeSettingsPage(match[1] || 'general-settings') : null;
}
function settingsPath(page) {
  return threadPath(state.active?.id || routedThreadId(), `/settings/${page}`);
}
function settingsPlaceholderRows(page) {
  if (page === 'agent')
    return [
      ['Model', modelDisplay(selectedModel())],
      ['Reasoning effort', reasoningLabel($('#effortSelect').value)],
      ['Approval', selectedPermission().label],
      ['Web search', 'Automatic'],
    ];
  return settingsPages[page]?.rows || [];
}
function renderSettingsPlaceholder(page) {
  const definition = settingsPages[page],
    title = $('#settingsPlaceholderTitle'),
    description = $('#settingsPlaceholderDescription'),
    rows = $('#settingsPlaceholderRows');
  title.textContent = t(definition.title);
  description.hidden = true;
  description.textContent = '';
  rows.replaceChildren();
  for (const [label, value] of settingsPlaceholderRows(page)) {
    const row = document.createElement('div');
    row.className = 'settings-row settings-readonly-row';
    const copy = document.createElement('span'),
      strong = document.createElement('strong'),
      status = document.createElement('span');
    strong.textContent = t(label);
    copy.append(strong);
    if (label === 'Reasoning effort') {
      status.dataset.i18nIgnore = '';
      status.textContent = value;
    } else status.textContent = t(value);
    row.append(copy, status);
    rows.append(row);
  }
}
function setSettingsPage(page = 'general-settings', { updateRoute = true } = {}) {
  const selected = normalizeSettingsPage(page),
    contentPage = ['general-settings', 'profile', 'usage', 'keyboard-shortcuts'].includes(selected)
      ? selected
      : 'placeholder';
  for (const button of document.querySelectorAll('[data-settings-page]'))
    button.classList.toggle('active', button.dataset.settingsPage === selected);
  for (const content of document.querySelectorAll('[data-settings-content]'))
    content.hidden = content.dataset.settingsContent !== contentPage;
  if (contentPage === 'placeholder') renderSettingsPlaceholder(selected);
  if (selected === 'usage') {
    renderAccountUsage();
    if (state.connected) loadAccountUsage();
  }
  $('#settingsPageTitle').textContent = t(settingsPages[selected].title);
  $('#settingsContent')?.scrollTo({ top: 0 });
  if (updateRoute && settingsRoutePage())
    history.replaceState(
      { ...history.state, codexWebuiSettings: true },
      '',
      settingsPath(selected),
    );
}
function filterSettingsNavigation(query = '') {
  const normalized = query.trim().toLocaleLowerCase(),
    clear = $('#clearSettingsSearch');
  let visible = 0;
  if (clear) clear.hidden = !normalized;
  for (const group of document.querySelectorAll('[data-settings-group]')) {
    let groupVisible = 0;
    for (const button of group.querySelectorAll('[data-settings-page]')) {
      const available = button.dataset.settingsAvailable !== 'false',
        matches = !normalized || button.textContent.toLocaleLowerCase().includes(normalized);
      button.hidden = !available || !matches;
      if (!button.hidden) {
        groupVisible++;
        visible++;
      }
    }
    group.hidden = groupVisible === 0;
  }
  $('#settingsNavEmpty').hidden = visible !== 0;
}
function clearSettingsSearch() {
  const input = $('#settingsSearch');
  input.value = '';
  filterSettingsNavigation();
  input.focus();
}
function showSettingsMobileNavigation() {
  const dialog = $('#settingsDialog');
  dialog.dataset.mobilePage = 'false';
  requestAnimationFrame(() => $('#settingsSearch').focus());
}
function syncSettingsResponsiveLayout() {
  const mobile = matchMedia('(max-width:480px)').matches;
  if (mobile === settingsMobileLayout) return;
  settingsMobileLayout = mobile;
  const dialog = $('#settingsDialog');
  if (dialog.open) dialog.dataset.mobilePage = String(mobile);
}
function hideSettings() {
  const dialog = $('#settingsDialog');
  if (dialog.open) dialog.close();
  document.body.classList.remove('settings-open');
}
function closeSettings() {
  if (settingsRoutePage()) {
    if (typeof history.state?.codexSettingsReturnPath === 'string') {
      history.back();
      return;
    }
    history.replaceState({}, '', threadPath(state.active?.id || routedThreadId()));
    hideSettings();
    return;
  }
  hideSettings();
}
$('#closeSettingsNav').onclick = closeSettings;
$('#settingsMobileBack').onclick = showSettingsMobileNavigation;
for (const button of document.querySelectorAll('.settings-page .settings-mobile-back'))
  button.onclick = showSettingsMobileNavigation;
$('#settingsSearch').oninput = (event) => filterSettingsNavigation(event.currentTarget.value);
$('#clearSettingsSearch').onclick = clearSettingsSearch;
$('#settingsSearch').onkeydown = (event) => {
  if (event.key === 'Escape' && event.currentTarget.value) {
    event.preventDefault();
    clearSettingsSearch();
  }
};
addEventListener('resize', syncSettingsResponsiveLayout);
addEventListener('popstate', () => {
  const page = settingsRoutePage();
  if (page) {
    showSettings(page, { updateRoute: false });
    return;
  }
  hideSettings();
});
function showSettings(page = 'general-settings', { updateRoute = true } = {}) {
  toggleAccountMenu(false);
  syncPermissionSettings();
  $('#settingsPermissionValue').textContent = t(selectedPermission().label);
  $('#settingsProjectValue').textContent = state.projectless
    ? t('No project')
    : shortPath(state.active?.cwd || $('#projectPath').textContent);
  $('#settingsSearch').value = '';
  filterSettingsNavigation();
  setSettingsPage(page, { updateRoute });
  const dialog = $('#settingsDialog'),
    mobile = matchMedia('(max-width:480px)').matches;
  settingsMobileLayout = mobile;
  dialog.dataset.mobilePage = String(mobile);
  if (!dialog.open) dialog.show();
  document.body.classList.add('settings-open');
  requestAnimationFrame(() => {
    const target = mobile ? $('#settingsSearch') : document.querySelector('.settings-nav-back');
    target?.focus();
  });
}
function openSettings(page = 'general-settings') {
  const selected = normalizeSettingsPage(page),
    current = settingsRoutePage();
  if (!current) {
    history.pushState(
      {
        codexWebuiSettings: true,
        codexSettingsReturnPath: location.pathname + location.search + location.hash,
      },
      '',
      settingsPath(selected),
    );
  } else if (current !== selected) {
    history.replaceState(
      { ...history.state, codexWebuiSettings: true },
      '',
      settingsPath(selected),
    );
  }
  showSettings(selected, { updateRoute: false });
}
function usageWindowLabel(window, index) {
  const minutes = Number(window?.windowDurationMins);
  if (minutes === 300) return t('5-hour limit');
  if (minutes === 10080) return t('Weekly limit');
  return t(index === 0 ? 'Primary limit' : 'Secondary limit');
}
function usageResetLabel(resetsAt) {
  const timestamp = Number(resetsAt);
  if (!Number.isFinite(timestamp) || timestamp <= 0) return '';
  const value = new Date(timestamp * 1000).toLocaleString(
    i18n.locale === 'zh-CN' ? 'zh-CN' : undefined,
    { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' },
  );
  return `${t('Resets')} ${value}`;
}
function usageSnapshots(payload) {
  const snapshots = Object.values(payload?.rateLimitsByLimitId || {}).filter(Boolean);
  return snapshots.length ? snapshots : payload?.rateLimits ? [payload.rateLimits] : [];
}
function renderAccountUsage(payload = state.accountUsage) {
  const content = $('#settingsUsageContent');
  if (!content) return;
  content.replaceChildren();
  if (!payload) {
    const stateNode = document.createElement('div');
    stateNode.className = 'settings-usage-state';
    stateNode.textContent = t('Loading usage…');
    content.append(stateNode);
    return;
  }
  const snapshots = usageSnapshots(payload),
    showGroupTitles = snapshots.length > 1;
  let rendered = false;
  for (const snapshot of snapshots) {
    const windows = [snapshot.primary, snapshot.secondary],
      hasCredits = snapshot.credits?.hasCredits;
    if (!windows.some(Boolean) && !hasCredits) continue;
    rendered = true;
    const group = document.createElement('section');
    group.className = 'settings-usage-group';
    const groupName = snapshot.limitName || snapshot.limitId;
    if (showGroupTitles && groupName) {
      const title = document.createElement('h2');
      title.textContent = groupName;
      group.append(title);
    }
    const list = document.createElement('div');
    list.className = 'settings-usage-list';
    windows.forEach((window, index) => {
      if (!window) return;
      const used = Math.min(100, Math.max(0, Number(window.usedPercent) || 0)),
        card = document.createElement('div');
      card.className = 'settings-usage-card';
      const header = document.createElement('div');
      header.className = 'settings-usage-head';
      const label = document.createElement('strong'),
        percent = document.createElement('span');
      label.textContent = usageWindowLabel(window, index);
      percent.textContent = t('{percent}% used', { percent: Math.round(used) });
      header.append(label, percent);
      const track = document.createElement('div');
      track.className = 'settings-usage-track';
      track.setAttribute('role', 'progressbar');
      track.setAttribute('aria-label', label.textContent);
      track.setAttribute('aria-valuemin', '0');
      track.setAttribute('aria-valuemax', '100');
      track.setAttribute('aria-valuenow', String(Math.round(used)));
      const fill = document.createElement('span');
      fill.className = 'settings-usage-fill';
      fill.style.width = `${used}%`;
      track.append(fill);
      card.append(header, track);
      const reset = usageResetLabel(window.resetsAt);
      if (reset) {
        const detail = document.createElement('small');
        detail.textContent = reset;
        card.append(detail);
      }
      list.append(card);
    });
    if (hasCredits) {
      const credits = document.createElement('div');
      credits.className = 'settings-usage-card settings-usage-credits';
      const label = document.createElement('strong'),
        value = document.createElement('span');
      label.textContent = t('Credits');
      value.textContent = snapshot.credits.unlimited
        ? t('Unlimited')
        : (snapshot.credits.balance ?? t('Unavailable'));
      credits.append(label, value);
      list.append(credits);
    }
    group.append(list);
    content.append(group);
  }
  if (!rendered) {
    const stateNode = document.createElement('div');
    stateNode.className = 'settings-usage-state';
    stateNode.textContent = t('Usage information is unavailable.');
    content.append(stateNode);
  }
}
async function loadAccountUsage() {
  if (!state.connected) return;
  const requestId = accountUsageRequestGate.next();
  state.accountUsage = null;
  renderAccountUsage();
  try {
    const usage = await rpc('account/rateLimits/read');
    if (!accountUsageRequestGate.isCurrent(requestId)) return;
    state.accountUsage = usage;
    renderAccountUsage();
  } catch (error) {
    if (!accountUsageRequestGate.isCurrent(requestId) || error?.silentTransportSwitch) return;
    state.accountUsage = {};
    renderAccountUsage();
  }
}
function reasoningLabel(value) {
  return String(value || 'medium');
}
function modelDisplay(model, stripPrefix = false) {
  const value = String(
    model?.displayName || model?.model || state.selectedModel || 'Select model',
  ).trim();
  if (!stripPrefix) return value;
  return value.replace(/^GPT-/i, '').trim() || value;
}
function selectedModel() {
  return state.models.find((x) => x.model === state.selectedModel);
}
function renderModels() {
  const saved = modelSettings.current(state.active),
    selection = selectModelState(state.models, saved.model);
  state.selectedModel = saved.model || selection.model;
  updateEfforts(saved.effort || selection.effort, Boolean(saved.effort));
  syncModelLabel();
  renderModelMenuMain();
  syncApprovalModelControl();
}
function chooseModel(model, keepOpen = false) {
  const previous = $('#effortSelect').value;
  state.selectedModel = model;
  updateEfforts(previous);
  modelSettings.choose(state.active?.id, { model, effort: $('#effortSelect').value });
  syncModelLabel();
  if (keepOpen) renderModelMenuMain();
  else closeModelMenu();
  toast(`Model: ${modelDisplay(selectedModel())}`);
}
function syncModelLabel() {
  const model = selectedModel(),
    speed = modelSpeed();
  $('#modelLabel').textContent =
    state.active && !modelSettings.current(state.active).model
      ? t('Select model')
      : modelDisplay(model, true);
  $('#effortLabel').textContent =
    reasoningLabel($('#effortSelect').value) +
    (speed.available && speed.selection === 'fast' ? ` · ${t('Fast')}` : '');
}
function updateEfforts(preferred, preserve = false) {
  const model = selectedModel(),
    effort = $('#effortSelect');
  effort.innerHTML = '';
  const supported = model?.supportedReasoningEfforts || [],
    values = supported.map((item) => item.reasoningEffort).filter(Boolean);
  if (!values.length || (preserve && preferred && !values.includes(preferred)))
    values.push(preferred || model?.defaultReasoningEffort || 'medium');
  const selected =
    [preferred, model?.defaultReasoningEffort, values[0], 'medium'].find((value) =>
      values.includes(value),
    ) || 'medium';
  for (const value of values.length ? values : ['medium']) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = value;
    option.selected = value === selected;
    effort.append(option);
  }
  $('#effortLabel').textContent = reasoningLabel(effort.value);
}
function renderContextUsage() {
  const threadId = state.active?.id;
  contextUsageView.render({
    ...contextUsageMetadata.get(threadId),
    tokenUsage: state.tokenUsage.get(threadId),
  });
}
function recordContextUsage(threadId, tokenUsage, report = {}) {
  if (!threadId || !tokenUsage) return;
  state.tokenUsage.set(threadId, tokenUsage);
  contextUsageMetadata.set(threadId, {
    updatedAt: Object.hasOwn(report, 'updatedAt') ? report.updatedAt : new Date().toISOString(),
    awaitingUsageAfterCompaction: Boolean(report.awaitingUsageAfterCompaction),
    receivedGeneration: conversationStore.state.context?.generation,
    receivedRevision: conversationStore.state.revision,
  });
  if (state.active?.id === threadId) renderContextUsage();
}
function receiveContextUsage(report, fence = {}) {
  const threadId = state.active?.id;
  if (!threadId || !report?.tokenUsage) return;
  if (!conversationStore.isCurrent(fence.context)) return;
  const known = contextUsageMetadata.get(threadId);
  if (
    known?.invalidBefore &&
    (!report.updatedAt || Date.parse(report.updatedAt) < known.invalidBefore)
  )
    return;
  if (
    fence.since !== undefined &&
    known?.receivedGeneration === fence.context?.generation &&
    known?.receivedRevision > fence.since
  )
    return;
  if (
    known?.updatedAt &&
    report.updatedAt &&
    Date.parse(report.updatedAt) < Date.parse(known.updatedAt)
  )
    return;
  recordContextUsage(threadId, report.tokenUsage, report);
}
function menuTitle(text, back = false) {
  return `<div class="model-menu-title-row">${back ? `<button type="button" class="model-menu-back" id="modelMenuBack" aria-label="Back">${codexIcon('chevronLeft')}</button>` : ''}<div class="model-menu-title">${escapeHtml(text)}</div></div>`;
}
function renderModelMenuMain() {
  const menu = $('#modelMenu'),
    model = selectedModel(),
    effort = $('#effortSelect');
  menu.innerHTML = `<div class="model-menu-view model-menu-view-main">${menuTitle('Reasoning')}<div class="model-menu-list" data-model-menu-efforts></div>${modelSpeed().available ? `<div class="model-menu-separator"></div>${menuTitle('Speed')}<div class="model-menu-list" data-model-menu-speed></div>` : ''}<div class="model-menu-separator"></div><button type="button" class="model-submenu-button" id="modelSubmenuButton"><span>Model</span><span class="model-submenu-value">${escapeHtml(modelDisplay(model))}</span>${codexIcon('chevronRight')}</button></div>`;
  const list = menu.querySelector('[data-model-menu-efforts]');
  for (const option of effort.options) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'model-effort-row';
    button.dataset.value = option.value;
    button.setAttribute('aria-checked', String(option.selected));
    button.innerHTML = `<span data-i18n-ignore>${escapeHtml(reasoningLabel(option.value))}</span><span class="model-check">${option.selected ? codexIcon('check') : ''}</span>`;
    button.onclick = () => chooseEffort(option.value);
    list.append(button);
  }
  menu.querySelector('#modelSubmenuButton').onclick = renderModelSubmenu;
  renderSpeedOptions();
}
function renderModelSubmenu() {
  const menu = $('#modelMenu');
  menu.innerHTML = `<div class="model-menu-view model-menu-view-models">${menuTitle('Model', true)}<div class="model-menu-list model-list"></div></div>`;
  menu.querySelector('#modelMenuBack').onclick = renderModelMenuMain;
  const list = menu.querySelector('.model-list');
  for (const model of state.models) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'model-option';
    button.role = 'menuitemradio';
    button.dataset.model = model.model;
    button.setAttribute('aria-checked', String(model.model === state.selectedModel));
    button.innerHTML = `<span class="model-option-copy"><strong>${escapeHtml(modelDisplay(model))}</strong>${model.description ? `<small>${escapeHtml(model.description)}</small>` : ''}</span><span class="model-check">${model.model === state.selectedModel ? codexIcon('check') : ''}</span>`;
    button.onclick = () => chooseModel(model.model);
    list.append(button);
  }
}
function chooseEffort(value) {
  const effort = $('#effortSelect');
  if (![...effort.options].some((option) => option.value === value)) return;
  effort.value = value;
  modelSettings.choose(state.active?.id, { ...modelSettings.current(state.active), effort: value });
  syncModelLabel();
  closeModelMenu();
  toast(`Reasoning: ${reasoningLabel(value)}`);
}
const speedLabels = { default: 'Use thread settings', standard: 'Standard', fast: 'Fast' };
function modelSpeed() {
  return resolveModelSpeed(
    selectedModel(),
    state.speed,
    state.config.speedControl === true && state.fastModeEnabled,
  );
}
function speedRequestPolicy() {
  return state.config.speedControl === true ? modelSpeed().policy : {};
}
function renderSpeedOptions() {
  const list = $('[data-model-menu-speed]');
  if (!list) return;
  const selected = modelSpeed().selection;
  for (const value of ['default', 'standard', 'fast']) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'model-effort-row';
    button.role = 'menuitemradio';
    button.dataset.speed = value;
    button.setAttribute('aria-checked', String(value === selected));
    button.innerHTML = `<span>${escapeHtml(t(value === 'fast' ? 'Fast (higher usage)' : speedLabels[value]))}</span><span class="model-check">${value === selected ? codexIcon('check') : ''}</span>`;
    button.onclick = () => chooseSpeed(value);
    list.append(button);
  }
}
function chooseSpeed(value) {
  if (!Object.hasOwn(speedLabels, value) || !modelSpeed().available) return;
  state.speed = value;
  if (value === 'default') profileStorage.removeItem('codex-webui-speed');
  else profileStorage.setItem('codex-webui-speed', value);
  syncModelLabel();
  closeModelMenu();
  toast(t('Speed: {speed}', { speed: t(speedLabels[value]) }));
}
function modelRequestPolicy(includeEffort = false) {
  const saved = modelSettings.current(state.active),
    useDefault = !state.active && !codexProfile;
  return {
    ...(saved.model || useDefault ? { model: saved.model || state.selectedModel } : {}),
    ...(includeEffort && (saved.effort || useDefault)
      ? { effort: saved.effort || $('#effortSelect').value }
      : {}),
    ...speedRequestPolicy(),
  };
}
addEventListener('storage', (event) => {
  if (
    event.key === null ||
    event.key === profileStorageKey(modelSettings.storageKey(state.active?.id), codexProfile)
  )
    renderModels();
});
function openModelMenu(view = 'main') {
  closeApprovalModelMenu();
  closePermissionMenu();
  if (view === 'models') renderModelSubmenu();
  else renderModelMenuMain();
  $('#modelMenu').hidden = false;
  $('#modelButton').setAttribute('aria-expanded', 'true');
}
function toggleModelMenu() {
  const menu = $('#modelMenu');
  if (menu.hidden) openModelMenu();
  else closeModelMenu();
}
function closeModelMenu() {
  const menu = $('#modelMenu');
  menu.hidden = true;
  $('#modelButton').setAttribute('aria-expanded', 'false');
}
// Account identity may be shared with a subscription or unavailable for a relay.
// The runtime capability describes the provider actually used by this profile.
function usesApiApprovalModels() {
  return state.config.approvalModelRouting === true || state.account?.type === 'apiKey';
}
function syncApprovalModelControl() {
  const visible = usesApiApprovalModels() && state.permissionMode === 'guardian-approvals';
  $('#approvalModelPicker').hidden = !visible;
  const model = state.approvalModel || t('None'),
    label = t('Approval model: {model}', { model });
  $('#approvalModelLabel').textContent = model;
  $('#approvalModelButton').setAttribute('aria-label', label);
  $('#approvalModelButton').disabled = state.config.approvalModelRouting !== true;
  $('#approvalModelButton').title =
    state.config.approvalModelRouting !== true
      ? t('Approval model routing is unavailable for this provider')
      : label;
  if (!visible) closeApprovalModelMenu();
  else if (!$('#approvalModelMenu').hidden) renderApprovalModelOptions();
}
function renderApprovalModelOptions() {
  const list = $('#approvalModelOptions'),
    query = $('#approvalModelSearch').value.trim(),
    models = new Map();
  for (const model of state.approvalModels) {
    if (typeof model?.model === 'string' && model.model.trim())
      models.set(model.model, model.displayName || model.model);
  }
  if (state.approvalModel && !models.has(state.approvalModel))
    models.set(state.approvalModel, state.approvalModel);
  list.replaceChildren();
  const option = (value, label) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'model-effort-row';
    button.role = 'menuitemradio';
    button.dataset.approvalModel = value;
    const checked = value === state.approvalModel;
    button.setAttribute('aria-checked', String(checked));
    const name = document.createElement('span');
    name.textContent = label;
    button.append(name);
    if (checked) {
      const check = document.createElement('span');
      check.className = 'model-check';
      check.innerHTML = codexIcon('check');
      button.append(check);
    }
    button.onclick = () => chooseApprovalModel(value);
    list.append(button);
  };
  option('', t('None'));
  for (const [value, label] of models)
    if (!query || `${value} ${label}`.toLocaleLowerCase().includes(query.toLocaleLowerCase()))
      option(value, label === value ? value : `${label} · ${value}`);
  if (query && !models.has(query)) option(query, t('Use {model}', { model: query }));
}
function chooseApprovalModel(model) {
  if (state.config.approvalModelRouting !== true) return;
  if (typeof model !== 'string' || model.length > 512 || /[\x00-\x1f\x7f]/.test(model)) return;
  state.approvalModel = model.trim();
  if (state.approvalModel)
    profileStorage.setItem('codex-webui-approval-model', state.approvalModel);
  else profileStorage.removeItem('codex-webui-approval-model');
  closeApprovalModelMenu();
  syncApprovalModelControl();
}
function closeApprovalModelMenu() {
  $('#approvalModelMenu').hidden = true;
  $('#approvalModelButton').setAttribute('aria-expanded', 'false');
}
function toggleApprovalModelMenu() {
  if (!$('#approvalModelMenu').hidden) {
    closeApprovalModelMenu();
    return;
  }
  closeModelMenu();
  closePermissionMenu();
  $('#approvalModelSearch').value = '';
  renderApprovalModelOptions();
  $('#approvalModelMenu').hidden = false;
  $('#approvalModelButton').setAttribute('aria-expanded', 'true');
  $('#approvalModelSearch').focus();
}
const permissionModes = {
  default: {
    kind: 'legacy',
    label: 'Ask for approval',
    description: 'Always ask for permission before editing external files or using the internet',
    icon: 'shield',
    approvalPolicy: 'on-request',
    approvalsReviewer: 'user',
    sandbox: 'workspace-write',
  },
  'guardian-approvals': {
    kind: 'legacy',
    label: 'Approve for me',
    description: 'Only ask for actions detected as potentially unsafe',
    icon: 'shield',
    approvalPolicy: 'on-request',
    approvalsReviewer: 'auto_review',
    sandbox: 'workspace-write',
  },
  'full-access': {
    kind: 'legacy',
    label: 'Full access',
    description: 'Unrestricted access to the internet and any file on your computer',
    icon: 'terminal',
    approvalPolicy: 'never',
    approvalsReviewer: 'user',
    sandbox: 'danger-full-access',
  },
};
const PERMISSION_PROFILE_PREFIX = 'profile:';
const RESERVED_PERMISSION_PROFILE_IDS = new Set([
  'default',
  'guardian-approvals',
  'full-access',
  'custom',
]);
function permissionProfileCwd() {
  if (state.projectless) return null;
  const path =
    state.active?.cwd ||
    state.workspaceContext?.cwd ||
    profileStorage.getItem('codex-webui-project') ||
    state.config.defaultCwd ||
    null;
  return typeof path === 'string' && path.startsWith('~')
    ? state.config.home + path.slice(1)
    : path;
}
function permissionProfileId(mode = state.permissionMode) {
  return String(mode || '').startsWith(PERMISSION_PROFILE_PREFIX)
    ? String(mode).slice(PERMISSION_PROFILE_PREFIX.length)
    : null;
}
// Routed profiles can choose their reviewer directly, without a settings opt-in.
// Keep the legacy visibility preference for providers without that capability.
function autoReviewAvailable() {
  return (
    state.config.approvalModelRouting === true ||
    state.account?.type === 'chatgpt' ||
    state.permissionVisibility.autoReview
  );
}
function permissionModeDefinition(mode = state.permissionMode) {
  if (permissionModes[mode]) return { mode, ...permissionModes[mode] };
  const profileId = permissionProfileId(mode),
    profile = profileId && state.permissionProfiles.find((item) => item.id === profileId);
  return profile
    ? {
        kind: 'profile',
        mode,
        profileId,
        label: profile.id,
        description: profile.description || 'Custom permission profile',
        icon: 'file',
        allowed: profile.allowed !== false,
      }
    : null;
}
function permissionModeAvailable(mode = state.permissionMode) {
  const selected = permissionModeDefinition(mode);
  if (!selected || selected.allowed === false) return false;
  if (mode === 'guardian-approvals') return autoReviewAvailable();
  if (mode === 'full-access') return state.permissionVisibility.fullAccess;
  return true;
}
// Account/profile capabilities load asynchronously. A temporary fallback must
// not replace the user's stored choice; re-evaluate it when capabilities arrive.
function normalizePermissionMode() {
  state.permissionMode = permissionModeAvailable(preferredPermissionMode)
    ? preferredPermissionMode
    : 'default';
}
function rememberPermissionMode(mode) {
  preferredPermissionMode = mode;
  profileStorage.setItem('codex-webui-permission-mode', mode);
}
function selectedPermission() {
  normalizePermissionMode();
  const selected = permissionModeDefinition() || { mode: 'default', ...permissionModes.default };
  const nativeReview = !usesApiApprovalModels() && state.account?.type === 'chatgpt';
  const routedReview = state.config.approvalModelRouting === true && Boolean(state.approvalModel);
  return selected.mode === 'guardian-approvals' && !nativeReview && !routedReview
    ? { ...selected, approvalsReviewer: 'user' }
    : selected;
}
function setPermissionProfiles(profiles = []) {
  const seen = new Set();
  state.permissionProfiles = (Array.isArray(profiles) ? profiles : []).flatMap((profile) => {
    if (!profile || typeof profile.id !== 'string') return [];
    const id = profile.id.trim(),
      key = id.toLocaleLowerCase();
    if (!id || id.startsWith(':') || RESERVED_PERMISSION_PROFILE_IDS.has(key) || seen.has(key))
      return [];
    seen.add(key);
    return [
      {
        id,
        description: typeof profile.description === 'string' ? profile.description : '',
        allowed: profile.allowed !== false,
      },
    ];
  });
  normalizePermissionMode();
  syncPermissionControl();
}
async function loadPermissionProfiles() {
  if (!state.connected) return;
  const requestId = permissionProfileRequestGate.next();
  try {
    const result = await rpc('permissionProfile/list', { cwd: permissionProfileCwd(), limit: 100 });
    if (permissionProfileRequestGate.isCurrent(requestId)) setPermissionProfiles(result.data || []);
  } catch {
    if (permissionProfileRequestGate.isCurrent(requestId)) setPermissionProfiles([]);
  }
}
function approvalModelPolicy(selected) {
  return usesApiApprovalModels()
    ? {
        approvalModel:
          selected.mode === 'guardian-approvals' && selected.approvalsReviewer === 'auto_review'
            ? state.approvalModel
            : null,
      }
    : {};
}
function permissionThreadPolicy() {
  const selected = selectedPermission(),
    routing = approvalModelPolicy(selected);
  if (selected.kind === 'profile') return { ...routing, permissions: selected.profileId };
  return {
    ...routing,
    approvalPolicy: selected.approvalPolicy,
    approvalsReviewer: selected.approvalsReviewer,
    sandbox: selected.sandbox,
  };
}
function permissionTurnPolicy(cwd) {
  const selected = selectedPermission(),
    routing = approvalModelPolicy(selected);
  if (selected.kind === 'profile')
    return {
      ...routing,
      permissions: selected.profileId,
      approvalPolicy: null,
      approvalsReviewer: null,
    };
  const sandboxPolicy =
    selected.sandbox === 'danger-full-access'
      ? { type: 'dangerFullAccess' }
      : {
          type: 'workspaceWrite',
          writableRoots: cwd ? [cwd] : [],
          networkAccess: false,
          excludeTmpdirEnvVar: false,
          excludeSlashTmp: false,
        };
  return {
    ...routing,
    permissions: null,
    approvalPolicy: selected.approvalPolicy,
    approvalsReviewer: selected.approvalsReviewer,
    sandboxPolicy,
  };
}
function renderPermissionMenu() {
  const list = $('#permissionOptions');
  if (!list) return;
  list.innerHTML = '';
  const modes = ['default'];
  if (autoReviewAvailable()) modes.push('guardian-approvals');
  if (state.permissionVisibility.fullAccess) modes.push('full-access');
  for (const profile of state.permissionProfiles)
    modes.push(`${PERMISSION_PROFILE_PREFIX}${profile.id}`);
  for (const mode of modes) {
    const option = permissionModeDefinition(mode);
    if (!option) continue;
    const checked = mode === state.permissionMode,
      button = document.createElement('button');
    button.type = 'button';
    button.className = 'permission-option';
    button.dataset.permissionMode = mode;
    button.role = 'menuitemradio';
    button.disabled = option.allowed === false;
    button.setAttribute('aria-checked', String(checked));
    const description =
      option.allowed === false ? 'Not allowed by managed settings' : option.description;
    button.innerHTML = `<span class="permission-option-icon">${codexIcon(option.icon)}</span><span class="permission-option-copy"><strong>${escapeHtml(option.label)}</strong><small>${escapeHtml(description)}</small></span><span class="permission-option-check">${checked ? codexIcon('check') : ''}</span>`;
    button.onclick = () => choosePermissionMode(mode);
    list.append(button);
  }
}
function syncPermissionSettings() {
  const autoRow = $('#settingsAutoReviewRow'),
    autoToggle = $('#settingsAutoReviewToggle'),
    fullToggle = $('#settingsFullAccessToggle');
  if (autoRow)
    autoRow.hidden =
      state.config.approvalModelRouting === true || state.account?.type === 'chatgpt';
  if (autoToggle) autoToggle.checked = autoReviewAvailable();
  if (fullToggle) fullToggle.checked = state.permissionVisibility.fullAccess;
}
function syncPermissionControl() {
  normalizePermissionMode();
  const selected = selectedPermission();
  $('#modeButton .control-label').textContent = t(state.planMode ? 'Plan mode' : selected.label);
  $('#modeButton').classList.toggle('active', state.planMode || state.permissionMode !== 'default');
  if ($('#settingsPermissionValue')) $('#settingsPermissionValue').textContent = t(selected.label);
  syncPermissionSettings();
  renderPermissionMenu();
  syncApprovalModelControl();
}
function setPermissionMode(mode) {
  if (!permissionModeAvailable(mode)) return;
  const selected = permissionModeDefinition(mode);
  rememberPermissionMode(mode);
  syncPermissionControl();
  closePermissionMenu();
  toast(selected.label);
}
function setPermissionVisibility(kind, enabled) {
  state.permissionVisibility[kind] = Boolean(enabled);
  profileStorage.setItem(
    kind === 'autoReview'
      ? 'codex-webui-permission-auto-review'
      : 'codex-webui-permission-full-access',
    String(Boolean(enabled)),
  );
  const disabledMode = kind === 'autoReview' ? 'guardian-approvals' : 'full-access';
  if (
    !enabled &&
    preferredPermissionMode === disabledMode &&
    !permissionModeAvailable(disabledMode)
  )
    rememberPermissionMode('default');
  syncPermissionControl();
}
function openPermissionMenu() {
  closeModelMenu();
  closeApprovalModelMenu();
  syncPermissionControl();
  $('#permissionMenu').hidden = false;
  $('#modeButton').setAttribute('aria-expanded', 'true');
}
function closePermissionMenu() {
  const menu = $('#permissionMenu');
  menu.hidden = true;
  $('#modeButton').setAttribute('aria-expanded', 'false');
}
function togglePermissionMenu() {
  if ($('#permissionMenu').hidden) openPermissionMenu();
  else closePermissionMenu();
}
function choosePermissionMode(mode) {
  closePermissionMenu();
  if (mode === 'full-access' && state.permissionMode !== 'full-access') {
    pendingFullAccessAction = 'select';
    const dialog = $('#fullAccessDialog');
    if (!dialog.open) dialog.showModal();
    return;
  }
  setPermissionMode(mode);
}
async function loadFolders(path = folderBrowse.path) {
  const list = $('#folderList');
  list.innerHTML = '<div class="list-state">Loading folders…</div>';
  try {
    const response = await fetch(`/api/folders?path=${encodeURIComponent(path)}`),
      data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Cannot browse folder');
    folderBrowse = { path: data.path, parent: data.parent, selected: data.path };
    $('#folderPathInput').value = data.path;
    $('#folderSelection').textContent = data.path;
    $('#folderConfirm').disabled = false;
    $('#folderUp').disabled = !data.parent;
    list.innerHTML = '';
    for (const folder of data.folders) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'folder-item';
      b.innerHTML = `${icons.file}<span>${escapeHtml(folder.name)}</span>`;
      b.ondblclick = () => loadFolders(folder.path);
      b.onclick = () => {
        folderBrowse.selected = folder.path;
        $('#folderSelection').textContent = folder.path;
        $('#folderConfirm').disabled = false;
        list.querySelectorAll('.folder-item').forEach((x) => x.classList.remove('selected'));
        b.classList.add('selected');
      };
      list.append(b);
    }
    if (!data.folders.length) list.innerHTML = '<div class="list-state">No subfolders</div>';
  } catch (e) {
    list.innerHTML = `<div class="list-state">${escapeHtml(e.message)}</div>`;
  }
}
function openFolderPicker() {
  const dialog = $('#folderDialog');
  folderBrowse.selected = null;
  dialog.showModal();
  loadFolders(
    state.projectless
      ? state.config.defaultCwd || '~/projects'
      : $('#projectPath').textContent || '~/projects',
  );
  $('#projectlessOption').classList.toggle('selected', state.projectless);
}
async function syncWorkspaceContext(path) {
  const requestId = workspaceContextRequestGate.next();
  try {
    const response = await fetch(`/api/workspace/context?cwd=${encodeURIComponent(path)}`, {
        cache: 'no-store',
      }),
      context = await response.json();
    if (!response.ok) throw new Error(context.error || 'Workspace context unavailable');
    if (!workspaceContextRequestGate.isCurrent(requestId) || state.projectless) return;
    state.workspaceContext = context;
    if (!state.active) showEmpty();
  } catch {
    if (workspaceContextRequestGate.isCurrent(requestId) && !state.projectless) {
      state.workspaceContext = {
        cwd: path,
        project: path.split('/').filter(Boolean).at(-1) || path,
        environment: 'Local',
        branch: 'No branch',
      };
      if (!state.active) showEmpty();
    }
  }
}
function syncProjectControl() {
  const button = $('#composerProjectButton'),
    label = $('#composerProjectLabel');
  button.hidden = Boolean(state.active);
  label.textContent = state.projectless ? 'Tasks' : $('#projectName').textContent || 'Project';
}
function refreshComposerPlaceholder() {
  if (composerInputLocked()) {
    $('#prompt').placeholder = t(
      threadInputStatus.checking ? 'Checking conversation access…' : THREAD_INPUT_LOCKED_MESSAGE,
    );
    return;
  }
  const followUpType = state.active
    ? state.active.source === 'cloud'
      ? 'cloud'
      : 'local'
    : undefined;
  $('#prompt').placeholder = resolveComposerPlaceholder({
    followUpType,
    composerMode: state.composerMode,
    cloudStartingState: state.cloudStartingState,
    isBackgroundSubagentsPanelVisible: state.backgroundAgentsVisible,
    isGoalModeActive: state.goalMode,
    isPlanModeActive: state.planMode,
    placeholderText: state.placeholderText,
    isHome: !state.active,
  });
}
function setWorkspace(path) {
  const name = path.split('/').filter(Boolean).at(-1) || path,
    resolved = path.replace(/^~/, state.config.home);
  workspaceContextRequestGate.next();
  state.projectless = false;
  state.workspaceContext = { cwd: resolved, project: name, environment: 'Local', branch: null };
  $('#projectPath').textContent = shortPath(path);
  $('#projectName').textContent = name;
  profileStorage.setItem('codex-webui-project', path);
  syncProjectControl();
  if (!state.active) showEmpty();
  if (!$('#summaryPanel').hidden) syncSummaryPanel();
  syncWorkspaceContext(resolved);
  if (state.connected) loadPermissionProfiles();
  syncFilesPanel();
}
function setProjectless() {
  workspaceContextRequestGate.next();
  state.projectless = true;
  state.workspaceContext = null;
  $('#projectPath').textContent = '~';
  $('#projectName').textContent = t('Tasks');
  profileStorage.setItem('codex-webui-project', '~');
  syncProjectControl();
  if (!state.active) {
    $('#threadPath').textContent = '';
    showEmpty();
  }
  if (!$('#summaryPanel').hidden) syncSummaryPanel();
  if (state.connected) loadPermissionProfiles();
  syncFilesPanel();
}
function resetReviewState() {
  state.turnDiffs.clear();
  state.activeReview = null;
  reviewPatchState = 'undo';
  $('#reviewTab').hidden = true;
  if (!$('#reviewPanelContent').hidden) setSidePanelView('launcher', 'New tab');
  renderChanges();
}
function clearConversationRuntime() {
  sideTaskRead = null;
  sideTaskReadAt = 0;
  conversationActions.resetQueue();
  conversationView.reset();
  for (const animation of state.motion.values()) animation?.destroy?.();
  projectedConversationItems.clear();
  restoredReasoningTokens.clear();
  state.items.clear();
  state.turns.clear();
  state.activities.clear();
  state.activityItems.clear();
  state.sideTasks.clear();
  state.dividers.clear();
  state.motion.clear();
  state.requestCards.clear();
  renderSideTasks();
}
function rememberActiveThread(id) {
  if (id) profileStorage.setItem(ACTIVE_THREAD_STORAGE_KEY, String(id));
  else profileStorage.removeItem(ACTIVE_THREAD_STORAGE_KEY);
}
function syncActiveThreadRoute(id) {
  history.replaceState(
    history.state,
    '',
    threadPath(id, location.pathname + location.search + location.hash),
  );
}
function startNewTask() {
  conversationController.stopPolling();
  conversationStore.reset({ profile: codexProfile });
  conversationRequestGate.next();
  resetActiveThreadSync();
  $('#sendButton').dataset.turnId = '';
  rememberActiveThread(null);
  syncActiveThreadRoute(null);
  state.active = null;
  syncDocumentTitle();
  renderModels();
  state.composerMentions = [];
  state.history = null;
  state.followConversationOutput = true;
  conversationLastScrollTop = 0;
  clearConversationRuntime();
  state.changes.clear();
  resetReviewState();
  closeComposerAutocomplete();
  $('#threadTitle').textContent = t('New task');
  $('#threadPath').textContent = state.projectless ? '' : $('#projectPath').textContent;
  $('#prompt').value = '';
  setPlanMode(false);
  syncProjectControl();
  renderContextTray();
  renderContextUsage();
  resizePrompt();
  if (!$('#summaryPanel').hidden) syncSummaryPanel();
  showEmpty();
  renderThreads();
  $('#prompt').focus();
  syncFilesPanel();
}
function useSelectedFolder() {
  if (!folderBrowse.selected) return;
  setWorkspace(folderBrowse.selected);
  $('#folderDialog').close();
  startNewTask();
}
function useProjectless() {
  setProjectless();
  $('#folderDialog').close();
  startNewTask();
}
function titleOf(t) {
  return (t.name || t.preview || 'Untitled task').replace(/\s+/g, ' ').trim().slice(0, 110);
}
function syncDocumentTitle() {
  const title = state.active ? `${titleOf(state.active)} · Codex WebUI` : 'Codex WebUI';
  if (document.title !== title) document.title = title;
}
function shortPath(path = '') {
  const home = state.config.home;
  return home && path.startsWith(home) ? '~' + path.slice(home.length) : path;
}
function sidebarProjectKey(thread = {}) {
  return thread.projectless || !thread.cwd ? '__tasks__' : String(thread.cwd).replace(/\/+$/, '');
}
function sidebarProjectName(key) {
  if (key === '__tasks__') return 'Tasks';
  if (key === state.config.home) return 'Home';
  return key.split('/').filter(Boolean).at(-1) || key;
}
function currentSidebarProjectKey() {
  if (state.projectless) return '__tasks__';
  return String(
    state.active?.cwd || state.workspaceContext?.cwd || $('#projectPath').textContent || '',
  )
    .replace(/^~/, state.config.home)
    .replace(/\/+$/, '');
}
function saveSidebarProjectExpansion() {
  profileStorage.setItem(SIDEBAR_PROJECT_EXPANSION_KEY, JSON.stringify(sidebarProjectExpansion));
}
function closeThreadActionMenu() {
  const menu = $('#threadActionMenu');
  if (threadActionAnchor) threadActionAnchor.setAttribute('aria-expanded', 'false');
  menu.hidden = true;
  threadActionTarget = null;
  threadActionAnchor = null;
}
function positionThreadActionMenu(anchor) {
  const menu = $('#threadActionMenu'),
    anchorRect = anchor.getBoundingClientRect(),
    gap = 4,
    padding = 8;
  menu.hidden = false;
  const menuRect = menu.getBoundingClientRect(),
    left = Math.min(
      innerWidth - menuRect.width - padding,
      Math.max(padding, anchorRect.right - menuRect.width),
    );
  let top = anchorRect.bottom + gap;
  if (top + menuRect.height > innerHeight - padding)
    top = Math.max(padding, anchorRect.top - menuRect.height - gap);
  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;
}
function toggleThreadActionMenu(thread, anchor) {
  if (threadActionTarget?.id === thread.id && !$('#threadActionMenu').hidden) {
    closeThreadActionMenu();
    return;
  }
  closeThreadActionMenu();
  threadActionTarget = thread;
  threadActionAnchor = anchor;
  anchor.setAttribute('aria-expanded', 'true');
  $('#copyProfileAction').disabled = !canCopyThreadToProfile(thread.id);
  positionThreadActionMenu(anchor);
  $('#renameThreadAction').focus();
}
function cancelThreadRename() {
  if (renamingThreadSaving) return;
  renamingThreadId = null;
  renamingThreadDraft = '';
  renderThreads();
}
function syncThreadRenameForm(form) {
  form.setAttribute('aria-busy', String(renamingThreadSaving));
  const input = form.querySelector('input');
  if (input.readOnly !== renamingThreadSaving) input.readOnly = renamingThreadSaving;
  form.querySelector('button[type="submit"]').disabled =
    renamingThreadSaving || !input.value.trim();
  form.querySelector('.thread-rename-cancel').disabled = renamingThreadSaving;
}
function threadRenameForm(thread) {
  const form = document.createElement('form');
  form.className = 'thread-rename-form';
  form.dataset.threadRename = thread.id;
  form.setAttribute('aria-busy', String(renamingThreadSaving));
  form.innerHTML = `<input class="thread-rename-input" aria-label="${escapeHtml(t('Rename chat'))}" maxlength="110"><button type="submit" title="${escapeHtml(t('Save'))}" aria-label="${escapeHtml(t('Save'))}">${codexIcon('check')}</button><button type="button" class="thread-rename-cancel" title="${escapeHtml(t('Cancel'))}" aria-label="${escapeHtml(t('Cancel'))}">${codexIcon('x')}</button>`;
  const input = form.querySelector('input');
  input.value = renamingThreadDraft;
  syncThreadRenameForm(form);
  input.oninput = (event) => {
    renamingThreadDraft = event.currentTarget.value;
    syncThreadRenameForm(form);
  };
  input.onkeydown = (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      cancelThreadRename();
    }
  };
  form.querySelector('.thread-rename-cancel').onclick = cancelThreadRename;
  form.onsubmit = (event) => submitThreadRename(event, thread.id);
  requestAnimationFrame(() => {
    if (renamingThreadId === thread.id && !renamingThreadSaving && input.isConnected) {
      input.focus();
      input.select();
    }
  });
  return form;
}
function beginThreadRename(thread) {
  closeThreadActionMenu();
  renamingThreadId = thread.id;
  renamingThreadDraft = thread.name || titleOf(thread);
  renamingThreadSaving = false;
  renderThreads();
}
async function submitThreadRename(event, threadId) {
  event.preventDefault();
  if (renamingThreadSaving || renamingThreadId !== threadId) return;
  const name = renamingThreadDraft.trim();
  if (!name) {
    toast(t('Chat name cannot be empty'));
    return;
  }
  renamingThreadSaving = true;
  renderThreads();
  try {
    await rpc('thread/name/set', { threadId, name });
    const thread = state.threads.find((item) => item.id === threadId);
    if (thread) thread.name = name;
    if (state.active?.id === threadId) state.active.name = name;
    if (renamingThreadId === threadId) {
      renamingThreadId = null;
      renamingThreadDraft = '';
      renamingThreadSaving = false;
    }
    toast(t('Chat renamed'));
    renderThreads();
    renderHeader();
  } catch (error) {
    if (!error?.silentTransportSwitch)
      toast(error?.message || t('Could not rename this chat'), 4200);
  } finally {
    if (renamingThreadId === threadId) {
      renamingThreadSaving = false;
      renderThreads();
    }
  }
}
function openThreadDeleteDialog(thread) {
  const returnFocus = threadActionAnchor;
  closeThreadActionMenu();
  pendingDeleteThread = { id: thread.id, title: titleOf(thread), returnFocus };
  $('#threadDeleteDescription').textContent = t('This will permanently delete “{title}”.', {
    title: pendingDeleteThread.title,
  });
  const dialog = $('#threadDeleteDialog');
  if (!dialog.open) dialog.showModal();
  $('#confirmThreadDelete').focus();
}
function removeThreadFromState(threadId) {
  void displayStorage.removeThread(threadId);
  if (renamingThreadId === threadId) {
    renamingThreadId = null;
    renamingThreadDraft = '';
    renamingThreadSaving = false;
  }
  state.threads = state.threads.filter((thread) => thread.id !== threadId);
  threadActivities.remove(threadId);
  modelSettings.remove(threadId);
  state.tokenUsage.delete(threadId);
  contextUsageMetadata.delete(threadId);
  if (profileStorage.getItem(ACTIVE_THREAD_STORAGE_KEY) === threadId) rememberActiveThread(null);
  if (state.active?.id === threadId) startNewTask();
  else renderThreads();
}
async function confirmThreadDelete() {
  const target = pendingDeleteThread;
  if (!target) return;
  const button = $('#confirmThreadDelete');
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  try {
    await rpc('thread/delete', { threadId: target.id });
    removeThreadFromState(target.id);
    if ($('#threadDeleteDialog').open) $('#threadDeleteDialog').close();
    pendingDeleteThread = null;
    toast(t('Chat deleted'));
  } catch (error) {
    if (!error?.silentTransportSwitch)
      toast(error?.message || t('Could not delete this chat'), 4200);
  } finally {
    button.disabled = false;
    button.removeAttribute('aria-busy');
  }
}
function threadListParams(cursor = undefined) {
  const params = { limit: THREAD_PAGE_SIZE, sortKey: 'recency_at', sortDirection: 'desc' };
  if (cursor) params.cursor = cursor;
  if (threadListQuery) params.searchTerm = threadListQuery;
  return params;
}
async function loadThreadFirstPage(generation, resetScroll) {
  const activityVersion = threadActivities.beginRead();
  try {
    const result = await rpc('thread/list', threadListParams());
    if (generation !== threadListGeneration) return false;
    threadListCursor = result.nextCursor || null;
    threadListPages = 1;
    threadListError = '';
    threadActivities.apply(result.data || [], activityVersion);
    applyThreadSummaries(result.data || [], 'replace');
    if (resetScroll) document.querySelector('.sidebar-scroll').scrollTop = 0;
    return true;
  } catch {
    if (generation === threadListGeneration) threadListError = t('Could not load chats');
    return false;
  } finally {
    if (generation === threadListGeneration) {
      threadListLoading = false;
      renderThreads();
    }
  }
}
function reloadThreadList(query = '', { resetScroll = false } = {}) {
  clearTimeout(threadSearchTimer);
  threadListQuery = String(query || '').trim();
  threadListCursor = null;
  threadListPages = 0;
  threadListError = '';
  threadListLoading = true;
  const generation = ++threadListGeneration;
  renderThreads();
  return loadThreadFirstPage(generation, resetScroll);
}
function handleThreadSearchInput() {
  clearTimeout(threadSearchTimer);
  threadListQuery = $('#threadSearch').value.trim();
  threadListCursor = null;
  threadListPages = 0;
  threadListError = '';
  threadListLoading = true;
  const generation = ++threadListGeneration;
  renderThreads();
  threadSearchTimer = setTimeout(() => {
    void loadThreadFirstPage(generation, true);
  }, THREAD_SEARCH_DEBOUNCE_MS);
}
async function loadMoreThreads() {
  if (threadListLoading || !threadListCursor) return;
  const generation = threadListGeneration,
    cursor = threadListCursor;
  threadListLoading = true;
  threadListError = '';
  renderThreads();
  const activityVersion = threadActivities.beginRead();
  try {
    const result = await rpc('thread/list', threadListParams(cursor));
    if (generation !== threadListGeneration || cursor !== threadListCursor) return;
    threadListCursor = result.nextCursor || null;
    threadListPages += 1;
    threadActivities.apply(result.data || [], activityVersion);
    applyThreadSummaries(result.data || [], 'append');
  } catch {
    if (generation === threadListGeneration) threadListError = t('Could not load more chats');
  } finally {
    if (generation === threadListGeneration) {
      threadListLoading = false;
      renderThreads();
    }
  }
}
function handleThreadListScroll() {
  closeThreadActionMenu();
  const scroll = $('.sidebar-scroll');
  if (
    !threadListLoading &&
    !threadListError &&
    threadListCursor &&
    scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 120
  )
    void loadMoreThreads();
}
const threadActivityLabels = {
  running: 'Chat is running',
  waitingOnApproval: 'Waiting for approval',
  waitingOnUserInput: 'Waiting for your response',
  unknown: 'Status unavailable',
};
function sidebarThreadActivity(threadId) {
  if (!state.connected) return 'unknown';
  const requests = [...state.pendingServerRequests.values()].filter(
    (request) => request.params?.threadId === threadId,
  );
  if (requests.some((request) => request.method.includes('requestApproval')))
    return 'waitingOnApproval';
  if (requests.length) return 'waitingOnUserInput';
  return threadActivities.get(threadId);
}
function canCopyThreadToProfile(threadId) {
  return (
    sidebarThreadActivity(threadId) === 'idle' &&
    !(
      state.active?.id === threadId &&
      (conversationStore.state.activeTurnId || conversationStore.pending().length)
    )
  );
}
function renderThreadActivities() {
  if (threadActionTarget)
    $('#copyProfileAction').disabled = !canCopyThreadToProfile(threadActionTarget.id);
  profileTransfer.refresh();
  refreshSideTaskStatuses();
  const counts = new Map();
  for (const thread of state.threads) {
    const activity = sidebarThreadActivity(thread.id);
    if (['running', 'waitingOnApproval', 'waitingOnUserInput'].includes(activity)) {
      const key = sidebarProjectKey(thread),
        count = counts.get(key) || { active: 0, waiting: 0 };
      count.active++;
      if (activity !== 'running') count.waiting++;
      counts.set(key, count);
    }
  }
  for (const row of document.querySelectorAll('#threadList .thread-item')) {
    const link = row.querySelector('.thread-open');
    if (!link) continue;
    let marker = link.querySelector('.thread-activity');
    if (!marker) {
      marker = document.createElement('span');
      marker.className = 'thread-activity';
      marker.setAttribute('role', 'img');
      link.prepend(marker);
    }
    const activity = sidebarThreadActivity(row.dataset.id),
      label = t(
        !state.connected
          ? 'Status unavailable while disconnected'
          : threadActivityLabels[activity] || 'Status unavailable',
      );
    marker.hidden = activity === 'idle';
    marker.title = label;
    marker.setAttribute('aria-label', label);
    if (marker.dataset.activity !== activity) {
      marker.dataset.activity = activity;
      marker.innerHTML =
        activity === 'idle'
          ? ''
          : codexIcon(
              activity === 'running'
                ? 'loaderCircle'
                : activity === 'waitingOnApproval'
                  ? 'shield'
                  : 'circleHelp',
            );
    }
  }
  for (const group of document.querySelectorAll('#threadList .sidebar-project-group')) {
    const heading = group.querySelector('.sidebar-project-row');
    let badge = heading.querySelector('.sidebar-project-count');
    if (!badge) {
      badge = document.createElement('span');
      badge.className = 'sidebar-project-count';
      heading.insertBefore(badge, heading.querySelector('.sidebar-project-chevron'));
    }
    const count = counts.get(group.dataset.project) || { active: 0, waiting: 0 };
    badge.hidden = !count.active;
    badge.textContent = String(count.active);
    badge.classList.toggle('waiting', count.waiting > 0);
    badge.title = t('{count} active chats', { count: count.active });
    badge.setAttribute('aria-label', badge.title);
  }
}
function renderThreads() {
  const list = $('#threadList'),
    editor = list.querySelector('.thread-rename-form');
  // Keep the live editor attached: rebuilding or moving it loses focus, caret
  // and IME composition. Apply structural list changes after editing finishes.
  if (renamingThreadId && editor?.dataset.threadRename === renamingThreadId) {
    syncThreadRenameForm(editor);
    renderThreadActivities();
    return;
  }
  closeThreadActionMenu();
  const q = $('#threadSearch').value.trim().toLowerCase(),
    groups = new Map();
  list.innerHTML = '';
  if (renamingThreadId && !state.threads.some((thread) => thread.id === renamingThreadId)) {
    renamingThreadId = null;
    renamingThreadDraft = '';
    renamingThreadSaving = false;
  }
  for (const thread of state.threads) {
    if (q && !titleOf(thread).toLowerCase().includes(q) && !thread.cwd?.toLowerCase().includes(q))
      continue;
    const key = sidebarProjectKey(thread),
      group = groups.get(key) || { key, threads: [], recency: 0 };
    group.threads.push(thread);
    group.recency = Math.max(group.recency, Number(thread.recencyAt || thread.updatedAt) || 0);
    groups.set(key, group);
  }
  const currentKey = currentSidebarProjectKey(),
    ordered = [...groups.values()].sort((a, b) =>
      a.key === currentKey ? -1 : b.key === currentKey ? 1 : b.recency - a.recency,
    );
  for (const group of ordered) {
    const containsActive = group.threads.some((thread) => thread.id === state.active?.id),
      expanded =
        Boolean(q) ||
        (Object.hasOwn(sidebarProjectExpansion, group.key)
          ? sidebarProjectExpansion[group.key]
          : containsActive || group.key === currentKey),
      section = document.createElement('section');
    section.className = 'sidebar-project-group';
    section.dataset.project = group.key;
    const heading = document.createElement('button');
    heading.type = 'button';
    heading.className = 'sidebar-project-row';
    heading.setAttribute('aria-expanded', String(expanded));
    heading.title = group.key === '__tasks__' ? 'Tasks' : shortPath(group.key);
    heading.innerHTML = `${codexIcon(group.key === '__tasks__' ? 'messageSquare' : 'folderOpen')}<span>${escapeHtml(sidebarProjectName(group.key))}</span>${codexIcon('chevronRight', 'sidebar-project-chevron')}`;
    section.append(heading);
    const threads = document.createElement('div');
    threads.className = 'sidebar-project-threads' + (expanded ? ' expanded' : '');
    threads.setAttribute('aria-hidden', String(!expanded));
    threads.style.setProperty('--sidebar-thread-count', String(group.threads.length));
    heading.onclick = () => {
      const next = heading.getAttribute('aria-expanded') !== 'true';
      sidebarProjectExpansion[group.key] = next;
      saveSidebarProjectExpansion();
      heading.setAttribute('aria-expanded', String(next));
      threads.setAttribute('aria-hidden', String(!next));
      threads.classList.toggle('expanded', next);
    };
    for (const thread of group.threads) {
      const row = document.createElement('div');
      row.className = 'thread-item' + (state.active?.id === thread.id ? ' active' : '');
      row.dataset.id = thread.id;
      if (thread.id === renamingThreadId) row.append(threadRenameForm(thread));
      else {
        const open = document.createElement('a');
        open.href = threadPath(thread.id);
        open.className = 'thread-open';
        if (state.active?.id === thread.id) open.setAttribute('aria-current', 'page');
        open.title = [titleOf(thread), shortPath(thread.cwd)].filter(Boolean).join(' — ');
        open.innerHTML = `<span class="thread-name">${escapeHtml(titleOf(thread))}</span><span class="thread-meta"><time>${formatAge(thread.recencyAt || thread.updatedAt)}</time></span>`;
        open.onclick = (event) => {
          if (
            event.defaultPrevented ||
            event.button !== 0 ||
            event.ctrlKey ||
            event.metaKey ||
            event.shiftKey ||
            event.altKey
          )
            return;
          event.preventDefault();
          if (mobileSidebarEnabled()) setSidebarOpen(false);
          void openThread(thread.id);
        };
        const more = document.createElement('button');
        more.type = 'button';
        more.className = 'thread-more';
        more.title = t('Chat options');
        more.setAttribute('aria-label', t('Chat options'));
        more.setAttribute('aria-haspopup', 'menu');
        more.setAttribute('aria-controls', 'threadActionMenu');
        more.setAttribute('aria-expanded', 'false');
        more.innerHTML = codexIcon('ellipsis');
        more.onclick = (event) => {
          event.stopPropagation();
          toggleThreadActionMenu(thread, more);
        };
        row.append(open, more);
      }
      threads.append(row);
    }
    section.append(threads);
    list.append(section);
  }
  if (!ordered.length) {
    const empty = document.createElement('div');
    empty.className = 'list-state';
    empty.textContent = !state.connected
      ? t(state.recovering ? 'Reconnecting to Codex…' : 'Connecting to Codex…')
      : threadListLoading
        ? t(q ? 'Searching chats…' : 'Loading chats…')
        : threadListError || t('No matching tasks');
    list.append(empty);
  } else if (threadListLoading) {
    const loading = document.createElement('div');
    loading.className = 'thread-list-progress';
    loading.textContent = t('Loading more chats…');
    list.append(loading);
  }
  if (ordered.length && !threadListLoading && threadListError) {
    const error = document.createElement('div');
    error.className = 'thread-list-progress error';
    error.textContent = threadListError;
    list.append(error);
  }
  if (state.connected && !threadListLoading && (threadListCursor || threadListError)) {
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'thread-load-more';
    more.textContent = t(threadListError ? 'Try again' : 'Load more');
    more.onclick = () =>
      void (threadListError && threadListPages === 0
        ? reloadThreadList(threadListQuery)
        : loadMoreThreads());
    list.append(more);
  }
  renderThreadActivities();
}
function createConversationHistory(threadId, initialCursor = null) {
  return {
    threadId,
    initialCursor,
    cursor: null,
    initialized: false,
    metadataLoaded: false,
    loading: false,
    loadingAll: false,
    error: '',
  };
}
function activateConversation(thread, history, retiredTurnIds = []) {
  resetActiveThreadSync();
  conversationStore.reset({ threadId: thread.id, profile: codexProfile, retiredTurnIds });
  state.active = { ...thread, turns: [] };
  state.history = history;
  threadInputStatus = { threadId: thread.id, locked: true, checking: true };
  modelSettings.remember(thread);
  renderModels();
  if (retiredTurnIds.length) {
    state.tokenUsage.delete(thread.id);
    contextUsageMetadata.set(thread.id, { invalidBefore: Date.now() });
  }
  rememberActiveThread(thread.id);
  syncActiveThreadRoute(thread.id);
  state.composerMentions = [];
  state.followConversationOutput = true;
  conversationLastScrollTop = 0;
  clearConversationRuntime();
  state.changes.clear();
  resetReviewState();
  closeComposerAutocomplete();
  renderContextTray();
  renderContextUsage();
  renderHeader();
  renderThreads();
  $('#conversation').innerHTML = '';
  renderPendingServerRequests();
  state.active.turns = conversationStore.turns();
  conversationView.render(conversationStore);
  syncComposerSubmitState();
}
function conversationPageParams(threadId, cursor = null) {
  return {
    threadId,
    limit: DEFAULT_TURN_PAGE_SIZE,
    sortDirection: 'desc',
    itemsView: 'full',
    ...(cursor ? { cursor } : {}),
  };
}
function renderConversationHistoryControl() {
  const root = $('#conversation'),
    history = state.history;
  root.querySelector(':scope > .conversation-history-control')?.remove();
  if (!history || (!history.loading && !history.error && history.initialized && !history.cursor))
    return;
  const control = document.createElement('div');
  control.className = 'conversation-history-control';
  control.setAttribute('role', 'status');
  if (!history.initialized && !root.querySelector('.turn')) control.classList.add('initial');
  if (history.error) {
    const message = document.createElement('span');
    message.textContent = t(
      history.initialized
        ? 'Could not load earlier messages'
        : 'Could not load conversation history',
    );
    control.append(message);
  }
  if (history.loadingAll) {
    const progress = document.createElement('span');
    progress.textContent = t('Loading all messages… ({count} turns loaded)', {
      count: state.active.turns.length,
    });
    const stop = document.createElement('button');
    stop.type = 'button';
    stop.className = 'history-action stop-loading-history';
    stop.textContent = t('Stop loading');
    stop.onclick = () => {
      if (state.history !== history) return;
      history.loadingAll = false;
      renderConversationHistoryControl();
    };
    control.append(progress, stop);
  } else if (history.loading && !history.initialized) {
    control.textContent = t('Loading conversation…');
  } else {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'history-action load-older';
    button.disabled = history.loading;
    button.textContent = t(
      history.loading
        ? 'Loading earlier messages…'
        : history.error
          ? 'Try again'
          : 'Load earlier messages ({count} turns)',
      { count: DEFAULT_TURN_PAGE_SIZE },
    );
    button.onclick = () => {
      if (state.history !== history) return;
      if (!history.metadataLoaded) void openThread(history.threadId);
      else void loadConversationPage(history, !history.initialized);
    };
    control.append(button);
    if (history.initialized && history.cursor) {
      const all = document.createElement('button');
      all.type = 'button';
      all.className = 'history-action load-all';
      all.textContent = t('Load all');
      all.disabled = history.loading;
      all.onclick = () => void loadAllConversationHistory(history);
      control.append(all);
    }
  }
  root.prepend(control);
}
function insertConversationHistory(result, fence) {
  const previousChanges = new Map(state.changes),
    previousReview = state.activeReview,
    previousTasks = new Map(state.sideTasks);
  ingestConversation(historyEvent(result, { ...fence, page: true }));
  for (const [path, change] of previousChanges) state.changes.set(path, change);
  if (previousReview) state.activeReview = previousReview;
  for (const [id, task] of previousTasks) state.sideTasks.set(id, task);
  renderChanges();
  renderSideTasks();
}

function applyConversationPage(history, result, initial) {
  const root = $('#conversation'),
    top = root.getBoundingClientRect().top;
  const anchor = initial
    ? null
    : [...root.children].find(
        (node) => node.matches('.conversation-turn') && node.getBoundingClientRect().bottom > top,
      );
  const anchorTop = anchor?.getBoundingClientRect().top;
  insertConversationHistory(result, history.fence);
  history.cursor = conversationStore.state.history.cursor;
  history.initialized = conversationStore.state.history.initialized;
  history.error = '';
  renderConversationHistoryControl();
  if (anchor?.isConnected) {
    root.scrollTop += anchor.getBoundingClientRect().top - anchorTop;
    conversationLastScrollTop = root.scrollTop;
  }
  syncTurnRuntime(
    state.active.turns.findLast((turn) => turn.status === 'inProgress') ||
      state.active.turns.at(-1),
  );
}
async function loadConversationPage(history, initial = false) {
  if (state.history !== history || history.loading) return false;
  if (!initial && !history.cursor) return false;
  if (!initial) state.followConversationOutput = false;
  history.loading = true;
  history.error = '';
  renderConversationHistoryControl();
  try {
    ensureConversationContext();
    history.fence = conversationStore.readFence();
    const { result } = await conversationController.request(
      'thread/turns/list',
      conversationPageParams(history.threadId, initial ? history.initialCursor : history.cursor),
      history.fence,
    );
    if (state.history !== history || state.active?.id !== history.threadId) return false;
    history.loading = false;
    applyConversationPage(history, result, initial);
    if (initial) {
      if (state.followConversationOutput) scrollOpenedThreadToBottom();
      scheduleActiveThreadSync(0);
      void syncThreadQueue(history.threadId);
    }
    return true;
  } catch (error) {
    if (state.history === history)
      history.error = error?.message || t('Could not load conversation history');
    return false;
  } finally {
    if (state.history === history) {
      history.loading = false;
      renderConversationHistoryControl();
      if (history.initialized && !$('#conversation').children.length) showEmpty();
      renderPendingServerRequests();
    }
  }
}
async function loadAllConversationHistory(history) {
  if (
    state.history !== history ||
    history.loading ||
    history.loadingAll ||
    !history.initialized ||
    !history.cursor
  )
    return;
  history.loadingAll = true;
  renderConversationHistoryControl();
  const cursors = new Set();
  try {
    // Keep normal page sizes and viewport anchoring. Stopping or switching
    // conversations lets the current request finish without fetching more.
    while (state.history === history && history.loadingAll && history.cursor) {
      if (cursors.has(history.cursor)) {
        history.error = t('Could not load earlier messages');
        break;
      }
      cursors.add(history.cursor);
      if (!(await loadConversationPage(history))) break;
    }
    if (state.history === history && !history.cursor && !history.error)
      toast(t('All messages loaded ({count} turns)', { count: state.active.turns.length }));
  } finally {
    history.loadingAll = false;
    if (state.history === history) renderConversationHistoryControl();
  }
}
async function openThread(id, fallbackSummary = null) {
  const requestId = conversationRequestGate.next(),
    listedSummary = state.threads.find((thread) => thread.id === id),
    summary = listedSummary || fallbackSummary;
  const deferred = Boolean(fallbackSummary && !listedSummary),
    history = createConversationHistory(id);
  try {
    const preparing = [
      submissionJournal.prepare({ threadId: id }),
      displayStorage.prepare(id),
    ].filter(Boolean);
    if (preparing.length) {
      await Promise.all(preparing);
      if (!conversationRequestGate.isCurrent(requestId)) return false;
    }
    if (!deferred) {
      activateConversation({ ...summary, id }, history);
      history.loading = true;
      renderConversationHistoryControl();
    }
    const modelVersion = modelSettings.beginRead(),
      result = await rpc('thread/read', { threadId: id, includeTurns: false });
    if (!conversationRequestGate.isCurrent(requestId)) return false;
    modelSettings.observe(result.thread, modelVersion);
    history.metadataLoaded = true;
    if (deferred) {
      const page = await rpc('thread/turns/list', conversationPageParams(id));
      if (!conversationRequestGate.isCurrent(requestId)) return false;
      activateConversation({ ...summary, ...result.thread }, history);
      receiveThreadInputStatus(result.inputStatus || { threadId: id, locked: false });
      if (page.inputStatus) receiveThreadInputStatus(page.inputStatus);
      applyConversationPage(history, page, true);
      receiveContextUsage(page.contextUsage);
      renderConversationHistoryControl();
      renderPendingServerRequests();
      if (!$('#conversation').children.length) showEmpty();
      scrollOpenedThreadToBottom();
      scheduleActiveThreadSync(0);
      void syncThreadQueue(id);
      return true;
    }
    state.active = { ...state.active, ...result.thread, turns: state.active.turns };
    renderHeader();
    renderModels();
    receiveThreadInputStatus(result.inputStatus || { threadId: id, locked: false });
    history.loading = false;
    return await loadConversationPage(history, true);
  } catch (error) {
    if (!conversationRequestGate.isCurrent(requestId)) return false;
    if (deferred) {
      if (!error?.silentTransportSwitch)
        toast(error?.message || t('Could not load conversation history'));
      return false;
    }
    history.loading = false;
    history.error = error?.message || t('Could not load conversation history');
    renderConversationHistoryControl();
    renderPendingServerRequests();
    return false;
  }
}

function renderHeader() {
  syncDocumentTitle();
  const t = state.active;
  if (!t) return;
  $('#threadTitle').textContent = titleOf(t);
  if (t.projectless) {
    state.projectless = true;
    state.workspaceContext = null;
    $('#projectName').textContent = 'Tasks';
    $('#projectPath').textContent = '~';
    $('#threadPath').textContent = '';
  } else {
    $('#threadPath').textContent = shortPath(t.cwd);
    setWorkspace(t.cwd || state.config.home);
  }
  syncProjectControl();
  refreshComposerPlaceholder();
  $('#threadSource').textContent = t.source || 'local';
  syncFilesPanel();
}

function showEmpty() {
  const root = $('#conversation'),
    project = state.projectless
      ? null
      : state.workspaceContext?.project || $('#projectName').textContent?.trim();
  root.innerHTML = `<div class="empty-state" id="emptyState">${codexInterfaceMark('empty-codex-mark')}<h1>${project ? `What can I help with in ${escapeHtml(project)}?` : 'What can I help?'}</h1></div>`;
}
function reasoningTokenStorageKey(threadId, turnId) {
  return `codex-webui-reasoning-tokens:${threadId}:${turnId}`;
}
function storedReasoningGroups(threadId, turnId) {
  const raw =
    threadId && turnId ? displayStorage.getItem(reasoningTokenStorageKey(threadId, turnId)) : null;
  if (!raw) return { groups: [], legacyItems: [], legacy: 0 };
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed?.groups))
      return {
        groups: parsed.groups.filter((group) => group?.id && Number(group.tokens) >= 0),
        legacyItems: [],
        legacy: 0,
      };
    if (Array.isArray(parsed?.items))
      return {
        groups: [],
        legacyItems: parsed.items.filter(
          (entry) => Array.isArray(entry) && entry.length === 2 && Number(entry[1]) > 0,
        ),
        legacy: 0,
      };
  } catch {}
  const legacy = Number(raw);
  return {
    groups: [],
    legacyItems: [],
    legacy: Number.isFinite(legacy) && legacy > 0 ? legacy : 0,
  };
}
function persistReasoningGroups(threadId, turnId) {
  const groups = conversationStore.reasoningRecords(turnId);
  if (threadId && turnId && groups.length)
    displayStorage.setItem(
      reasoningTokenStorageKey(threadId, turnId),
      JSON.stringify({ version: 3, groups }),
    );
}
function createClientUserMessageId() {
  return (
    globalThis.crypto?.randomUUID?.() || `web-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
}
function imageCwd(item = {}) {
  return item.cwd || state.active?.cwd || state.config.defaultCwd || '.';
}
function sideTaskStatus(item, threadId) {
  return (
    item.agentsStates?.[threadId]?.status ||
    (item.type === 'subAgentActivity' && item.kind === 'interrupted' ? 'interrupted' : 'unknown')
  );
}
function currentSideTaskStatus(task) {
  return threadActivities.get(task.threadId);
}
function refreshSideTaskStatuses() {
  for (const card of $('#sideTaskList')?.querySelectorAll('.side-task-card') || []) {
    const task = state.sideTasks.get(card.dataset.threadId);
    if (!task) continue;
    const status = currentSideTaskStatus(task),
      label = card.querySelector('.side-task-status');
    if (label.textContent !== status) {
      label.textContent = status;
      label.className = `side-task-status ${status}`;
    }
  }
}
async function syncSideTaskActivities(force = false) {
  if (!state.active || !state.sideTasks.size || (!force && $('#sideTaskPanel').hidden)) return;
  const context = conversationStore.context();
  if (
    sideTaskRead?.context.generation === context.generation ||
    (!force && Date.now() - sideTaskReadAt < 2500)
  )
    return;
  const request = { context };
  sideTaskRead = request;
  sideTaskReadAt = Date.now();
  const ids = [...state.sideTasks.keys()].filter((id) => typeof id === 'string' && id);
  let pendingIds = [],
    version = 0;
  try {
    for (let offset = 0; offset < ids.length; offset += 200) {
      version = threadActivities.beginRead();
      pendingIds = ids.slice(offset, offset + 200);
      const result = await rpc('host/thread/activity', {
        threadIds: pendingIds,
        resolveUnlisted: true,
      });
      if (!conversationStore.isCurrent(context) || state.active?.id !== context.threadId) return;
      const observed = new Map((result.data || []).map((entry) => [entry.id, entry]));
      threadActivities.apply(
        pendingIds.map((id) => observed.get(id) || { id, activity: 'unknown' }),
        version,
      );
      refreshSideTaskStatuses();
    }
  } catch {
    if (conversationStore.isCurrent(context)) {
      // A transport failure must not leave an indefinitely green running label.
      // Apply through the tracker so newer notifications still win.
      threadActivities.apply(
        pendingIds.map((id) => ({ id, activity: 'unknown' })),
        version,
      );
      refreshSideTaskStatuses();
    }
  } finally {
    if (sideTaskRead === request) sideTaskRead = null;
  }
}
function updateSideTasks(item) {
  let changed = false;
  const save = (threadId, fields) => {
    if (typeof threadId !== 'string' || !threadId) return;
    const previous = state.sideTasks.get(threadId) || {},
      next = { ...previous, threadId, ...fields };
    if (Object.keys(next).every((key) => next[key] === previous[key])) return;
    state.sideTasks.set(threadId, next);
    changed = true;
  };
  if (item.type === 'collabAgentToolCall') {
    for (const threadId of item.receiverThreadIds || []) {
      const previous = state.sideTasks.get(threadId) || {};
      save(threadId, {
        prompt: item.prompt || previous.prompt || '',
        model: item.model || previous.model || '',
        reasoningEffort: item.reasoningEffort || previous.reasoningEffort || '',
        status: sideTaskStatus(item, threadId),
        message: item.agentsStates?.[threadId]?.message || previous.message || '',
      });
    }
  } else if (item.type === 'subAgentActivity') {
    const previous = state.sideTasks.get(item.agentThreadId) || {};
    save(item.agentThreadId, {
      agentPath: item.agentPath || previous.agentPath || '',
      status: sideTaskStatus(item, item.agentThreadId),
    });
  }
  if (changed) renderSideTasks();
}
function renderSideTasks() {
  const list = $('#sideTaskList');
  if (!list) return;
  list.innerHTML = '';
  for (const task of state.sideTasks.values()) {
    const button = document.createElement('a');
    button.href = threadPath(task.threadId);
    button.className = 'side-task-card';
    button.dataset.threadId = task.threadId;
    button.innerHTML = `${codexIcon('messageSquare')}<span class="side-task-copy"><strong>${escapeHtml(task.agentPath || task.model || 'Side task')}</strong><small>${escapeHtml(task.message || task.prompt || task.threadId)}</small></span><span class="side-task-status ${escapeHtml(currentSideTaskStatus(task))}">${escapeHtml(currentSideTaskStatus(task))}</span>`;
    button.onclick = async (event) => {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        event.altKey
      )
        return;
      event.preventDefault();
      if (button.getAttribute('aria-busy') === 'true') return;
      button.setAttribute('aria-busy', 'true');
      await openThread(task.threadId, {
        id: task.threadId,
        name: task.agentPath || task.model || 'Side task',
        preview: task.prompt || task.message || '',
        cwd: state.active?.cwd || state.config.defaultCwd,
        source: 'local',
        sideTask: true,
      });
      if (button.isConnected) {
        button.removeAttribute('aria-busy');
      }
    };
    list.append(button);
  }
  if (!state.sideTasks.size)
    list.innerHTML =
      '<div class="side-task-empty">Side tasks started by this chat will appear here.</div>';
  const summary = $('#summarySideTasks');
  if (summary)
    summary.textContent = state.sideTasks.size
      ? `${state.sideTasks.size} side task${state.sideTasks.size === 1 ? '' : 's'}`
      : 'No side tasks';
}
function diffForTurn(turnId) {
  return state.turnDiffs.get(turnId) || null;
}
function recordTurnReview(turnId, raw, source = 'fileChange') {
  if (!turnId || !raw) return null;
  const existing = state.turnDiffs.get(turnId);
  if (source !== 'native' && existing?.source === 'native') return existing;
  const review = parseUnifiedDiff(raw);
  if (!review.hasChanges) return null;
  review.turnId = turnId;
  review.raw = raw;
  review.source = source;
  state.turnDiffs.set(turnId, review);
  state.activeReview = review;
  $('#reviewTab').hidden = false;
  renderChanges();
  return review;
}
function syncTurnReviewFromItems(turnId) {
  const items = state.activityItems.get(turnId),
    changes = items
      ? [...items.values()].flatMap((item) =>
          item?.type === 'fileChange' && Array.isArray(item.changes) ? item.changes : [],
        )
      : [],
    raw = unifiedDiffFromFileChanges(changes);
  if (raw) recordTurnReview(turnId, raw);
}
function saveReviewPreferences() {
  profileStorage.setItem('codex-webui-review-preferences', JSON.stringify(reviewPreferences));
}
function reviewLineHtml(line) {
  if (!line)
    return '<div class="review-line empty"><span class="review-sign"></span><code></code></div>';
  return `<div class="review-line ${line.type}"><span class="review-sign">${line.type === 'add' ? '+' : line.type === 'delete' ? '−' : ' '}</span><code>${escapeHtml(line.text)}</code></div>`;
}
function reviewHunkHtml(hunk) {
  if (reviewPreferences.mode === 'split') {
    return `<div class="review-split-lines">${splitDiffHunk(hunk)
      .map(
        (row) =>
          `<div class="review-split-row"><div class="review-side old">${reviewLineHtml(row.left)}</div><div class="review-side new">${reviewLineHtml(row.right)}</div></div>`,
      )
      .join('')}</div>`;
  }
  return `<div class="review-lines">${hunk.lines.map(reviewLineHtml).join('')}</div>`;
}
function syncReviewControls(review) {
  const has = !!review?.hasChanges;
  $('#reviewMode').disabled = !has;
  $('#reviewWrap').disabled = !has;
  $('#reviewExpand').disabled = !has;
  $('#reviewPatch').disabled = !has || !state.active?.id || !review?.turnId;
  $('#reviewMode').title =
    reviewPreferences.mode === 'unified' ? 'Switch to split diff' : 'Switch to unified diff';
  $('#reviewWrap').title = reviewPreferences.wrap ? 'Disable word wrap' : 'Enable word wrap';
  $('#reviewExpand').title = reviewPreferences.expanded ? 'Collapse all diffs' : 'Expand all diffs';
  $('#reviewPatch').title = reviewPatchState === 'undo' ? 'Undo changes' : 'Reapply changes';
  $('#reviewPatch').innerHTML = codexIcon(reviewPatchState === 'undo' ? 'undo' : 'redo');
}
function renderChanges() {
  const list = $('#changeList'),
    review = state.activeReview || [...state.turnDiffs.values()].at(-1) || null,
    reviewVisible =
      document.body.classList.contains('side-panel-open') && !$('#reviewPanelContent').hidden;
  document.body.classList.toggle(
    'review-split-open',
    reviewVisible &&
      reviewPreferences.mode === 'split' &&
      !!review?.hasChanges &&
      innerWidth > 1200,
  );
  list.dataset.mode = reviewPreferences.mode;
  list.classList.toggle('wrap', reviewPreferences.wrap);
  if (review?.hasChanges) {
    $('#changeCount').textContent = review.fileCount;
    $('#changeSummary').textContent =
      `${review.fileCount} changed file${review.fileCount === 1 ? '' : 's'}`;
    $('#reviewStats').innerHTML =
      `<span class="plus">+${review.linesAdded}</span><span class="minus">−${review.linesDeleted}</span>`;
    list.innerHTML = '';
    for (const file of review.files) {
      const section = document.createElement('section');
      section.className = 'review-file';
      section.dataset.path = file.path;
      section.innerHTML = `<button class="review-file-head" aria-expanded="${reviewPreferences.expanded}">${codexIcon('chevronDown', 'review-chevron')}<span class="review-file-name">${escapeHtml(shortPath(file.path))}</span><span class="review-file-stats"><span class="plus">+${file.linesAdded}</span><span class="minus">−${file.linesDeleted}</span></span></button><div class="review-hunks"${reviewPreferences.expanded ? '' : ' hidden'}></div>`;
      const body = section.querySelector('.review-hunks');
      for (const hunk of file.hunks) {
        const h = document.createElement('div');
        h.className = 'review-hunk';
        h.innerHTML = `<div class="review-hunk-head">${escapeHtml(hunk.header)}</div>${reviewHunkHtml(hunk)}`;
        body.append(h);
      }
      section.querySelector('.review-file-head').onclick = (e) => {
        const open = e.currentTarget.getAttribute('aria-expanded') === 'true';
        e.currentTarget.setAttribute('aria-expanded', String(!open));
        body.hidden = open;
      };
      list.append(section);
    }
    syncReviewControls(review);
    return;
  }
  $('#reviewStats').textContent = '';
  $('#changeCount').textContent = state.changes.size;
  $('#changeSummary').textContent = state.changes.size
    ? `${state.changes.size} changed file${state.changes.size === 1 ? '' : 's'}`
    : 'No changes yet';
  list.innerHTML = '';
  for (const [path, ch] of state.changes) {
    const el = document.createElement('div');
    el.className = 'change-item';
    el.innerHTML = `<div class="change-path">${icons.file}<span>${escapeHtml(shortPath(path))}</span></div><div class="change-stats"><span class="plus">+${ch.additions || 0}</span> <span class="minus">−${ch.deletions || 0}</span></div>`;
    list.append(el);
  }
  if (!state.changes.size)
    list.innerHTML = '<div class="panel-empty">Changes made by Codex will appear here.</div>';
  syncReviewControls(null);
}
async function applyActiveReviewPatch() {
  const review = state.activeReview;
  if (!review?.turnId || !state.active?.id) return;
  const action = reviewPatchState,
    button = $('#reviewPatch');
  button.disabled = true;
  button.innerHTML = codexIcon('loaderCircle', 'review-loading');
  try {
    const response = await fetch(profilePath('/api/review/patch'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ threadId: state.active.id, turnId: review.turnId, action }),
      }),
      result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Review patch failed');
    reviewPatchState = action === 'undo' ? 'reapply' : 'undo';
    toast(action === 'undo' ? 'Changes reverted' : 'Changes reapplied');
  } catch (error) {
    toast(error.message);
  } finally {
    syncReviewControls(review);
  }
}

function isActiveThreadEvent(p) {
  return Boolean(state.active?.id) && (!p.threadId || p.threadId === state.active.id);
}
function onNotification(method, p) {
  if (method === 'thread/settings/updated') {
    const settings = p.threadSettings || {},
      thread = {
        id: p.threadId,
        model: settings.model,
        ...(Object.hasOwn(settings, 'effort') ? { reasoningEffort: settings.effort } : {}),
      };
    modelSettings.observe(thread);
    if (state.active?.id === p.threadId) {
      state.active = { ...state.active, ...thread };
      renderModels();
    }
    return;
  }
  if (method === 'thread/status/changed') {
    threadActivities.update(p.threadId, nativeThreadActivity(p.status) || 'unknown');
    renderThreadActivities();
  }
  if (method === 'turn/started' || method === 'turn/completed') {
    if (method === 'turn/started') threadActivities.startTurn(p.threadId, p.turn?.id);
    else threadActivities.finishTurn(p.threadId, p.turn?.id);
    renderThreadActivities();
    refreshThreadsSoon();
  }
  if (
    (method.startsWith('item/') ||
      method.startsWith('turn/') ||
      (method === 'error' && (p.threadId || p.turnId))) &&
    !isActiveThreadEvent(p)
  )
    return;
  if (
    method === 'thread/tokenUsage/updated' &&
    p.threadId &&
    p.threadId !== state.active?.id &&
    p.tokenUsage
  )
    recordContextUsage(p.threadId, p.tokenUsage);
  ensureConversationContext();
  if (method === 'turn/started' && p.turn && !p.turn.model) {
    const model = modelSettings.current(state.active).model;
    if (model) p = { ...p, turn: { ...p.turn, model } };
  }
  if (state.active && conversationController.notify(method, p)) {
    renderPendingServerRequests();
    if (method === 'turn/started') scheduleActiveThreadSync(0);
    if (method === 'turn/completed') {
      persistReasoningGroups(state.active.id, p.turn?.id);
      void startNextQueuedSubmission();
      scheduleActiveThreadSync(0);
      refreshThreadsSoon();
    }
    if (method === 'item/completed' && p.item?.type === 'contextCompaction') {
      const metadata = contextUsageMetadata.get(state.active.id) || {};
      contextUsageMetadata.set(state.active.id, {
        ...metadata,
        awaitingUsageAfterCompaction: true,
        receivedGeneration: conversationStore.state.context?.generation,
        receivedRevision: conversationStore.state.revision,
      });
      renderContextUsage();
    }
    if (method === 'thread/tokenUsage/updated') {
      if (p.tokenUsage) recordContextUsage(state.active.id, p.tokenUsage);
      persistReasoningGroups(state.active.id, p.turnId);
    }
    if (method === 'error') {
      toast(p.error?.message || p.message || 'Codex error');
      scheduleActiveThreadSync(0);
    }
    return;
  }
  if (method === 'account/updated') loadAccount(true);
  else if (method === 'account/rateLimits/updated') {
    state.accountUsage = { rateLimits: p.rateLimits, rateLimitsByLimitId: null };
    if (settingsRoutePage() === 'usage') renderAccountUsage();
  } else if (method === 'thread/started') {
    threadActivities.update(p.thread.id, threadActivityValue(p.thread));
    prependThread(p.thread);
  } else if (method === 'thread/name/updated') {
    const name = p.threadName ?? p.name ?? null,
      thread = state.threads.find((item) => item.id === p.threadId);
    if (thread) thread.name = name;
    if (state.active?.id === p.threadId) state.active.name = name;
    renderThreads();
    renderHeader();
  } else if (method === 'thread/deleted') {
    removeThreadFromState(p.threadId);
    if (pendingDeleteThread?.id === p.threadId) {
      if ($('#threadDeleteDialog').open) $('#threadDeleteDialog').close();
      pendingDeleteThread = null;
    }
  } else if (method === 'serverRequest/resolved') forgetPendingServerRequest(p.requestId);
  else if (method === 'thread/queue/changed') {
    if (p.threadId === state.active?.id) void syncThreadQueue(p.threadId);
  } else if (method === 'turn/diff/updated') {
    if (isActiveThreadEvent(p)) recordTurnReview(p.turnId, p.diff || '', 'native');
  } else if (method === 'thread/status/changed') {
    if (p.threadId === state.active?.id) {
      state.active.status = p.status;
      scheduleActiveThreadSync(0);
    }
    refreshThreadsSoon();
  } else if (method === 'error') toast(p.error?.message || p.message || 'Codex error');
}

function forgetPendingServerRequest(id, expected = null) {
  const request = state.pendingServerRequests.get(id);
  if (expected && request !== expected) return;
  state.pendingServerRequests.delete(id);
  ingestConversation({ type: 'resolved', id });
  approvalView.forget(id, request);
  if (request?.params?.threadId) {
    const threadId = request.params.threadId;
    if (['waitingOnApproval', 'waitingOnUserInput'].includes(threadActivities.get(threadId)))
      threadActivities.update(threadId, 'running');
    renderThreadActivities();
    refreshThreadsSoon();
  }
}

function clearPendingServerRequests() {
  for (const id of [...state.pendingServerRequests.keys()]) forgetPendingServerRequest(id);
}
function renderPendingServerRequests() {
  for (const request of state.pendingServerRequests.values()) void onServerRequest(request);
}
async function onServerRequest(req) {
  const pending = state.pendingServerRequests.get(req.id);
  if (pending) req = pending;
  else state.pendingServerRequests.set(req.id, req);
  if (!pending) {
    threadActivities.update(
      req.params?.threadId,
      req.method.includes('requestApproval') ? 'waitingOnApproval' : 'waitingOnUserInput',
    );
    renderThreadActivities();
  }
  if (!isActiveThreadEvent(req.params || {})) return;
  if (!conversationStore.state.approvals.has(req.id))
    ingestConversation({ type: 'approval', id: req.id, request: req });
  return approvalView.render(req);
}

const slashCommandCatalog = [
  { id: 'model', title: 'Model', description: 'Choose model and reasoning effort', icon: 'wrench' },
  { id: 'plan', title: 'Plan mode', description: 'Turn plan mode on', icon: 'list' },
  {
    id: 'project',
    title: 'Project',
    description: 'Choose project for new tasks',
    icon: 'folderOpen',
  },
  { id: 'reasoning', title: 'Reasoning', description: 'Choose reasoning effort', icon: 'wrench' },
  {
    id: 'init',
    title: 'Init',
    description: 'Create an AGENTS.md file with instructions for Codex',
    icon: 'file',
  },
  { id: 'mcp', title: 'MCP', description: 'Show MCP server status', icon: 'wrench' },
  {
    id: 'compact',
    title: 'Compact',
    description: "Compact this task's context",
    icon: 'list',
    requiresThread: true,
  },
  {
    id: 'status',
    title: 'Status',
    description: 'Show task id, context usage, and rate limits',
    icon: 'info',
    requiresThread: true,
  },
];
function closeComposerAutocomplete() {
  const menu = $('#composerAutocomplete');
  autocompleteState.requestId++;
  menu.hidden = true;
  menu.replaceChildren();
  delete menu.dataset.type;
  autocompleteState.match = null;
  autocompleteState.items = [];
  autocompleteState.selected = 0;
  autocompleteState.message = '';
}
function renderComposerAutocomplete() {
  const menu = $('#composerAutocomplete'),
    items = autocompleteState.items;
  menu.innerHTML = '';
  menu.dataset.type = autocompleteState.match?.type || '';
  menu.setAttribute(
    'aria-label',
    autocompleteState.match?.type === 'slash' ? 'Slash command menu' : 'Mention menu',
  );
  if (!items.length) {
    const empty = document.createElement('div');
    empty.className = 'autocomplete-empty';
    empty.textContent =
      autocompleteState.message ||
      (autocompleteState.match?.type === 'mention' ? 'Type to search for files' : 'No commands');
    menu.append(empty);
  } else
    for (const [index, item] of items.entries()) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className =
        'autocomplete-item' + (index === autocompleteState.selected ? ' selected' : '');
      button.dataset.autocompleteId = item.id;
      button.role = 'option';
      button.setAttribute('aria-selected', String(index === autocompleteState.selected));
      button.innerHTML = `${codexIcon(item.icon || 'file')}<span class="autocomplete-copy"><strong class="autocomplete-title">${escapeHtml(item.title)}</strong><small class="autocomplete-description">${escapeHtml(item.description)}</small></span>`;
      button.onpointerdown = (event) => event.preventDefault();
      button.onclick = () => selectComposerAutocomplete(index);
      menu.append(button);
    }
  menu.hidden = false;
}
function currentComposerCwd() {
  if (state.projectless && !state.active) return '';
  const path = state.active?.cwd || $('#projectPath').textContent || state.config.defaultCwd;
  return path.startsWith('~') ? state.config.home + path.slice(1) : path;
}
async function searchMentionSuggestions(match) {
  const query = match.query.trim(),
    requestId = ++autocompleteState.requestId;
  if (!query) {
    autocompleteState.items = [];
    autocompleteState.message =
      state.projectless && !state.active
        ? 'Choose a project to mention files'
        : 'Type to search for files';
    renderComposerAutocomplete();
    return;
  }
  const tasks = state.threads
      .filter((thread) => titleOf(thread).toLowerCase().includes(query.toLowerCase()))
      .slice(0, 5)
      .map((thread) => ({
        id: `task:${thread.id}`,
        source: 'task',
        threadId: thread.id,
        title: titleOf(thread),
        description: `Task · ${shortPath(thread.cwd)}`,
        icon: 'messageSquare',
      })),
    cwd = currentComposerCwd();
  if (!cwd) {
    autocompleteState.items = [
      {
        id: 'choose-project',
        source: 'action',
        title: 'Choose project',
        description: 'Select a project to mention files',
        icon: 'folderOpen',
      },
      ...tasks,
    ];
    autocompleteState.selected = 0;
    autocompleteState.message = '';
    renderComposerAutocomplete();
    return;
  }
  autocompleteState.items = [];
  autocompleteState.message = 'Searching files…';
  renderComposerAutocomplete();
  try {
    const response = await fetch(
        `/api/files/search?cwd=${encodeURIComponent(cwd)}&query=${encodeURIComponent(query)}`,
        { cache: 'no-store' },
      ),
      data = await response.json();
    if (!response.ok) throw new Error(data.error || 'File search unavailable');
    if (
      requestId !== autocompleteState.requestId ||
      autocompleteState.match?.type !== 'mention' ||
      autocompleteState.match.query !== match.query
    )
      return;
    const files = (data.items || []).map((item) => {
      const parts = item.path.split('/');
      return {
        id: `${item.kind}:${item.path}`,
        source: item.kind,
        path: item.path,
        title: parts.at(-1),
        description:
          parts.length > 1
            ? parts.slice(0, -1).join('/')
            : item.kind === 'folder'
              ? 'Folder'
              : 'File',
        icon: item.kind === 'folder' ? 'folderOpen' : 'file',
      };
    });
    autocompleteState.items = [...files, ...tasks];
    autocompleteState.selected = 0;
    autocompleteState.message = autocompleteState.items.length ? '' : 'No files or tasks found';
    renderComposerAutocomplete();
  } catch (error) {
    if (requestId !== autocompleteState.requestId) return;
    autocompleteState.items = tasks;
    autocompleteState.message = tasks.length ? '' : error.message;
    renderComposerAutocomplete();
  }
}
function updateComposerAutocomplete() {
  const input = $('#prompt'),
    match = getComposerAutocomplete(input.value, input.selectionStart ?? input.value.length);
  if (!match) {
    closeComposerAutocomplete();
    return;
  }
  autocompleteState.match = match;
  autocompleteState.selected = 0;
  if (match.type === 'slash') {
    autocompleteState.requestId++;
    const query = match.query.trim().toLowerCase();
    autocompleteState.items = slashCommandCatalog.filter(
      (item) =>
        (!item.requiresThread || state.active) &&
        (item.id.includes(query) || item.title.toLowerCase().includes(query)),
    );
    autocompleteState.message = '';
    renderComposerAutocomplete();
    return;
  }
  searchMentionSuggestions(match);
}
function moveComposerAutocomplete(delta) {
  if (!autocompleteState.items.length) return;
  autocompleteState.selected =
    (autocompleteState.selected + delta + autocompleteState.items.length) %
    autocompleteState.items.length;
  renderComposerAutocomplete();
}
function setPlanMode(active) {
  state.planMode = Boolean(active);
  refreshComposerPlaceholder();
  syncPermissionControl();
}
function applyAutocompleteToken(match, replacement) {
  const input = $('#prompt'),
    result = applyComposerSuggestion(input.value, match, replacement);
  input.value = result.text;
  input.setSelectionRange(result.cursor, result.cursor);
  resizePrompt();
}
function renderContextTray() {
  const tray = $('#composerContextTray');
  tray.innerHTML = '';
  for (const mention of state.composerMentions) {
    const chip = document.createElement('div');
    chip.className = 'composer-context-chip';
    chip.dataset.contextId = mention.id;
    chip.innerHTML = `${codexIcon(mention.icon || 'file')}<span>${escapeHtml(mention.title)}</span><button type="button" aria-label="Remove ${escapeHtml(mention.title)}">${codexIcon('x')}</button>`;
    chip.querySelector('button').onclick = () => {
      state.composerMentions = state.composerMentions.filter((item) => item.id !== mention.id);
      renderContextTray();
    };
    tray.append(chip);
  }
  tray.hidden = !state.composerMentions.length;
}
function selectComposerAutocomplete(index = autocompleteState.selected) {
  const item = autocompleteState.items[index],
    match = autocompleteState.match;
  if (!item || !match) return;
  const id = item.id;
  if (item.source === 'action' && id === 'choose-project') {
    closeComposerAutocomplete();
    openFolderPicker();
  } else if (item.source === 'file' || item.source === 'folder') {
    applyAutocompleteToken(match, `@${item.path}`);
    if (!state.composerMentions.some((mention) => mention.id === item.id))
      state.composerMentions.push({ ...item });
    renderContextTray();
    closeComposerAutocomplete();
  } else if (item.source === 'task') {
    applyAutocompleteToken(match, `@${item.title}`);
    if (!state.composerMentions.some((mention) => mention.id === item.id))
      state.composerMentions.push({ ...item });
    renderContextTray();
    closeComposerAutocomplete();
  } else {
    if (id === 'init') applyAutocompleteToken(match, '/init');
    closeComposerAutocomplete();
    if (id === 'plan') {
      setPlanMode(!state.planMode);
      $('#prompt').value = '';
      resizePrompt();
    } else if (id === 'model') {
      $('#prompt').value = '';
      resizePrompt();
      openModelMenu();
    } else if (id === 'reasoning') {
      $('#prompt').value = '';
      resizePrompt();
      openModelMenu();
    } else if (id === 'project') {
      $('#prompt').value = '';
      resizePrompt();
      openFolderPicker();
    } else if (id === 'mcp') {
      $('#prompt').value = '';
      resizePrompt();
      toast('MCP status requires the native desktop status surface.');
    } else if (id === 'compact') {
      $('#prompt').value = '';
      resizePrompt();
      toast('Compact requires the native desktop command bridge.');
    } else if (id === 'status') {
      $('#prompt').value = '';
      resizePrompt();
      toast(state.active?.id ? `Task ${state.active.id}` : 'No active task');
    }
  }
  requestAnimationFrame(() => $('#prompt').focus());
}
function handlePromptInput() {
  resizePrompt();
  updateComposerAutocomplete();
}
function handlePromptKeydown(event) {
  if (event.key === 'Enter' && !event.shiftKey && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    closeComposerAutocomplete();
    void submitPrompt({ preventDefault() {}, immediate: true });
    return;
  }
  const open = !$('#composerAutocomplete').hidden;
  if (open) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      moveComposerAutocomplete(event.key === 'ArrowDown' ? 1 : -1);
      return;
    }
    if ((event.key === 'Enter' && !event.shiftKey) || event.key === 'Tab') {
      event.preventDefault();
      selectComposerAutocomplete();
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      closeComposerAutocomplete();
      return;
    }
  }
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    $('#composer').requestSubmit();
  }
}
function resumeActiveThread() {
  return conversationActions.resume();
}
function prependThread(thread) {
  state.threads = [thread, ...state.threads.filter((existing) => existing.id !== thread.id)];
  renderThreads();
}
async function forkConversationAt(turnId, button) {
  const threadId = state.active?.id;
  if (!threadId || !turnId || activeTurnId()) return;
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  try {
    const result = await conversationActions.fork(threadId, turnId),
      thread = result.thread;
    if (!(await openThread(thread.id, thread)))
      throw new Error(t('Could not fork this conversation'));
    prependThread({ ...thread, ...state.active });
    toast(t('Fork created'));
  } catch (error) {
    if (!error?.silentTransportSwitch)
      toast(error?.message || t('Could not fork this conversation'), 4200);
    if (button.isConnected) {
      button.disabled = false;
      button.removeAttribute('aria-busy');
    }
  }
}
function canEditUserMessage(node) {
  if (composerInputLocked()) return false;
  const { turnId, itemId } = node.dataset;
  const model = conversationStore.state.turns.get(turnId),
    entities = conversationStore.state.entities;
  // Avoid projecting a potentially huge turn for every action button on each
  // streamed update. Synthetic progress is not a persisted history boundary.
  const firstKey = model?.order.find((key) => !entities.get(key)?.data.synthetic),
    first = entities.get(firstKey)?.data;
  if (!node.isConnected || !isTurnOpeningMessage({ items: first ? [first] : [] }, itemId))
    return false;
  const entity = conversationStore.lookup(turnId, itemId);
  return ![...conversationStore.state.submissions.values()].some(
    (record) => record.key === entity?.key && record.kind === 'steer',
  );
}
function userMessageEditBlockReason(turn) {
  if (composerInputLocked())
    return t(
      threadInputStatus.checking ? 'Checking conversation access…' : THREAD_INPUT_LOCKED_MESSAGE,
    );
  if (activeTurnId()) return t('Cannot edit messages while this conversation is running.');
  return canEditUserMessage(turn) ? '' : t(UNSAFE_MESSAGE_EDIT);
}
function restoreSubmittedInput(clientId) {
  const record = conversationStore.state.submissions.get(clientId),
    prompt = $('#prompt');
  if (!record || activeTurnId()) return;
  if (prompt.value.trim()) {
    toast(t('Clear the input before restoring this message'), 4200);
    return;
  }
  prompt.value = record.input
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('\n');
  state.composerMentions = [];
  renderContextTray();
  resizePrompt();
  prompt.focus();
  // Keep the recovery copy until confirmed by native history or explicitly
  // discarded; a second refresh before sending must not lose the text again.
}
function discardSubmittedInput(clientId) {
  if (!activeTurnId())
    ingestConversation({ type: 'discardSubmission', clientUserMessageId: clientId });
}
async function submitEditedUserMessage(turn, text) {
  const threadId = state.active?.id,
    turnId = turn.dataset.turnId,
    itemId = turn.dataset.itemId,
    form = turn.querySelector('.user-message-editor');
  if (!threadId || !turnId || !text || form?.getAttribute('aria-busy') === 'true') return;
  const blocked = userMessageEditBlockReason(turn);
  if (blocked) {
    setUserMessageEditState(turn);
    toast(blocked, 5200);
    return;
  }
  const requestId = conversationRequestGate.next();
  const clientUserMessageId = createClientUserMessageId();
  setUserMessageEditState(turn, { busy: true, error: '' });
  try {
    const isCurrent = () =>
      state.active?.id === threadId && conversationRequestGate.isCurrent(requestId);
    const assertEditable = () => {
      if (!isCurrent()) throw transportSwitchError();
      const reason = userMessageEditBlockReason(turn);
      if (reason || turn.dataset.itemId !== itemId)
        throw new Error(reason || t(UNSAFE_MESSAGE_EDIT));
    };
    await conversationActions.edit({
      threadId,
      turnId,
      itemId,
      text,
      clientUserMessageId,
      isCurrent,
      assertEditable,
      onReverted: (result) => {
        const history = createConversationHistory(threadId, result.turnsBackwardsCursor);
        history.metadataLoaded = true;
        const branch = conversationStore.state.order,
          index = branch.indexOf(turnId);
        activateConversation(
          { ...state.active, ...result.thread },
          history,
          index < 0 ? [turnId] : branch.slice(index),
        );
        // A successful revert is a write acknowledgement from this runtime. Its
        // input status must be applied before attempting the replacement, without
        // waiting for retained-history hydration to clear the generic opening lock.
        receiveThreadInputStatus(result.inputStatus || { threadId, locked: false });
        // Rehydrate retained history independently: a slow or failed page must not
        // prevent sending the replacement after the durable revert has succeeded.
        void loadConversationPage(history, true);
        const prompt = $('#prompt');
        prompt.value = text;
        resizePrompt();
        if (composerInputLocked())
          throw createBridgeError(THREAD_INPUT_LOCKED_MESSAGE, 'thread_active_writer');
      },
      startReplacement: (id) => submitPrompt({ preventDefault() {}, clientUserMessageId: id }),
    });
  } catch (error) {
    if (state.active?.id !== threadId || !conversationRequestGate.isCurrent(requestId)) return;
    const message = error?.silentTransportSwitch
      ? t('Connection changed. Check the conversation before retrying this edit.')
      : t(threadInputErrorMessage(error) || 'Could not edit this message');
    if (turn.isConnected) setUserMessageEditState(turn, { busy: false, error: message });
    else {
      const prompt = $('#prompt');
      prompt.value = text;
      resizePrompt();
    }
    toast(message, 5200);
  }
}

function syncThreadQueue(threadId = state.active?.id) {
  return conversationActions.syncQueue(threadId);
}
function startNextQueuedSubmission() {
  return conversationActions.startQueued();
}
function interruptActiveTurn() {
  return conversationActions.interrupt();
}

async function submitPrompt(event) {
  if (composerInputLocked()) {
    event.preventDefault();
    return { status: 'blocked' };
  }
  event.preventDefault();
  closeComposerAutocomplete();
  closePermissionMenu();
  const input = $('#prompt'),
    text = input.value.trim(),
    turnId = activeTurnId(),
    immediate = Boolean(event.immediate);
  if (turnId && !text) {
    await interruptActiveTurn();
    return { status: 'interrupted' };
  }
  if (!text) return { status: 'empty' };
  const mentions = state.composerMentions,
    inputItems = [{ type: 'text', text }],
    clientUserMessageId = event.clientUserMessageId || createClientUserMessageId();
  input.value = '';
  state.composerMentions = [];
  renderContextTray();
  resizePrompt();
  const restoreInput = () => {
    if (!input.value) {
      input.value = text;
      state.composerMentions = mentions;
      renderContextTray();
      resizePrompt();
    }
  };
  if (turnId) {
    const threadId = state.active?.id,
      kind = immediate ? 'steer' : 'queue';
    ingestConversation({ type: 'submit', clientUserMessageId, input: inputItems, kind });
    try {
      const result = await conversationActions.send({
        threadId,
        turnId,
        input: inputItems,
        clientUserMessageId,
        immediate,
      });
      return {
        status:
          conversationStore.state.submissions.get(clientUserMessageId)?.status ||
          'awaiting-confirmation',
        result,
      };
    } catch (error) {
      if (state.active?.id === threadId && isExplicitRejection(error)) restoreInput();
      if (!error?.silentTransportSwitch) toast(t(threadInputErrorMessage(error)), 5200);
      return { status: isExplicitRejection(error) ? 'failed' : 'awaiting-confirmation' };
    }
  }
  ensureConversationContext();
  const context = conversationStore.context();
  let started = false;
  if (state.active)
    ingestConversation({ type: 'submit', clientUserMessageId, input: inputItems, kind: 'start' });
  try {
    if (!state.active) {
      const startingProjectless = state.projectless,
        cwd = $('#projectPath').textContent.replace(/^~/, state.config.home);
      const { result: res } = await conversationController.request('thread/start', {
        cwd,
        ...modelRequestPolicy(),
        ...permissionThreadPolicy(),
        sessionStartSource: 'startup',
      });
      const thread = threadFromModelResult(res),
        draft = modelSettings.pending(null);
      modelSettings.observe(thread);
      if (Object.keys(draft).length) modelSettings.choose(thread.id, draft);
      state.active = { ...thread, turns: [], projectless: startingProjectless };
      ensureConversationContext();
      renderModels();
      rememberActiveThread(state.active.id);
      syncActiveThreadRoute(state.active.id);
      state.threads.unshift(state.active);
      renderContextUsage();
      renderHeader();
      renderThreads();
      $('#conversation').innerHTML = '';
    } else if (state.active.canAcceptDirectInput !== true) await resumeActiveThread();
    const threadId = state.active.id,
      policy = modelRequestPolicy(true),
      pendingModel = modelSettings.pending(threadId),
      modelVersion = modelSettings.beginRead();
    started = true;
    await conversationActions.send({
      threadId,
      input: inputItems,
      clientUserMessageId,
      params: { ...policy, cwd: state.active.cwd, ...permissionTurnPolicy(state.active.cwd) },
    });
    modelSettings.confirm(threadId, policy, pendingModel, modelVersion);
    if (state.active?.id === threadId) renderModels();
    return {
      status:
        conversationStore.state.submissions.get(clientUserMessageId)?.status ||
        'awaiting-confirmation',
    };
  } catch (error) {
    if (!error.staleConversation && (!started || isExplicitRejection(error))) restoreInput();
    if (!started)
      ingestConversation({ type: 'delivery', clientUserMessageId, status: 'failed', context });
    if (!error?.silentTransportSwitch) toast(t(threadInputErrorMessage(error)), 5200);
    return { status: isExplicitRejection(error) ? 'failed' : 'awaiting-confirmation' };
  }
}

function threadSummarySignature(threads) {
  return JSON.stringify(
    threads.map((thread) => [
      thread.id,
      thread.name,
      thread.preview,
      thread.cwd,
      thread.updatedAt,
      thread.recencyAt,
    ]),
  );
}
function applyThreadSummaries(threads, mode = 'replace') {
  const merged = mergeThreadSummaries(state.threads, threads, mode),
    nextSignature = threadSummarySignature(merged),
    changed = nextSignature !== threadListSignature;
  threadListSignature = nextSignature;
  state.threads = merged;
  const summary = state.active && merged.find((thread) => thread.id === state.active.id);
  if (summary) {
    const turns = state.active.turns;
    state.active = { ...state.active, ...summary, turns };
    if (summary.status?.type === 'active') scheduleActiveThreadSync(0);
  }
  syncDocumentTitle();
  if (changed) renderThreads();
  else renderThreadActivities();
}
function scheduleThreadListRefresh(delay = THREAD_LIST_POLL_MS) {
  clearTimeout(threadListTimer);
  threadListTimer = setTimeout(
    refreshThreadList,
    document.visibilityState === 'hidden' ? Math.max(delay, 8000) : delay,
  );
}
async function refreshThreadList() {
  if (threadListInFlight || threadListLoading || !state.connected) {
    scheduleThreadListRefresh(1000);
    return;
  }
  threadListInFlight = true;
  const generation = threadListGeneration,
    pages = threadListPages,
    activityVersion = threadActivities.beginRead();
  try {
    const result = await rpc('thread/list', threadListParams());
    if (generation !== threadListGeneration) return;
    threadActivities.apply(result.data || [], activityVersion);
    applyThreadSummaries(result.data || [], pages > 1 ? 'refresh' : 'replace');
    if (pages <= 1) threadListCursor = result.nextCursor || null;
    if (pages > 1) {
      const refreshed = new Set((result.data || []).map((thread) => thread.id)),
        older = state.threads
          .filter((thread) => !refreshed.has(thread.id))
          .map((thread) => thread.id);
      for (let start = 0; start < older.length; start += 200) {
        const version = threadActivities.beginRead(),
          overview = await rpc('host/thread/activity', {
            threadIds: older.slice(start, start + 200),
          });
        if (generation !== threadListGeneration) return;
        threadActivities.apply(overview.data || [], version);
        renderThreadActivities();
      }
    }
  } catch {
  } finally {
    threadListInFlight = false;
    scheduleThreadListRefresh();
  }
}
function refreshThreadsSoon() {
  scheduleThreadListRefresh(600);
}
function resetActiveThreadSync() {
  conversationController.stopPolling();
}
function scheduleActiveThreadSync(delay = ACTIVE_THREAD_SYNC_IDLE_MS) {
  if (state.active) {
    ensureConversationContext();
    conversationController.schedulePoll(delay);
  }
}

function activeTurnId() {
  return conversationStore.state.activeTurnId || '';
}
function composerInputLocked() {
  return Boolean(
    state.active && threadInputStatus?.threadId === state.active.id && threadInputStatus.locked,
  );
}
function receiveThreadInputStatus(report, fence = {}) {
  if (
    !report ||
    report.threadId !== state.active?.id ||
    (fence.context && !conversationStore.isCurrent(fence.context))
  )
    return;
  const current = threadInputStatus?.threadId === report.threadId ? threadInputStatus : null;
  // Incomplete process information cannot unlock a previously confirmed owner.
  const locked =
    typeof report.locked === 'boolean'
      ? report.locked
      : Boolean(current?.locked && !current.checking);
  if (current && !current.checking && current.locked === locked) return;
  threadInputStatus = { threadId: report.threadId, locked, checking: false };
  if (locked) {
    closeComposerAutocomplete();
    closeModelMenu();
    closeApprovalModelMenu();
    closePermissionMenu();
  }
  syncComposerSubmitState();
  syncMessageActionAvailability();
}
function syncComposerSubmitState() {
  const button = $('#sendButton');
  if (!button) return;
  const mode = activeTurnId() ? ($('#prompt').value.trim() ? 'queue' : 'stop') : 'send';
  const label = mode === 'stop' ? 'Stop' : mode === 'queue' ? 'Queue message' : 'Send message';
  button.dataset.submitMode = mode;
  button.classList.toggle('stop', mode === 'stop');
  button.classList.toggle('queue', mode === 'queue');
  button.innerHTML = codexIcon(mode === 'stop' ? 'square' : 'arrowUp');
  button.title = mode === 'queue' ? t('Queue message (Ctrl+Enter to send immediately)') : t(label);
  button.setAttribute('aria-label', t(label));
  const locked = composerInputLocked(),
    form = $('#composer');
  form.classList.toggle('is-locked', locked);
  form.toggleAttribute('inert', locked);
  form.setAttribute('aria-disabled', String(locked));
  $('#prompt').disabled = locked;
  button.disabled = locked;
  refreshComposerPlaceholder();
}
function syncTurnRuntime() {
  syncComposerSubmitState();
  syncMessageActionAvailability();
}
function syncTurnSnapshot(turn, threadId = state.active?.id) {
  if (!turn || !threadId || threadId !== state.active?.id) return false;
  const applied = ingestConversation(snapshotEvent(turn));
  renderPendingServerRequests();
  return applied;
}

async function syncActiveThread() {
  ensureConversationContext();
  return conversationController.poll();
}

function resizePrompt() {
  const e = $('#prompt');
  e.style.height = 'auto';
  e.style.height = Math.min(190, e.scrollHeight) + 'px';
  syncComposerSubmitState();
  conversationLayout?.update();
}
function handleConversationScroll() {
  const root = $('#conversation'),
    scrollTop = root.scrollTop;
  state.followConversationOutput = resolveConversationFollow({
    following: state.followConversationOutput,
    previousScrollTop: conversationLastScrollTop,
    scrollTop,
    scrollHeight: root.scrollHeight,
    clientHeight: root.clientHeight,
  });
  conversationLastScrollTop = scrollTop;
}
function handleConversationWheel(event) {
  if (event.deltaY < 0)
    state.followConversationOutput = resolveConversationFollow({
      following: state.followConversationOutput,
      previousScrollTop: conversationLastScrollTop,
      scrollTop: event.currentTarget.scrollTop,
      scrollHeight: event.currentTarget.scrollHeight,
      clientHeight: event.currentTarget.clientHeight,
      upwardIntent: true,
    });
}
function handleConversationScrollKey(event) {
  if (event.defaultPrevented) return;
  const target = event.target instanceof Element ? event.target : null;
  if (target?.closest('input,textarea,[contenteditable="true"]')) return;
  if (
    event.key === 'ArrowUp' ||
    event.key === 'PageUp' ||
    event.key === 'Home' ||
    (event.key === ' ' && event.shiftKey)
  )
    state.followConversationOutput = false;
}
function scrollBottom() {
  if (!state.followConversationOutput) return;
  requestAnimationFrame(() => {
    if (!state.followConversationOutput) return;
    const root = $('#conversation');
    root.scrollTop = root.scrollHeight;
    conversationLastScrollTop = root.scrollTop;
  });
}
function scrollOpenedThreadToBottom() {
  const root = $('#conversation'),
    apply = () => {
      state.followConversationOutput = true;
      root.scrollTop = root.scrollHeight;
      conversationLastScrollTop = root.scrollTop;
    };
  apply();
  requestAnimationFrame(() => {
    apply();
    requestAnimationFrame(apply);
  });
}
function formatAge(ts) {
  const s = Math.max(0, Date.now() / 1000 - ts);
  if (s < 60) return 'now';
  if (s < 3600) return Math.floor(s / 60) + 'm';
  if (s < 86400) return Math.floor(s / 3600) + 'h';
  return new Date(ts * 1000).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}
function escapeHtml(v = '') {
  return String(v).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
}
function toast(text, duration = 2200) {
  const e = $('#toast');
  e.textContent = text;
  e.classList.add('show');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => e.classList.remove('show'), duration);
}
function syncSummaryPanel() {
  const workspace = state.projectless
    ? 'No project'
    : $('#projectName').textContent || 'Local workspace';
  $('#summaryWorkspace').textContent = workspace;
  $('#summaryBranch').textContent = state.projectless
    ? ''
    : state.active?.source === 'remote'
      ? 'Remote workspace'
      : 'Local workspace';
}
function overlayPanelsEnabled() {
  return matchMedia('(max-width:1200px)').matches;
}
function setOverlayBackgroundInert(inert) {
  for (const selector of ['.topbar', '.sidebar', '.conversation-shell', '.bottom-panel']) {
    const node = $(selector);
    if (node) node.inert = inert;
  }
}
function focusPanel(panel, closeButton) {
  if (!overlayPanelsEnabled()) return;
  setOverlayBackgroundInert(true);
  panel.setAttribute('aria-modal', 'true');
  requestAnimationFrame(() => closeButton.focus());
}
function restorePanelFocus(panel, target) {
  panel.setAttribute('aria-modal', 'false');
  if (
    !document.body.classList.contains('side-panel-open') &&
    !document.body.classList.contains('summary-panel-open')
  )
    setOverlayBackgroundInert(false);
  if (overlayPanelsEnabled() && target?.isConnected) requestAnimationFrame(() => target.focus());
}
function syncOverlayPanelMode() {
  const overlay = overlayPanelsEnabled(),
    sideOpen = document.body.classList.contains('side-panel-open'),
    summaryOpen = document.body.classList.contains('summary-panel-open');
  setOverlayBackgroundInert(overlay && (sideOpen || summaryOpen));
  $('#sidePanel').setAttribute('aria-modal', String(overlay && sideOpen));
  $('#summaryPanel').setAttribute('aria-modal', String(overlay && summaryOpen));
  if (overlay) {
    const panel = summaryOpen ? $('#summaryPanel') : sideOpen ? $('#sidePanel') : null,
      close = summaryOpen ? $('#closeSummaryPanel') : sideOpen ? $('#closeSidePanel') : null;
    if (panel && close && !panel.contains(document.activeElement))
      requestAnimationFrame(() => close.focus());
  }
  renderChanges();
}
function setSidebarOpen(open) {
  const sidebar = $('#sidebar'),
    mobile = mobileSidebarEnabled();
  document.body.classList.toggle('sidebar-hidden', !mobile && !open);
  sidebar.classList.toggle('mobile-open', mobile && open);
  const visible = mobile
    ? sidebar.classList.contains('mobile-open')
    : !document.body.classList.contains('sidebar-hidden');
  if (!visible) closeThreadActionMenu();
  $('#toggleSidebar').setAttribute('aria-expanded', String(visible));
  $('#toggleSidebar').setAttribute('aria-pressed', String(visible));
}
function syncSidebarLayout() {
  const mobile = mobileSidebarEnabled();
  if (mobile === sidebarLayoutMobile) return;
  sidebarLayoutMobile = mobile;
  setSidebarOpen(!mobile);
}
function setBrowserStatus(text, tone = 'ready') {
  const status = $('#browserStatus');
  status.dataset.tone = tone;
  $('#browserStatusText').textContent = text;
}
function updateBrowserControls() {
  const current = browserState.history[browserState.index] || '';
  $('#browserBack').disabled = browserState.index <= 0;
  $('#browserForward').disabled =
    browserState.index < 0 || browserState.index >= browserState.history.length - 1;
  $('#browserRefresh').disabled = !current;
  for (const link of [$('#browserOpenExternal'), $('#browserNoticeExternal')]) {
    link.hidden = !current;
    if (current) link.href = current;
  }
}
function showBrowserNotice(title, description) {
  $('#browserNoticeTitle').textContent = title;
  $('#browserNoticeDescription').textContent = description;
  $('#browserNotice').hidden = false;
  $('#browserLoading').hidden = true;
  $('#browserFrameShell').setAttribute('aria-busy', 'false');
  setBrowserStatus(title, 'error');
}
function finishBrowserLoad(requestId) {
  if (requestId !== browserState.loadRequest) return;
  clearTimeout(browserState.loadTimer);
  $('#browserLoading').hidden = true;
  $('#browserNotice').hidden = true;
  $('#browserFrameShell').setAttribute('aria-busy', 'false');
  setBrowserStatus('Loaded. If the page is blank, the site may block embedding.', 'loaded');
}
function navigateBrowser(value, { push = true } = {}) {
  const result = normalizeBrowserUrl(value);
  if (result.error) {
    showBrowserNotice('Invalid address', result.error);
    $('#browserUrl').setAttribute('aria-invalid', 'true');
    return false;
  }
  const url = result.url;
  $('#browserUrl').removeAttribute('aria-invalid');
  $('#browserUrl').value = url;
  if (push && browserState.history[browserState.index] !== url) {
    browserState.history = browserState.history.slice(0, browserState.index + 1);
    browserState.history.push(url);
    browserState.index = browserState.history.length - 1;
  }
  const requestId = ++browserState.loadRequest,
    frame = $('#browserFrame');
  clearTimeout(browserState.loadTimer);
  $('#browserEmpty').hidden = true;
  $('#browserNotice').hidden = true;
  $('#browserLoading').hidden = false;
  frame.hidden = false;
  frame.setAttribute('sandbox', browserSandboxFor(url, location.href));
  $('#browserFrameShell').setAttribute('aria-busy', 'true');
  setBrowserStatus('Loading page...', 'loading');
  updateBrowserControls();
  frame.onload = () => finishBrowserLoad(requestId);
  frame.onerror = () =>
    requestId === browserState.loadRequest &&
    showBrowserNotice(
      'Page could not be loaded',
      'The site did not complete the embedded request. Open it externally to continue.',
    );
  frame.src = url;
  browserState.loadTimer = setTimeout(() => {
    if (requestId === browserState.loadRequest)
      showBrowserNotice(
        'Page may have blocked embedding',
        'This site did not finish loading in the panel. It may block embedded browsers; you can open it externally instead.',
      );
  }, 10000);
  return true;
}
function moveBrowserHistory(delta) {
  const next = browserState.index + delta;
  if (next < 0 || next >= browserState.history.length) return;
  browserState.index = next;
  navigateBrowser(browserState.history[next], { push: false });
  updateBrowserControls();
}
function openBrowserPanel() {
  const tab = $('#utilityTab');
  tab.textContent = 'Browser';
  tab.dataset.sidePanelTab = 'browser';
  tab.hidden = false;
  setSidePanelOpen(true, false);
  setSidePanelView('browser', 'Browser');
  updateBrowserControls();
  if (browserState.index < 0 && !overlayPanelsEnabled())
    requestAnimationFrame(() => $('#browserUrl').focus());
}
function setSidePanelView(view, title) {
  const launcher = view === 'launcher',
    review = view === 'review',
    utility = view === 'utility',
    browser = view === 'browser',
    terminal = view === 'terminal',
    sideTask = view === 'side-task',
    files = view === 'files';
  $('#filesPanel').hidden = !files;
  $('#sidePanelLauncher').hidden = !launcher;
  $('#reviewPanelContent').hidden = !review;
  $('#browserPanel').hidden = !browser;
  $('#sideTerminalPanel').hidden = !terminal;
  $('#sideTaskPanel').hidden = !sideTask;
  $('#utilityPanelContent').hidden = !utility;
  for (const tab of document.querySelectorAll('.side-panel-tab')) {
    const selected = tab.dataset.sidePanelTab === view;
    tab.classList.toggle('active', selected);
    tab.setAttribute('aria-selected', String(selected));
  }
  $('#newTab').hidden = false;
  if (review) $('#reviewTab').hidden = false;
  if (utility || browser || terminal || sideTask || files) $('#utilityTab').hidden = false;
  $('#sidePanelTitle').textContent =
    title || (launcher ? 'New tab' : review ? 'Review' : $('#utilityTab').textContent);
  renderChanges();
  if (terminal)
    requestAnimationFrame(() => {
      initializeTerminal(terminalStates.side);
      fitTerminal(terminalStates.side);
      terminalStates.side.term?.focus();
    });
  if (sideTask) {
    renderSideTasks();
    void syncSideTaskActivities(true);
  }
  if (files) syncFilesPanel();
  if (overlayPanelsEnabled() && document.body.classList.contains('side-panel-open'))
    requestAnimationFrame(() => $('#closeSidePanel').focus());
}
function openReviewPanel(review = null) {
  state.activeReview = review || [...state.turnDiffs.values()].at(-1) || state.activeReview;
  setSidePanelOpen(true, false);
  setSidePanelView('review', 'Review');
}
function openUtilityPanel(kind) {
  if (kind === 'browser') {
    openBrowserPanel();
    return;
  }
  const titles = { terminal: 'Terminal', 'side-task': 'Side tasks', files: 'Files' },
    title = titles[kind];
  if (!title) return;
  const tab = $('#utilityTab');
  tab.textContent = title;
  tab.dataset.sidePanelTab = kind;
  setSidePanelOpen(true, false);
  setSidePanelView(kind, title);
}
function setSidePanelOpen(open, reset = true) {
  const panel = $('#sidePanel'),
    trigger = $('#toggleSidePanel'),
    wasOpen = !panel.hidden;
  if (open) {
    setSummaryPanelOpen(false);
    if (!wasOpen) {
      sidePanelReturnFocus =
        document.activeElement instanceof HTMLElement ? document.activeElement : trigger;
      panel.hidden = false;
      document.body.classList.add('side-panel-open');
      trigger.setAttribute('aria-pressed', 'true');
      trigger.setAttribute('aria-expanded', 'true');
    }
    if (reset) setSidePanelView('launcher', 'New tab');
    if (!wasOpen) focusPanel(panel, $('#closeSidePanel'));
  } else {
    panel.hidden = true;
    document.body.classList.remove('side-panel-open', 'review-split-open');
    trigger.setAttribute('aria-pressed', 'false');
    trigger.setAttribute('aria-expanded', 'false');
    restorePanelFocus(panel, sidePanelReturnFocus);
    sidePanelReturnFocus = null;
  }
}
function setSummaryPanelOpen(open) {
  const panel = $('#summaryPanel'),
    trigger = $('#toggleSummaryPanel');
  if (open) {
    setSidePanelOpen(false, false);
    summaryPanelReturnFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : trigger;
    panel.hidden = false;
    document.body.classList.add('summary-panel-open');
    trigger.setAttribute('aria-pressed', 'true');
    trigger.setAttribute('aria-expanded', 'true');
    syncSummaryPanel();
    focusPanel(panel, $('#closeSummaryPanel'));
  } else {
    panel.hidden = true;
    document.body.classList.remove('summary-panel-open');
    trigger.setAttribute('aria-pressed', 'false');
    trigger.setAttribute('aria-expanded', 'false');
    restorePanelFocus(panel, summaryPanelReturnFocus);
    summaryPanelReturnFocus = null;
  }
}
function closeImageViewer() {
  const dialog = $('#imageViewer');
  if (dialog.open) dialog.close();
}
function openImageViewer(source, title = 'Image', path = '') {
  const dialog = $('#imageViewer'),
    image = $('#imageViewerImage');
  imageViewerReturnFocus =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;
  $('#imageViewerTitle').textContent = title || 'Image';
  $('#imageViewerPath').textContent = path || title || '';
  $('#imageViewerError').hidden = true;
  image.hidden = false;
  image.alt = title || '';
  image.src = source;
  $('#imageViewerOriginal').href = source;
  if (!dialog.open) dialog.showModal();
  requestAnimationFrame(() => $('#closeImageViewer').focus());
}
function currentTerminalCwd() {
  const path =
    state.active?.cwd ||
    profileStorage.getItem('codex-webui-project') ||
    state.config.defaultCwd ||
    $('#projectPath').textContent ||
    '.';
  return path.startsWith('~') ? state.config.home + path.slice(1) : path;
}
function terminalIsVisible(terminalState) {
  const host = $(`#${terminalState.hostId}`);
  return Boolean(host && !host.closest('[hidden]'));
}
function fitTerminal(terminalState) {
  const host = $(`#${terminalState.hostId}`);
  if (
    !terminalState.fit ||
    !terminalIsVisible(terminalState) ||
    host.clientWidth < 1 ||
    host.clientHeight < 1
  )
    return;
  try {
    terminalState.fit.fit();
  } catch {}
}
function sendTerminalResize(terminalState) {
  const ws = terminalState.ws,
    term = terminalState.term;
  if (ws?.readyState === WebSocket.OPEN && term)
    ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
}
function connectTerminal(terminalState) {
  if (!terminalState.connection) {
    const host = $(`#${terminalState.hostId}`);
    terminalState.connection = createTerminalConnection({
      state: terminalState,
      isVisible: () => terminalIsVisible(terminalState),
      createSocket: () => {
        const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
        return new WebSocket(
          `${proto}//${location.host}/terminal?cwd=${encodeURIComponent(currentTerminalCwd())}`,
        );
      },
      onStatus: (connected) => {
        host.dataset.connected = String(connected);
      },
      onOpen: ({ manual }) =>
        requestAnimationFrame(() => {
          if (!terminalIsVisible(terminalState)) return;
          fitTerminal(terminalState);
          sendTerminalResize(terminalState);
          if (manual) terminalState.term?.focus();
        }),
      onMessage: async (event, ws) => {
        const data =
          event.data instanceof Blob
            ? new Uint8Array(await event.data.arrayBuffer())
            : event.data instanceof ArrayBuffer
              ? new Uint8Array(event.data)
              : String(event.data);
        if (terminalState.ws === ws) terminalState.term?.write(data);
      },
      onStopped: (reason) => {
        const message =
          reason === 'exited'
            ? 'Terminal exited. Reopen the terminal to start a new session.'
            : reason === 'failed'
              ? 'Terminal unavailable. Reopen the terminal to retry.'
              : 'Terminal disconnected. Reopen the terminal to reconnect.';
        terminalState.term?.write(`\r\n[${t(message)}]\r\n`);
      },
    });
  }
  terminalState.connection.connect();
}
function initializeTerminal(terminalState) {
  if (terminalState.term) {
    connectTerminal(terminalState);
    requestAnimationFrame(() => fitTerminal(terminalState));
    return;
  }
  const dark = matchMedia('(prefers-color-scheme:dark)').matches,
    host = $(`#${terminalState.hostId}`),
    term = new Terminal({
      cursorBlink: true,
      cursorStyle: 'block',
      fontFamily: 'ui-monospace, "SFMono-Regular", "SF Mono", Menlo, Consolas, monospace',
      fontSize: 12,
      lineHeight: 1.2,
      scrollback: 5000,
      theme: dark
        ? {
            background: '#181818',
            foreground: '#f2f2f2',
            cursor: '#f2f2f2',
            selectionBackground: '#3b4a5a',
          }
        : {
            background: '#ffffff',
            foreground: '#0d0d0d',
            cursor: '#0d0d0d',
            selectionBackground: '#c8dcf4',
          },
    }),
    fit = new FitAddon();
  term.loadAddon(fit);
  term.open(host);
  terminalState.term = term;
  terminalState.fit = fit;
  term.onData((data) => {
    const ws = terminalState.ws;
    if (ws?.readyState === WebSocket.OPEN) ws.send(new TextEncoder().encode(data));
  });
  term.onResize(() => sendTerminalResize(terminalState));
  terminalState.resizeObserver = new ResizeObserver(() =>
    requestAnimationFrame(() => fitTerminal(terminalState)),
  );
  terminalState.resizeObserver.observe(host);
  connectTerminal(terminalState);
  globalThis.__codexTerminals = terminalStates;
  if (terminalState === terminalStates.bottom)
    globalThis.__codexTerminal = { term, fit, state: terminalState };
}
function setBottomPanelView(kind = 'launcher') {
  if (kind === 'files') {
    openUtilityPanel('files');
    return;
  }
  const launcher = kind === 'launcher',
    terminal = kind === 'terminal',
    labels = {
      browser: [
        'Browser',
        'globe',
        'Open Browser from the right panel to keep it beside the chat.',
      ],
    };
  $('#bottomPanelLauncher').hidden = !launcher;
  $('#terminalHost').hidden = !terminal;
  $('#bottomPanelUtility').hidden = launcher || terminal;
  $('#bottomPanelTab').textContent = launcher
    ? 'New tab'
    : terminal
      ? 'Terminal'
      : labels[kind]?.[0] || 'New tab';
  if (launcher) return;
  bottomPanelLastView = kind;
  if (terminal) {
    initializeTerminal(terminalStates.bottom);
    requestAnimationFrame(() => {
      fitTerminal(terminalStates.bottom);
      terminalStates.bottom.term?.focus();
    });
    return;
  }
  const [title, icon, description] = labels[kind];
  $('#bottomPanelIcon').innerHTML = codexIcon(icon);
  $('#bottomPanelUtilityTitle').textContent = title;
  $('#bottomPanelDescription').textContent = description;
  const action = $('#bottomPanelAction');
  action.hidden = true;
  action.onclick = null;
}
function setBottomPanelOpen(open) {
  const panel = $('#bottomPanel');
  panel.hidden = !open;
  document.body.classList.toggle('bottom-panel-open', open);
  $('#toggleBottomPanel').setAttribute('aria-pressed', String(open));
  $('#toggleBottomPanel').setAttribute('aria-expanded', String(open));
  if (open) setBottomPanelView(bottomPanelLastView || 'launcher');
}
function setSidebarHelpOpen(open) {
  $('#sidebarHelpMenu').hidden = !open;
  $('#sidebarHelpButton').setAttribute('aria-expanded', String(open));
}

$('#renameThreadAction').onclick = () => {
  const thread = threadActionTarget;
  if (thread) beginThreadRename(thread);
};
$('#copyProfileAction').onclick = () => {
  const thread = threadActionTarget,
    anchor = threadActionAnchor;
  closeThreadActionMenu();
  if (thread) void profileTransfer.open(thread, anchor);
};
$('#deleteThreadAction').onclick = () => {
  const thread = threadActionTarget;
  if (thread) openThreadDeleteDialog(thread);
};
$('#confirmThreadDelete').onclick = confirmThreadDelete;
$('#threadDeleteDialog').addEventListener('close', () => {
  const returnFocus = pendingDeleteThread?.returnFocus;
  pendingDeleteThread = null;
  $('#confirmThreadDelete').disabled = false;
  $('#confirmThreadDelete').removeAttribute('aria-busy');
  if (returnFocus?.isConnected) requestAnimationFrame(() => returnFocus.focus());
});
$('.sidebar-scroll').addEventListener('scroll', handleThreadListScroll, { passive: true });
conversationLayout = mountConversationLayout({
  scroller: $('#conversation'),
  composer: $('.composer-dock'),
  onResize: () => {
    if (state.followConversationOutput) {
      const root = $('#conversation');
      root.scrollTop = root.scrollHeight;
      conversationLastScrollTop = root.scrollTop;
    }
  },
});
$('#conversation').addEventListener('scroll', handleConversationScroll, { passive: true });
$('#conversation').addEventListener('wheel', handleConversationWheel, { passive: true });
addEventListener('pointerdown', unlockApprovalAudio, { once: true, capture: true, passive: true });
addEventListener('keydown', unlockApprovalAudio, { once: true, capture: true });
addEventListener('keydown', handleConversationScrollKey);
document.addEventListener('click', (event) => {
  const path = event.composedPath(),
    menu = $('#threadActionMenu');
  if (!path.includes(menu) && (!threadActionAnchor || !path.includes(threadActionAnchor)))
    closeThreadActionMenu();
  if (
    renamingThreadId &&
    !path.includes(menu) &&
    !event.target.closest?.(`[data-id="${CSS.escape(renamingThreadId)}"]`)
  )
    cancelThreadRename();
});
addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  if ($('#threadDeleteDialog').open || $('#profileCopyDialog').open) {
    event.stopImmediatePropagation();
    return;
  }
  if (!$('#threadActionMenu').hidden) {
    const returnFocus = threadActionAnchor;
    event.preventDefault();
    event.stopImmediatePropagation();
    closeThreadActionMenu();
    returnFocus?.focus();
    return;
  }
  if (renamingThreadId) {
    event.preventDefault();
    event.stopImmediatePropagation();
    cancelThreadRename();
  }
});
addEventListener('resize', closeThreadActionMenu);

$('#newTab').onclick = () => setSidePanelView('launcher', 'New tab');
$('#reviewTab').onclick = () => openReviewPanel(state.activeReview);
$('#utilityTab').onclick = () =>
  setSidePanelView($('#utilityTab').dataset.sidePanelTab, $('#utilityTab').textContent);
$('#openSidePanelTab').onclick = () => setSidePanelView('launcher', 'New tab');
for (const action of document.querySelectorAll('[data-side-panel-action]'))
  action.onclick = () =>
    action.dataset.sidePanelAction === 'review'
      ? openReviewPanel()
      : openUtilityPanel(action.dataset.sidePanelAction);
$('#browserAddressForm').onsubmit = (event) => {
  event.preventDefault();
  navigateBrowser($('#browserUrl').value);
};
$('#browserBack').onclick = () => moveBrowserHistory(-1);
$('#browserForward').onclick = () => moveBrowserHistory(1);
$('#browserRefresh').onclick = () =>
  browserState.index >= 0 &&
  navigateBrowser(browserState.history[browserState.index], { push: false });
$('#bottomPanelTab').onclick = () => setBottomPanelView();
for (const action of document.querySelectorAll('[data-bottom-panel-action]'))
  action.onclick = () => setBottomPanelView(action.dataset.bottomPanelAction);
$('#reviewMode').onclick = () => {
  reviewPreferences.mode = reviewPreferences.mode === 'unified' ? 'split' : 'unified';
  saveReviewPreferences();
  renderChanges();
};
$('#reviewWrap').onclick = () => {
  reviewPreferences.wrap = !reviewPreferences.wrap;
  saveReviewPreferences();
  renderChanges();
};
$('#reviewExpand').onclick = () => {
  reviewPreferences.expanded = !reviewPreferences.expanded;
  saveReviewPreferences();
  renderChanges();
};
$('#reviewPatch').onclick = applyActiveReviewPatch;
$('#composer').addEventListener('submit', submitPrompt);
$('#prompt').addEventListener('input', handlePromptInput);
$('#prompt').addEventListener('keydown', handlePromptKeydown);
$('#threadSearch').addEventListener('input', handleThreadSearchInput);
$('#modelButton').addEventListener('click', toggleModelMenu);
$('#approvalModelButton').onclick = toggleApprovalModelMenu;
$('#approvalModelSearch').oninput = renderApprovalModelOptions;
$('#approvalModelSearch').onkeydown = (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    chooseApprovalModel(event.currentTarget.value.trim());
  }
};
$('#modeButton').onclick = togglePermissionMenu;
$('#confirmFullAccess').onclick = () => {
  const action = pendingFullAccessAction;
  $('#fullAccessDialog').close();
  if (action === 'enable') setPermissionVisibility('fullAccess', true);
  else setPermissionMode('full-access');
  pendingFullAccessAction = 'select';
};
$('#fullAccessDialog').addEventListener('close', () => {
  pendingFullAccessAction = 'select';
  syncPermissionSettings();
});
document.querySelector('[data-composer-control="add"]').onclick = () =>
  toast('File attachments require the native desktop attachment bridge.');
document.querySelector('[data-composer-control="dictation"]').onclick = () =>
  toast('Dictation requires the native desktop audio bridge.');
$('#newTask').onclick = startNewTask;
$('#projectButton').onclick = openFolderPicker;
$('#composerProjectButton').onclick = openFolderPicker;
$('#projectlessOption').onclick = useProjectless;
$('#accountButton').onclick = (e) => {
  e.stopPropagation();
  if (state.account?.type === 'chatgpt') toggleAccountMenu();
  else openSettings('general');
};
$('#folderGo').onclick = () => loadFolders($('#folderPathInput').value);
$('#folderPathInput').onkeydown = (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    loadFolders(e.currentTarget.value);
  }
};
$('#folderUp').onclick = () => folderBrowse.parent && loadFolders(folderBrowse.parent);
$('#folderConfirm').onclick = useSelectedFolder;
$('#toggleSummaryPanel').onclick = () => setSummaryPanelOpen($('#summaryPanel').hidden);
$('#closeImageViewer').onclick = closeImageViewer;
$('#imageViewerImage').onload = () => {
  $('#imageViewerImage').hidden = false;
  $('#imageViewerError').hidden = true;
};
$('#imageViewerImage').onerror = () => {
  $('#imageViewerImage').hidden = true;
  $('#imageViewerError').hidden = false;
};
$('#imageViewer').addEventListener('click', (event) => {
  if (event.target === event.currentTarget) closeImageViewer();
});
$('#imageViewer').addEventListener('close', () => {
  const image = $('#imageViewerImage');
  image.removeAttribute('src');
  if (imageViewerReturnFocus?.isConnected) imageViewerReturnFocus.focus();
  imageViewerReturnFocus = null;
});
function mobileSidebarEnabled() {
  return document.documentElement.classList.contains('mobile-device') || innerWidth < 720;
}
$('#sidebarHelpButton').onclick = (event) => {
  event.stopPropagation();
  setSidebarHelpOpen($('#sidebarHelpMenu').hidden);
};
$('#sidebarHelpSettings').onclick = () => {
  setSidebarHelpOpen(false);
  openSettings('general-settings');
};
$('#sidebarHelpShortcuts').onclick = () => {
  setSidebarHelpOpen(false);
  openSettings('keyboard-shortcuts');
};
$('#accountSettings').onclick = () => openSettings('general-settings');
$('#accountProfile').onclick = () => openSettings('profile');
$('#accountUsage').onclick = () => openSettings('usage');
$('#accountShortcuts').onclick = () => openSettings('keyboard-shortcuts');
for (const button of document.querySelectorAll('[data-settings-page]'))
  button.onclick = () => setSettingsPage(button.dataset.settingsPage);
$('#settingsAutoReviewToggle').onchange = (event) =>
  setPermissionVisibility('autoReview', event.currentTarget.checked);
$('#settingsFullAccessToggle').onchange = (event) => {
  if (!event.currentTarget.checked) {
    setPermissionVisibility('fullAccess', false);
    return;
  }
  event.currentTarget.checked = false;
  pendingFullAccessAction = 'enable';
  const dialog = $('#fullAccessDialog');
  if (!dialog.open) dialog.showModal();
};
$('#accountLogout').onclick = async () => {
  if (!confirm('Log out?')) return;
  try {
    await rpc('account/logout');
    toggleAccountMenu(false);
    await loadAccount(true);
  } catch (error) {
    toast(error.message);
  }
};
$('#settingsDialog').addEventListener('cancel', (event) => {
  event.preventDefault();
  closeSettings();
});
$('#languageSelect').value = i18n.preference;
$('#languageSelect').onchange = (event) => i18n.setPreference(event.currentTarget.value);
function refreshLocalizedRuntime() {
  $('#languageSelect').value = i18n.preference;
  if (!state.active) $('#threadTitle').textContent = t('New task');
  if (!folderBrowse.selected) $('#folderSelection').textContent = t('No folder selected');
  if (state.account) renderAccount(state.account);
  else
    for (const id of ['accountName', 'accountMenuName', 'settingsAccountName'])
      $(`#${id}`).textContent = t('Settings');
  syncPermissionControl();
  syncModelLabel();
  refreshComposerPlaceholder();
  renderContextUsage();
  renderAccountUsage();
  renderChanges();
  renderConnectionStatus();
  syncComposerSubmitState();
  filesPanel.render();
  renderThreads();
  renderConversationHistoryControl();
  for (const turnId of state.dividers.keys()) syncWorkedForDivider(turnId);
  if (pendingDeleteThread)
    $('#threadDeleteDescription').textContent = t('This will permanently delete “{title}”.', {
      title: pendingDeleteThread.title,
    });
  if (!$('#modelMenu').hidden) renderModelMenuMain();
  if ($('#settingsDialog').open) {
    const current =
      document.querySelector('[data-settings-page].active')?.dataset.settingsPage ||
      settingsRoutePage() ||
      'general-settings';
    setSettingsPage(current, { updateRoute: false });
    filterSettingsNavigation($('#settingsSearch').value);
  }
}
i18n.subscribe(refreshLocalizedRuntime);
refreshLocalizedRuntime();
$('#toggleSidePanel').onclick = () => setSidePanelOpen($('#sidePanel').hidden);
$('#toggleBottomPanel').onclick = () => setBottomPanelOpen($('#bottomPanel').hidden);
$('#closeBottomPanel').onclick = () => setBottomPanelOpen(false);
$('#toggleSidebar').onclick = () =>
  setSidebarOpen(
    mobileSidebarEnabled()
      ? !$('#sidebar').classList.contains('mobile-open')
      : document.body.classList.contains('sidebar-hidden'),
  );
$('#closeSidePanel').onclick = () => setSidePanelOpen(false);
$('#closeSummaryPanel').onclick = () => setSummaryPanelOpen(false);
document.addEventListener('click', (e) => {
  const target = e.target instanceof Element ? e.target : null,
    image = target?.closest('[data-image-src]');
  if (image) {
    e.preventDefault();
    openImageViewer(
      image.dataset.imageSrc,
      image.dataset.imageTitle || image.querySelector('img')?.alt || 'Image',
      image.dataset.imagePath || '',
    );
    return;
  }
  if (target?.closest('a[data-file-download]')) return;
  const citation = target?.closest('a[data-file-reference]');
  if (!citation) return;
  e.preventDefault();
  dispatchEvent(
    new CustomEvent('codex-webui:file-reference', {
      detail: {
        path: citation.dataset.fileReference,
        lineStart: Number(citation.dataset.fileLineStart) || null,
        lineEnd: Number(citation.dataset.fileLineEnd) || null,
      },
    }),
  );
});
document.addEventListener('click', (e) => {
  const path = e.composedPath();
  if (!path.includes($('#modelPicker'))) closeModelMenu();
  if (!path.includes($('#approvalModelPicker'))) closeApprovalModelMenu();
  if (!path.includes($('#permissionPicker'))) closePermissionMenu();
  if (!path.includes($('#accountMenu')) && !path.includes($('#accountButton')))
    toggleAccountMenu(false);
  if (!path.includes($('#sidebarHelpMenu')) && !path.includes($('#sidebarHelpButton')))
    setSidebarHelpOpen(false);
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  scheduleThreadListRefresh(0);
  scheduleActiveThreadSync(0);
});
addEventListener('keydown', (e) => {
  if (e.target instanceof Element && e.target.closest('.terminal-host')) return;
  if (e.key === 'Escape') {
    if ($('#imageViewer').open) {
      e.preventDefault();
      closeImageViewer();
      return;
    }
    if ($('#folderDialog').open || $('#fullAccessDialog').open) return;
    if (e.defaultPrevented) return;
    if (!$('#sidebarHelpMenu').hidden) {
      e.preventDefault();
      setSidebarHelpOpen(false);
      return;
    }
    if ($('#settingsDialog').open) {
      e.preventDefault();
      closeSettings();
      return;
    }
    closeModelMenu();
    closeApprovalModelMenu();
    closePermissionMenu();
    toggleAccountMenu(false);
    if (document.body.classList.contains('side-panel-open')) setSidePanelOpen(false);
    else if (document.body.classList.contains('summary-panel-open')) setSummaryPanelOpen(false);
  }
  if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
    e.preventDefault();
    startNewTask();
  }
  if ((e.metaKey || e.ctrlKey) && e.key === 'b') {
    e.preventDefault();
    $('#toggleSidebar').click();
  }
  if ((e.metaKey || e.ctrlKey) && e.key === 'j') {
    e.preventDefault();
    $('#toggleBottomPanel').click();
  }
});
addEventListener('resize', () => {
  syncOverlayPanelMode();
  syncSidebarLayout();
  for (const terminalState of Object.values(terminalStates))
    requestAnimationFrame(() => fitTerminal(terminalState));
});
globalThis.__codexWebuiDebug = {
  syncSideTaskActivities,
  flushConversationRender: () => conversationView.flush(),
  notify: onNotification,
  request: onServerRequest,
  state,
  conversationStore,
  conversationController,
  exportConversationDiagnostics: () => conversationDiagnostics.export(),
  browserState,
  navigateBrowser,
  renderChanges,
  renderAccount,
  renderHeader,
  refreshComposerPlaceholder,
  setProjectless,
  openImageViewer,
  openThread,
  loadInitial,
  refreshThreadList,
  startNewTask,
  setSidebarOpen,
  openSettings,
  closeSettings,
  settingsRoutePage,
  selectedPermission,
  permissionThreadPolicy,
  permissionTurnPolicy,
  modelRequestPolicy,
  setPermissionMode,
  setPermissionProfiles,
  setPermissionVisibility,
  chooseApprovalModel,
  renderPermissionMenu,
  filterAppModels,
  renderModels,
  syncTurnSnapshot,
  syncActiveThread,
  recordTurnReview,
  scrollOpenedThreadToBottom,
};
async function boot() {
  const migrating = browserStorage.initialize();
  if (migrating) await migrating;
  const savedProject = profileStorage.getItem('codex-webui-project');
  syncSidebarLayout();
  syncPermissionControl();
  try {
    state.config = await fetch(profilePath('/api/config')).then((r) => r.json());
  } catch {}
  syncPermissionControl();
  if (savedProject === '~') setProjectless();
  else setWorkspace(savedProject || state.config.defaultCwd || '.');
  refreshComposerPlaceholder();
  const initialSettingsPage = settingsRoutePage();
  if (initialSettingsPage) showSettings(initialSettingsPage, { updateRoute: false });
  connect();
}
boot();
