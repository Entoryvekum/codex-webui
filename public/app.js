import { DEFAULT_TURN_PAGE_SIZE, applyComposerSuggestion, createLatestRequestGate, filterAppModels, getComposerAutocomplete, mergeThreadSummaries, resolveComposerPlaceholder, resolveConversationFollow, selectModelState, shouldNotifyApproval } from './ui-core.js';
import { agentMessageText, renderAssistantMarkdown, renderItemImages } from './rendering.js';
import { codexIcon, hydrateCodexIcons } from './codex-icons.js';
import { codexInterfaceMark } from './codex-brand.js';
import { createDomI18n, createI18n } from './i18n.js';
import { buildApprovalModel, createReviewPreferences, parseUnifiedDiff, permissionRows, splitDiffHunk, summarizeActivity, unifiedDiffFromFileChanges } from './codex-surfaces.js';
import { browserSandboxFor, normalizeBrowserUrl } from './browser-panel.js';
import { THREAD_NOT_FOUND, bridgeErrorCode, createBridgeError, threadInputErrorMessage } from './bridge-errors.js';
import { normalizeCodexProfile, profileStorageKey, withCodexProfile } from '../profile-routing.js';
import lottie from 'lottie-web/build/player/lottie_light.js';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
globalThis.__renderAssistantMarkdown = renderAssistantMarkdown;
const $ = (s) => document.querySelector(s);
const i18n=globalThis.__codexWebuiI18n||createI18n();
globalThis.__codexWebuiI18n=i18n;
globalThis.__codexWebuiDomI18n=globalThis.__codexWebuiDomI18n||createDomI18n(i18n);
const t=(message,values)=>i18n.t(message,values);
const codexProfile=normalizeCodexProfile(new URLSearchParams(location.search).get('profile'));
const profilePath=path=>withCodexProfile(path,codexProfile,location.origin);
const cacheBustPath=path=>{const url=new URL(path,location.origin);url.searchParams.set('v',String(Date.now()));return`${url.pathname}${url.search}`};
const profileStorage={
  getItem:key=>globalThis.localStorage.getItem(profileStorageKey(key,codexProfile)),
  setItem:(key,value)=>globalThis.localStorage.setItem(profileStorageKey(key,codexProfile),value),
  removeItem:key=>globalThis.localStorage.removeItem(profileStorageKey(key,codexProfile)),
};
const PROFILE_DEFAULT_PERMISSION_MODE='codex-profile-default';
const savedPermissionMode=profileStorage.getItem('codex-webui-permission-mode');
const state = { ws:null, events:null, transport:'connecting', wsFallbackTimer:null, rpcId:1, pending:new Map(), threads:[], active:null, models:[], selectedModel:'', workspaceContext:null, projectless:false, composerMode:'local', planMode:false, permissionMode:savedPermissionMode||(codexProfile?PROFILE_DEFAULT_PERMISSION_MODE:'default'), permissionProfiles:[], permissionVisibility:{autoReview:true,fullAccess:profileStorage.getItem('codex-webui-permission-full-access')!=='false'}, goalMode:false, backgroundAgentsVisible:false, cloudStartingState:null, placeholderText:null, composerMentions:[], history:null, tokenUsage:new Map(), reasoningGroups:new Map(), items:new Map(), pendingMessages:new Map(), turns:new Map(), activities:new Map(), activityItems:new Map(), sideTasks:new Map(), dividers:new Map(), changes:new Map(), requestCards:new Map(), pendingServerRequests:new Map(), motion:new Map(), turnDiffs:new Map(), activeReview:null, account:null, accountUsage:null, connected:false, everConnected:false, recovering:false, followConversationOutput:true, config:{home:'',defaultCwd:'',profile:codexProfile} };
let folderBrowse={path:'~',parent:null,selected:null};
const reviewPreferences=createReviewPreferences(JSON.parse(profileStorage.getItem('codex-webui-review-preferences')||'{}'));
let reviewPatchState='undo';
let sidePanelReturnFocus=null,summaryPanelReturnFocus=null,imageViewerReturnFocus=null;
let bottomPanelLastView=null;
let sidebarLayoutMobile=null;
let pendingFullAccessAction='select';
let settingsMobileLayout=matchMedia('(max-width:480px)').matches;
const createTerminalState=(hostId,panelId)=>({hostId,panelId,term:null,fit:null,ws:null,resizeObserver:null,reconnectTimer:null});
const terminalStates={bottom:createTerminalState('terminalHost','bottomPanel'),side:createTerminalState('sideTerminalHost','sidePanel')};
const browserState={history:[],index:-1,loadTimer:null,loadRequest:0};
const accountRequestGate=createLatestRequestGate();
const accountUsageRequestGate=createLatestRequestGate();
const workspaceContextRequestGate=createLatestRequestGate();
const permissionProfileRequestGate=createLatestRequestGate();
const conversationRequestGate=createLatestRequestGate();
const autocompleteState={match:null,items:[],selected:0,requestId:0,message:''};
const ACTIVE_THREAD_STORAGE_KEY='codex-webui-active-thread';
const SIDEBAR_PROJECT_EXPANSION_KEY='codex-webui-sidebar-project-expansion';
const sidebarProjectExpansion=(()=>{try{return JSON.parse(profileStorage.getItem(SIDEBAR_PROJECT_EXPANSION_KEY)||'{}')}catch{return{}}})();
const ACTIVE_THREAD_SYNC_ACTIVE_MS=800,ACTIVE_THREAD_SYNC_IDLE_MS=2400,THREAD_LIST_POLL_MS=3000,THREAD_PAGE_SIZE=50,THREAD_SEARCH_DEBOUNCE_MS=180;
let activeThreadSyncTimer=null,activeThreadSyncGeneration=0,activeThreadSyncInFlight=false,activeThreadSyncSignature='',threadListTimer=null,threadListInFlight=false,threadListSignature='',threadListCursor=null,threadListPages=0,threadListQuery='',threadListGeneration=0,threadListLoading=false,threadListError='',threadSearchTimer=null;
let queueSyncGeneration=0,queueStartInFlight=null;
let conversationLastScrollTop=0;
let approvalAudioContext=null;
let expectingServerRequestReplay=true;
let threadActionTarget=null,threadActionAnchor=null,renamingThreadId=null,renamingThreadDraft='',renamingThreadSaving=false,pendingDeleteThread=null;

const icons = {
  chevron:codexIcon('chevronRight','activity-chevron'),
  terminal:codexIcon('terminal'),
  file:codexIcon('file'),
  search:codexIcon('search'),
  tool:codexIcon('wrench'),
  check:codexIcon('check'),
};
hydrateCodexIcons();
$('#windowCodexMark').innerHTML=codexInterfaceMark('window-codex-mark');
$('#emptyCodexMark').innerHTML=codexInterfaceMark('empty-codex-mark');

const WS_CONNECT_TIMEOUT_MS=5000;
function transportSwitchError(){const error=new Error('Bridge transport changed');error.silentTransportSwitch=true;return error}
function clearWsFallbackTimer(){clearTimeout(state.wsFallbackTimer);state.wsFallbackTimer=null}
function rejectWebSocketPending(){for(const pending of state.pending.values())pending.reject(transportSwitchError());state.pending.clear()}
async function postBridge(path,payload){try{const response=await fetch(profilePath(path),{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(payload),cache:'no-store'}),data=await response.json().catch(()=>({}));if(!response.ok)throw createBridgeError(data.error||'Codex bridge request failed',data.code);return data}catch(error){if(error instanceof TypeError)markConnectionLost();throw error}}
function renderConnectionStatus(){const notice=$('#connectionNotice');notice.hidden=!state.recovering;$('#connectionNoticeText').textContent=t('Reconnecting to Codex…')}
function markConnectionLost(){state.connected=false;if(state.everConnected)state.recovering=true;setStatus('connecting',state.recovering?'Reconnecting to Codex…':'Connecting to Codex')}
function connectSse(){
  if(state.events)return;
  state.transport='sse';expectingServerRequestReplay=true;markConnectionLost();
  const events=new EventSource(profilePath('/api/events'));state.events=events;
  events.onmessage=event=>{if(state.events!==events)return;try{handle(JSON.parse(event.data))}catch{}};
  events.onerror=()=>{if(state.events===events){expectingServerRequestReplay=true;markConnectionLost()}};
}
function fallbackToSse(ws){
  if(state.transport==='sse'||(ws&&state.ws!==ws))return;
  clearWsFallbackTimer();rejectWebSocketPending();markConnectionLost();
  if(ws){ws.onopen=ws.onmessage=ws.onerror=ws.onclose=null;try{ws.close()}catch{}}
  state.ws=null;connectSse();
}
function connect(){
  if(state.transport==='sse'||state.ws)return;
  const proto=location.protocol==='https:'?'wss:':'ws:';
  let ws;
  try{ws=new WebSocket(`${proto}//${location.host}${profilePath('/ws')}`)}catch{fallbackToSse();return}
  state.transport='ws';state.ws=ws;expectingServerRequestReplay=true;
  const fallback=()=>fallbackToSse(ws);
  state.wsFallbackTimer=setTimeout(fallback,WS_CONNECT_TIMEOUT_MS);
  ws.onopen=()=>{if(state.ws===ws)setStatus('connecting','Connecting to Codex')};
  ws.onmessage=(event)=>{if(state.ws!==ws)return;try{const message=JSON.parse(event.data);clearWsFallbackTimer();handle(message)}catch{fallback()}};
  ws.onerror=fallback;ws.onclose=fallback;
}
function rpc(method,params={}){
  const id=state.rpcId++;
  if(state.transport==='sse')return postBridge('/api/rpc',{id,method,params}).then(message=>{if(message.type!=='rpc/result')throw createBridgeError(message.error||'Codex bridge request failed',message.code);return message.result});
  if(state.ws?.readyState===WebSocket.OPEN){try{state.ws.send(JSON.stringify({type:'rpc',id,method,params}));return new Promise((resolve,reject)=>state.pending.set(id,{resolve,reject}))}catch{fallbackToSse(state.ws);return Promise.reject(transportSwitchError())}}
  return Promise.reject(transportSwitchError());
}
function respondToCodex(requestId,result,error){
  if(state.transport==='sse')return postBridge('/api/codex/respond',{requestId,result,error}).then(message=>{if(message.type!=='ack')throw createBridgeError(message.error||'Codex bridge request failed',message.code);return message});
  if(state.ws?.readyState===WebSocket.OPEN){try{state.ws.send(JSON.stringify(error?{type:'codex/error',requestId,error}:{type:'codex/response',requestId,result}));return Promise.resolve()}catch{fallbackToSse(state.ws);return Promise.reject(transportSwitchError())}}
  return Promise.reject(transportSwitchError());
}
function handle(message){
  if(message.type==='bridge/status'){
    if(expectingServerRequestReplay||message.status==='disconnected'){clearPendingServerRequests();expectingServerRequestReplay=false}
    if(message.status==='connected'){const shouldLoad=!state.connected,restored=shouldLoad&&state.everConnected;state.connected=true;state.everConnected=true;state.recovering=false;setStatus('connected','Codex connected');if(shouldLoad){void loadInitial(restored).then(()=>{if(state.active?.id)void syncThreadQueue(state.active.id)});if(settingsRoutePage()==='usage')loadAccountUsage();if(restored){scheduleActiveThreadSync(0);toast(t('Connection restored'))}}}
    else markConnectionLost();
    return;
  }
  if(message.type==='rpc/result'||message.type==='rpc/error'){
    const p=state.pending.get(message.id);if(!p)return;state.pending.delete(message.id);
    message.type==='rpc/result'?p.resolve(message.result):p.reject(createBridgeError(message.error,message.code));return;
  }
  if(message.type==='codex/notification') onNotification(message.payload.method,message.payload.params||{});
  if(message.type==='codex/request') onServerRequest(message.payload);
}
function setStatus(kind,text){
  $('#statusDot').className='status-dot'+(kind==='connected'?' connected':kind==='error'?' error':'');
  $('#statusText').textContent=t(text||kind);
  renderConnectionStatus();
}
async function loadInitial(refreshAccount=false){
  loadAccount(refreshAccount);
  try{const [models,,profiles]=await Promise.all([rpc('model/list',{limit:50}),reloadThreadList($('#threadSearch').value,{resetScroll:false}),rpc('permissionProfile/list',{cwd:permissionProfileCwd(),limit:100}).catch(()=>({data:[]}))]);
    state.models=filterAppModels(models.data||[],{allowAll:Boolean(codexProfile)});renderModels();setPermissionProfiles(profiles.data||[]);scheduleThreadListRefresh();const rememberedThread=profileStorage.getItem(ACTIVE_THREAD_STORAGE_KEY);if(!state.active&&rememberedThread)await openThread(rememberedThread);
  }catch(e){if(!e?.silentTransportSwitch)toast(e.message);}
}
async function loadAccount(refresh=false){
  const requestId=accountRequestGate.next();
  try{const response=await fetch(profilePath(`/api/account${refresh?'?refresh=1':''}`),{cache:'no-store'}),account=await response.json();if(!response.ok)throw new Error(account.error||'Cannot load account');if(!accountRequestGate.isCurrent(requestId))return;state.account=account;renderAccount(account)}catch{if(accountRequestGate.isCurrent(requestId))renderAccount({displayName:null,avatarUrl:null,planType:null,initials:'?'})}
}
function renderAccount(account){
  state.account=account;
  const displayName=account?.displayName?.trim()||t('Settings'),initials=account?.initials?.trim()||'?',type=account?.type||'unknown',plan=account?.planType?`${account.planType.charAt(0).toUpperCase()}${account.planType.slice(1)} plan`:type==='apiKey'?t('API key mode'):type==='amazonBedrock'?'Amazon Bedrock':'';
  const profileMenuAvailable=type==='chatgpt';
  $('#accountName').textContent=displayName;$('#accountMenuName').textContent=displayName;$('#settingsAccountName').textContent=displayName;$('#accountFooterMeta').textContent='';$('#accountMenuSubtitle').textContent=plan;$('#settingsAccountMeta').textContent=plan||t('Codex account');
  $('#accountButton').setAttribute('aria-label',profileMenuAvailable?'Open profile menu':'Open settings');
  const avatarUrl=profileMenuAvailable&&typeof account?.avatarUrl==='string'&&account.avatarUrl.startsWith('/api/account/avatar')?profilePath(account.avatarUrl):'',profileAvatars=[$('#accountMenuAvatar'),$('#settingsAccountAvatar')],footerAvatar=$('#accountAvatar'),profileAvatarClass=avatar=>`account-avatar${avatar.id==='accountMenuAvatar'?' account-menu-avatar':''}`;for(const avatar of profileAvatars){avatar.dataset.imageUrl=avatarUrl;avatar.className=`${profileAvatarClass(avatar)} account-initials`;avatar.textContent=initials}
  if(profileMenuAvailable){footerAvatar.dataset.imageUrl=avatarUrl;footerAvatar.className='account-avatar account-initials';footerAvatar.textContent=initials;profileAvatars.unshift(footerAvatar)}else{footerAvatar.dataset.imageUrl='';footerAvatar.className='account-avatar account-settings-icon';footerAvatar.innerHTML=codexIcon('wrench')}
  if(avatarUrl){const image=new Image;image.alt='';image.src=cacheBustPath(avatarUrl);image.onload=()=>{for(const avatar of profileAvatars){if(avatar.dataset.imageUrl!==avatarUrl)continue;avatar.className=profileAvatarClass(avatar);avatar.replaceChildren(image.cloneNode())}};image.onerror=()=>{for(const avatar of profileAvatars){if(avatar.dataset.imageUrl!==avatarUrl)continue;avatar.className=`${profileAvatarClass(avatar)} account-initials`;avatar.textContent=initials}}}
  if(!profileMenuAvailable)toggleAccountMenu(false);
  const apiMode=!profileMenuAvailable;$('#accountProfile').hidden=apiMode;$('#accountUsage').hidden=apiMode;$('#accountLogout').hidden=apiMode;
  const accountSettingsPages=[...document.querySelectorAll('[data-settings-page="profile"],[data-settings-page="usage"]')];for(const page of accountSettingsPages)page.dataset.settingsAvailable=String(!apiMode);if(apiMode&&accountSettingsPages.some(page=>page.classList.contains('active')))setSettingsPage('general-settings');filterSettingsNavigation($('#settingsSearch')?.value||'');
  syncPermissionSettings();syncPermissionControl();
}
function toggleAccountMenu(force){const menu=$('#accountMenu'),open=force??menu.hidden;menu.hidden=!open;$('#accountButton').setAttribute('aria-expanded',String(open))}
const settingsPageAliases={general:'general-settings',account:'profile',keyboard:'keyboard-shortcuts'};
const settingsPages={
  'general-settings':{title:'General'},appearance:{title:'Appearance',rows:[['Theme','System'],['Language','System default'],['Interface scale','Default']]},agent:{title:'Configuration'},profile:{title:'Profile'},usage:{title:'Usage'},'keyboard-shortcuts':{title:'Keyboard shortcuts'},
  'plugins-settings':{title:'Plugins',rows:[['Installed plugins','None'],['Plugin sources','Not configured']]},'skills-settings':{title:'Skills',rows:[['Installed skills','Not configured']]},'browser-use':{title:'Browser',rows:[['Browser access','Not configured'],['Network access','Inherited from permissions']]},'computer-use':{title:'Computer use',rows:[['Computer use','Not configured']]},
  connections:{title:'Connections',rows:[['Connected services','None']]},'cloud-settings':{title:'Cloud preferences',rows:[['Diff view','Unified'],['Branch format','Default']]},'cloud-environments':{title:'Cloud environments',rows:[['Environments','None']]},'code-review':{title:'Code review',rows:[['Review instructions','Not configured']]},'git-settings':{title:'Git',rows:[['Git integration','System default']]},'hooks-settings':{title:'Hooks',rows:[['Configured hooks','None']]},worktrees:{title:'Worktrees',rows:[['Worktree behavior','Default']]},'data-controls':{title:'Archived chats',rows:[['Archived chats','None']]},
};
function normalizeSettingsPage(page='general-settings'){const candidate=settingsPageAliases[page]||page;return settingsPages[candidate]?candidate:'general-settings'}
function settingsRoutePage(pathname=location.pathname){const match=pathname.match(/^\/settings(?:\/([^/]+))?\/?$/);return match?normalizeSettingsPage(match[1]||'general-settings'):null}
function settingsPlaceholderRows(page){if(page==='agent')return[['Model',modelDisplay(selectedModel())],['Reasoning effort',reasoningLabel($('#effortSelect').value)],['Approval',selectedPermission().label],['Web search','Automatic']];return settingsPages[page]?.rows||[]}
function renderSettingsPlaceholder(page){const definition=settingsPages[page],title=$('#settingsPlaceholderTitle'),description=$('#settingsPlaceholderDescription'),rows=$('#settingsPlaceholderRows');title.textContent=t(definition.title);description.hidden=true;description.textContent='';rows.replaceChildren();for(const [label,value] of settingsPlaceholderRows(page)){const row=document.createElement('div');row.className='settings-row settings-readonly-row';const copy=document.createElement('span'),strong=document.createElement('strong'),status=document.createElement('span');strong.textContent=t(label);copy.append(strong);status.textContent=t(value);row.append(copy,status);rows.append(row)}}
function setSettingsPage(page='general-settings',{updateRoute=true}={}){const selected=normalizeSettingsPage(page),contentPage=['general-settings','profile','usage','keyboard-shortcuts'].includes(selected)?selected:'placeholder';for(const button of document.querySelectorAll('[data-settings-page]'))button.classList.toggle('active',button.dataset.settingsPage===selected);for(const content of document.querySelectorAll('[data-settings-content]'))content.hidden=content.dataset.settingsContent!==contentPage;if(contentPage==='placeholder')renderSettingsPlaceholder(selected);if(selected==='usage'){renderAccountUsage();if(state.connected)loadAccountUsage()}$('#settingsPageTitle').textContent=t(settingsPages[selected].title);$('#settingsContent')?.scrollTo({top:0});if(updateRoute&&settingsRoutePage())history.replaceState({...history.state,codexWebuiSettings:true},'',profilePath(`/settings/${selected}`))}
function filterSettingsNavigation(query=''){const normalized=query.trim().toLocaleLowerCase(),clear=$('#clearSettingsSearch');let visible=0;if(clear)clear.hidden=!normalized;for(const group of document.querySelectorAll('[data-settings-group]')){let groupVisible=0;for(const button of group.querySelectorAll('[data-settings-page]')){const available=button.dataset.settingsAvailable!=='false',matches=!normalized||button.textContent.toLocaleLowerCase().includes(normalized);button.hidden=!available||!matches;if(!button.hidden){groupVisible++;visible++}}group.hidden=groupVisible===0}$('#settingsNavEmpty').hidden=visible!==0}
function clearSettingsSearch(){const input=$('#settingsSearch');input.value='';filterSettingsNavigation();input.focus()}
function showSettingsMobileNavigation(){const dialog=$('#settingsDialog');dialog.dataset.mobilePage='false';requestAnimationFrame(()=>$('#settingsSearch').focus())}
function syncSettingsResponsiveLayout(){const mobile=matchMedia('(max-width:480px)').matches;if(mobile===settingsMobileLayout)return;settingsMobileLayout=mobile;const dialog=$('#settingsDialog');if(dialog.open)dialog.dataset.mobilePage=String(mobile)}
function hideSettings(){const dialog=$('#settingsDialog');if(dialog.open)dialog.close();document.body.classList.remove('settings-open')}
function closeSettings(){if(settingsRoutePage()){if(typeof history.state?.codexSettingsReturnPath==='string'){history.back();return}history.replaceState({},'',profilePath('/'));hideSettings();return}hideSettings()}
$('#closeSettingsNav').onclick=closeSettings;$('#settingsMobileBack').onclick=showSettingsMobileNavigation;for(const button of document.querySelectorAll('.settings-page .settings-mobile-back'))button.onclick=showSettingsMobileNavigation;$('#settingsSearch').oninput=event=>filterSettingsNavigation(event.currentTarget.value);$('#clearSettingsSearch').onclick=clearSettingsSearch;$('#settingsSearch').onkeydown=event=>{if(event.key==='Escape'&&event.currentTarget.value){event.preventDefault();clearSettingsSearch()}};addEventListener('resize',syncSettingsResponsiveLayout);addEventListener('popstate',()=>{const page=settingsRoutePage();if(page){showSettings(page,{updateRoute:false});return}hideSettings()});
function showSettings(page='general-settings',{updateRoute=true}={}){toggleAccountMenu(false);syncPermissionSettings();$('#settingsPermissionValue').textContent=t(selectedPermission().label);$('#settingsProjectValue').textContent=state.projectless?t('No project'):shortPath(state.active?.cwd||$('#projectPath').textContent);$('#settingsSearch').value='';filterSettingsNavigation();setSettingsPage(page,{updateRoute});const dialog=$('#settingsDialog'),mobile=matchMedia('(max-width:480px)').matches;settingsMobileLayout=mobile;dialog.dataset.mobilePage=String(mobile);if(!dialog.open)dialog.show();document.body.classList.add('settings-open');requestAnimationFrame(()=>{const target=mobile?$('#settingsSearch'):document.querySelector('.settings-nav-back');target?.focus()})}
function openSettings(page='general-settings'){const selected=normalizeSettingsPage(page),current=settingsRoutePage();if(!current){history.pushState({codexWebuiSettings:true,codexSettingsReturnPath:location.pathname+location.search+location.hash},'',profilePath(`/settings/${selected}`))}else if(current!==selected){history.replaceState({...history.state,codexWebuiSettings:true},'',profilePath(`/settings/${selected}`))}showSettings(selected,{updateRoute:false})}
function usageWindowLabel(window,index){const minutes=Number(window?.windowDurationMins);if(minutes===300)return t('5-hour limit');if(minutes===10080)return t('Weekly limit');return t(index===0?'Primary limit':'Secondary limit')}
function usageResetLabel(resetsAt){const timestamp=Number(resetsAt);if(!Number.isFinite(timestamp)||timestamp<=0)return'';const value=new Date(timestamp*1000).toLocaleString(i18n.locale==='zh-CN'?'zh-CN':undefined,{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'});return`${t('Resets')} ${value}`}
function usageSnapshots(payload){const snapshots=Object.values(payload?.rateLimitsByLimitId||{}).filter(Boolean);return snapshots.length?snapshots:payload?.rateLimits?[payload.rateLimits]:[]}
function renderAccountUsage(payload=state.accountUsage){
  const content=$('#settingsUsageContent');if(!content)return;content.replaceChildren();
  if(!payload){const stateNode=document.createElement('div');stateNode.className='settings-usage-state';stateNode.textContent=t('Loading usage…');content.append(stateNode);return}
  const snapshots=usageSnapshots(payload),showGroupTitles=snapshots.length>1;let rendered=false;
  for(const snapshot of snapshots){const windows=[snapshot.primary,snapshot.secondary],hasCredits=snapshot.credits?.hasCredits;if(!windows.some(Boolean)&&!hasCredits)continue;rendered=true;const group=document.createElement('section');group.className='settings-usage-group';const groupName=snapshot.limitName||snapshot.limitId;if(showGroupTitles&&groupName){const title=document.createElement('h2');title.textContent=groupName;group.append(title)}const list=document.createElement('div');list.className='settings-usage-list';windows.forEach((window,index)=>{if(!window)return;const used=Math.min(100,Math.max(0,Number(window.usedPercent)||0)),card=document.createElement('div');card.className='settings-usage-card';const header=document.createElement('div');header.className='settings-usage-head';const label=document.createElement('strong'),percent=document.createElement('span');label.textContent=usageWindowLabel(window,index);percent.textContent=t('{percent}% used',{percent:Math.round(used)});header.append(label,percent);const track=document.createElement('div');track.className='settings-usage-track';track.setAttribute('role','progressbar');track.setAttribute('aria-label',label.textContent);track.setAttribute('aria-valuemin','0');track.setAttribute('aria-valuemax','100');track.setAttribute('aria-valuenow',String(Math.round(used)));const fill=document.createElement('span');fill.className='settings-usage-fill';fill.style.width=`${used}%`;track.append(fill);card.append(header,track);const reset=usageResetLabel(window.resetsAt);if(reset){const detail=document.createElement('small');detail.textContent=reset;card.append(detail)}list.append(card)});if(hasCredits){const credits=document.createElement('div');credits.className='settings-usage-card settings-usage-credits';const label=document.createElement('strong'),value=document.createElement('span');label.textContent=t('Credits');value.textContent=snapshot.credits.unlimited?t('Unlimited'):(snapshot.credits.balance??t('Unavailable'));credits.append(label,value);list.append(credits)}group.append(list);content.append(group)}
  if(!rendered){const stateNode=document.createElement('div');stateNode.className='settings-usage-state';stateNode.textContent=t('Usage information is unavailable.');content.append(stateNode)}
}
async function loadAccountUsage(){
  if(!state.connected)return;const requestId=accountUsageRequestGate.next();state.accountUsage=null;renderAccountUsage();
  try{const usage=await rpc('account/rateLimits/read');if(!accountUsageRequestGate.isCurrent(requestId))return;state.accountUsage=usage;renderAccountUsage()}
  catch(error){if(!accountUsageRequestGate.isCurrent(requestId)||error?.silentTransportSwitch)return;state.accountUsage={};renderAccountUsage()}
}
const reasoningLabels={none:'None',minimal:'Minimal',low:'Low',medium:'Medium',high:'High',xhigh:'Extra High',max:'Max',ultra:'Ultra'};
function reasoningLabel(value){return t(reasoningLabels[value]||String(value||'Medium'))}
function modelDisplay(model,stripPrefix=false){const value=String(model?.displayName||model?.model||state.selectedModel||'Select model').trim();if(!stripPrefix)return value;return value.replace(/^GPT-/i,'').trim()||value}
function selectedModel(){return state.models.find(x=>x.model===state.selectedModel)}
function renderModels(){
  const saved=profileStorage.getItem('codex-webui-model'),selection=selectModelState(state.models,saved);state.selectedModel=selection.model;
  updateEfforts(selection.effort);syncModelLabel();renderModelMenuMain();
}
function chooseModel(model,keepOpen=false){const previous=$('#effortSelect').value;state.selectedModel=model;profileStorage.setItem('codex-webui-model',model);updateEfforts(previous);syncModelLabel();if(keepOpen)renderModelMenuMain();else closeModelMenu();toast(`Model: ${modelDisplay(selectedModel())}`)}
function syncModelLabel(){const model=selectedModel();$('#modelLabel').textContent=modelDisplay(model,true);$('#effortLabel').textContent=reasoningLabel($('#effortSelect').value)}
function updateEfforts(preferred){
  const model=selectedModel(),effort=$('#effortSelect');effort.innerHTML='';
  const supported=model?.supportedReasoningEfforts||[{reasoningEffort:'medium'}],values=supported.map(item=>item.reasoningEffort).filter(Boolean),saved=profileStorage.getItem(`codex-webui-effort:${state.selectedModel}`),selected=[saved,preferred,model?.defaultReasoningEffort,values[0],'medium'].find(value=>values.includes(value))||'medium';
  for(const value of values.length?values:['medium']){const option=document.createElement('option');option.value=value;option.textContent=value;option.selected=value===selected;effort.append(option)}
  $('#effortLabel').textContent=reasoningLabel(effort.value);
}
function contextUsageValue(tokenUsage){const contextWindow=Number(tokenUsage?.modelContextWindow),totalTokens=Number(tokenUsage?.last?.totalTokens);if(!Number.isFinite(contextWindow)||contextWindow<=0||!Number.isFinite(totalTokens)||totalTokens<0)return null;const usedTokens=Math.min(totalTokens,contextWindow),percent=usedTokens/contextWindow*100;return Number.isFinite(percent)?{percent,usedTokens,contextWindow,remainingTokens:Math.max(contextWindow-usedTokens,0)}:null}
function renderContextUsage(){const indicator=$('#contextUsage'),usage=state.active?.id?contextUsageValue(state.tokenUsage.get(state.active.id)):null;if(!indicator)return;if(!usage){indicator.hidden=true;indicator.removeAttribute('data-tooltip');return}const percent=Math.max(0,Math.min(usage.percent,100)),rounded=Math.round(percent),remaining=Math.max(0,100-rounded),usedThousands=Math.round(usage.usedTokens/1000),windowThousands=Math.round(usage.contextWindow/1000),status=rounded>=50?`${rounded}% full`:`${rounded}% used (${remaining}% left)`;indicator.hidden=false;indicator.style.setProperty('--context-percent',String(percent));indicator.setAttribute('aria-label',`Context usage: ${rounded}%`);indicator.dataset.tooltip=`Context window:\n${status}\n${usedThousands}k / ${windowThousands}k tokens used`}
function menuTitle(text,back=false){return `<div class="model-menu-title-row">${back?`<button type="button" class="model-menu-back" id="modelMenuBack" aria-label="Back">${codexIcon('chevronLeft')}</button>`:''}<div class="model-menu-title">${escapeHtml(text)}</div></div>`}
function renderModelMenuMain(){const menu=$('#modelMenu'),model=selectedModel(),effort=$('#effortSelect');menu.innerHTML=`<div class="model-menu-view model-menu-view-main">${menuTitle('Reasoning')}<div class="model-menu-list" data-model-menu-efforts></div><div class="model-menu-separator"></div><button type="button" class="model-submenu-button" id="modelSubmenuButton"><span>Model</span><span class="model-submenu-value">${escapeHtml(modelDisplay(model))}</span>${codexIcon('chevronRight')}</button></div>`;const list=menu.querySelector('[data-model-menu-efforts]');for(const option of effort.options){const button=document.createElement('button');button.type='button';button.className='model-effort-row';button.dataset.value=option.value;button.setAttribute('aria-checked',String(option.selected));button.innerHTML=`<span>${escapeHtml(reasoningLabel(option.value))}</span><span class="model-check">${option.selected?codexIcon('check'):''}</span>`;button.onclick=()=>chooseEffort(option.value);list.append(button)}menu.querySelector('#modelSubmenuButton').onclick=renderModelSubmenu}
function renderModelSubmenu(){const menu=$('#modelMenu');menu.innerHTML=`<div class="model-menu-view model-menu-view-models">${menuTitle('Model',true)}<div class="model-menu-list model-list"></div></div>`;menu.querySelector('#modelMenuBack').onclick=renderModelMenuMain;const list=menu.querySelector('.model-list');for(const model of state.models){const button=document.createElement('button');button.type='button';button.className='model-option';button.role='menuitemradio';button.dataset.model=model.model;button.setAttribute('aria-checked',String(model.model===state.selectedModel));button.innerHTML=`<span class="model-option-copy"><strong>${escapeHtml(modelDisplay(model))}</strong>${model.description?`<small>${escapeHtml(model.description)}</small>`:''}</span><span class="model-check">${model.model===state.selectedModel?codexIcon('check'):''}</span>`;button.onclick=()=>chooseModel(model.model);list.append(button)}}
function chooseEffort(value){const effort=$('#effortSelect');if(![...effort.options].some(option=>option.value===value))return;effort.value=value;$('#effortLabel').textContent=reasoningLabel(value);profileStorage.setItem(`codex-webui-effort:${state.selectedModel}`,value);closeModelMenu();toast(`Reasoning: ${reasoningLabel(value)}`)}
function modelRequestPolicy(includeEffort=false){const model=state.selectedModel,effort=$('#effortSelect').value;if(!codexProfile)return includeEffort?{model,effort}:{model};const modelSaved=profileStorage.getItem('codex-webui-model')!==null,effortSaved=profileStorage.getItem(`codex-webui-effort:${model}`)!==null;return{...(modelSaved?{model}:{}),...(includeEffort&&effortSaved?{effort}:{})}}
function openModelMenu(view='main'){if(view==='models')renderModelSubmenu();else renderModelMenuMain();$('#modelMenu').hidden=false;$('#modelButton').setAttribute('aria-expanded','true')}
function toggleModelMenu(){const menu=$('#modelMenu');if(menu.hidden)openModelMenu();else closeModelMenu()}
function closeModelMenu(){const menu=$('#modelMenu');menu.hidden=true;$('#modelButton').setAttribute('aria-expanded','false')}
const permissionModes={
  default:{kind:'legacy',label:'Ask for approval',description:'Always ask for permission before editing external files or using the internet',icon:'shield',approvalPolicy:'on-request',approvalsReviewer:'user',sandbox:'workspace-write'},
  'guardian-approvals':{kind:'legacy',label:'Approve for me',description:'Only ask for actions detected as potentially unsafe',icon:'shield',approvalPolicy:'on-request',approvalsReviewer:'auto_review',sandbox:'workspace-write'},
  'full-access':{kind:'legacy',label:'Full access',description:'Unrestricted access to the internet and any file on your computer',icon:'terminal',approvalPolicy:'never',approvalsReviewer:'user',sandbox:'danger-full-access'},
};
const PERMISSION_PROFILE_PREFIX='profile:';
const RESERVED_PERMISSION_PROFILE_IDS=new Set(['default','guardian-approvals','full-access','custom',PROFILE_DEFAULT_PERMISSION_MODE]);
function permissionProfileCwd(){if(state.projectless)return null;const path=state.active?.cwd||state.workspaceContext?.cwd||profileStorage.getItem('codex-webui-project')||state.config.defaultCwd||null;return typeof path==='string'&&path.startsWith('~')?state.config.home+path.slice(1):path}
function permissionProfileId(mode=state.permissionMode){return String(mode||'').startsWith(PERMISSION_PROFILE_PREFIX)?String(mode).slice(PERMISSION_PROFILE_PREFIX.length):null}
function autoReviewSupported(){return state.account?.type==='chatgpt'}
function permissionModeDefinition(mode=state.permissionMode){if(mode===PROFILE_DEFAULT_PERMISSION_MODE&&codexProfile)return{kind:'codex-profile',mode,label:`Profile: ${codexProfile}`,optionLabel:'Profile defaults',description:`Use permissions from ${codexProfile}.config.toml`,icon:'file'};if(permissionModes[mode])return{mode,...permissionModes[mode]};const profileId=permissionProfileId(mode),profile=profileId&&state.permissionProfiles.find(item=>item.id===profileId);return profile?{kind:'profile',mode,profileId,label:profile.id,description:profile.description||'Custom permission profile',icon:'file',allowed:profile.allowed!==false}:null}
function permissionModeAvailable(mode=state.permissionMode){const selected=permissionModeDefinition(mode);if(!selected||selected.allowed===false)return false;if(mode==='guardian-approvals')return autoReviewSupported();if(mode==='full-access')return state.permissionVisibility.fullAccess;return true}
function normalizePermissionMode(){if(permissionModeAvailable())return;state.permissionMode=codexProfile?PROFILE_DEFAULT_PERMISSION_MODE:'default';if(codexProfile)profileStorage.removeItem('codex-webui-permission-mode');else profileStorage.setItem('codex-webui-permission-mode','default')}
function selectedPermission(){normalizePermissionMode();return permissionModeDefinition()||{mode:'default',...permissionModes.default}}
function setPermissionProfiles(profiles=[]){const seen=new Set;state.permissionProfiles=(Array.isArray(profiles)?profiles:[]).flatMap(profile=>{if(!profile||typeof profile.id!=='string')return[];const id=profile.id.trim(),key=id.toLocaleLowerCase();if(!id||id.startsWith(':')||RESERVED_PERMISSION_PROFILE_IDS.has(key)||seen.has(key))return[];seen.add(key);return[{id,description:typeof profile.description==='string'?profile.description:'',allowed:profile.allowed!==false}]});normalizePermissionMode();syncPermissionControl()}
async function loadPermissionProfiles(){if(!state.connected)return;const requestId=permissionProfileRequestGate.next();try{const result=await rpc('permissionProfile/list',{cwd:permissionProfileCwd(),limit:100});if(permissionProfileRequestGate.isCurrent(requestId))setPermissionProfiles(result.data||[])}catch{if(permissionProfileRequestGate.isCurrent(requestId))setPermissionProfiles([])}}
function permissionThreadPolicy(){const selected=selectedPermission();if(selected.kind==='codex-profile')return{};if(selected.kind==='profile')return{permissions:selected.profileId};return{approvalPolicy:selected.approvalPolicy,approvalsReviewer:selected.approvalsReviewer,sandbox:selected.sandbox}}
function permissionTurnPolicy(cwd){const selected=selectedPermission();if(selected.kind==='codex-profile')return{};if(selected.kind==='profile')return{permissions:selected.profileId,approvalPolicy:null,approvalsReviewer:null};const sandboxPolicy=selected.sandbox==='danger-full-access'?{type:'dangerFullAccess'}:{type:'workspaceWrite',writableRoots:cwd?[cwd]:[],networkAccess:false,excludeTmpdirEnvVar:false,excludeSlashTmp:false};return{permissions:null,approvalPolicy:selected.approvalPolicy,approvalsReviewer:selected.approvalsReviewer,sandboxPolicy}}
function renderPermissionMenu(){const list=$('#permissionOptions');if(!list)return;list.innerHTML='';const modes=codexProfile?[PROFILE_DEFAULT_PERMISSION_MODE,'default']:['default'];if(autoReviewSupported())modes.push('guardian-approvals');if(state.permissionVisibility.fullAccess)modes.push('full-access');for(const profile of state.permissionProfiles)modes.push(`${PERMISSION_PROFILE_PREFIX}${profile.id}`);for(const mode of modes){const option=permissionModeDefinition(mode);if(!option)continue;const checked=mode===state.permissionMode,button=document.createElement('button');button.type='button';button.className='permission-option';button.dataset.permissionMode=mode;button.role='menuitemradio';button.disabled=option.allowed===false;button.setAttribute('aria-checked',String(checked));const description=option.allowed===false?'Not allowed by managed settings':option.description;button.innerHTML=`<span class="permission-option-icon">${codexIcon(option.icon)}</span><span class="permission-option-copy"><strong>${escapeHtml(option.optionLabel||option.label)}</strong><small>${escapeHtml(description)}</small></span><span class="permission-option-check">${checked?codexIcon('check'):''}</span>`;button.onclick=()=>choosePermissionMode(mode);list.append(button)}}
function syncPermissionSettings(){const autoRow=$('#settingsAutoReviewRow'),autoToggle=$('#settingsAutoReviewToggle'),fullToggle=$('#settingsFullAccessToggle');if(autoRow)autoRow.hidden=true;if(autoToggle)autoToggle.checked=autoReviewSupported();if(fullToggle)fullToggle.checked=state.permissionVisibility.fullAccess}
function syncPermissionControl(){normalizePermissionMode();const selected=selectedPermission();$('#modeButton .control-label').textContent=t(state.planMode?'Plan mode':selected.label);$('#modeButton').classList.toggle('active',state.planMode||state.permissionMode!=='default');if($('#settingsPermissionValue'))$('#settingsPermissionValue').textContent=t(selected.label);syncPermissionSettings();renderPermissionMenu()}
function setPermissionMode(mode){if(!permissionModeAvailable(mode))return;const selected=permissionModeDefinition(mode);state.permissionMode=mode;if(mode===PROFILE_DEFAULT_PERMISSION_MODE)profileStorage.removeItem('codex-webui-permission-mode');else profileStorage.setItem('codex-webui-permission-mode',mode);syncPermissionControl();closePermissionMenu();toast(selected.label)}
function setPermissionVisibility(kind,enabled){state.permissionVisibility[kind]=Boolean(enabled);profileStorage.setItem(kind==='autoReview'?'codex-webui-permission-auto-review':'codex-webui-permission-full-access',String(Boolean(enabled)));normalizePermissionMode();syncPermissionControl()}
function openPermissionMenu(){closeModelMenu();syncPermissionControl();$('#permissionMenu').hidden=false;$('#modeButton').setAttribute('aria-expanded','true')}
function closePermissionMenu(){const menu=$('#permissionMenu');menu.hidden=true;$('#modeButton').setAttribute('aria-expanded','false')}
function togglePermissionMenu(){if($('#permissionMenu').hidden)openPermissionMenu();else closePermissionMenu()}
function choosePermissionMode(mode){closePermissionMenu();if(mode==='full-access'&&state.permissionMode!=='full-access'){pendingFullAccessAction='select';const dialog=$('#fullAccessDialog');if(!dialog.open)dialog.showModal();return}setPermissionMode(mode)}
async function loadFolders(path=folderBrowse.path){const list=$('#folderList');list.innerHTML='<div class="list-state">Loading folders…</div>';try{const response=await fetch(`/api/folders?path=${encodeURIComponent(path)}`),data=await response.json();if(!response.ok)throw new Error(data.error||'Cannot browse folder');folderBrowse={path:data.path,parent:data.parent,selected:data.path};$('#folderPathInput').value=data.path;$('#folderSelection').textContent=data.path;$('#folderConfirm').disabled=false;$('#folderUp').disabled=!data.parent;list.innerHTML='';for(const folder of data.folders){const b=document.createElement('button');b.type='button';b.className='folder-item';b.innerHTML=`${icons.file}<span>${escapeHtml(folder.name)}</span>`;b.ondblclick=()=>loadFolders(folder.path);b.onclick=()=>{folderBrowse.selected=folder.path;$('#folderSelection').textContent=folder.path;$('#folderConfirm').disabled=false;list.querySelectorAll('.folder-item').forEach(x=>x.classList.remove('selected'));b.classList.add('selected')};list.append(b)}if(!data.folders.length)list.innerHTML='<div class="list-state">No subfolders</div>'}catch(e){list.innerHTML=`<div class="list-state">${escapeHtml(e.message)}</div>`}}
function openFolderPicker(){const dialog=$('#folderDialog');folderBrowse.selected=null;dialog.showModal();loadFolders(state.projectless?(state.config.defaultCwd||'~/projects'):($('#projectPath').textContent||'~/projects'));$('#projectlessOption').classList.toggle('selected',state.projectless)}
async function syncWorkspaceContext(path){const requestId=workspaceContextRequestGate.next();try{const response=await fetch(`/api/workspace/context?cwd=${encodeURIComponent(path)}`,{cache:'no-store'}),context=await response.json();if(!response.ok)throw new Error(context.error||'Workspace context unavailable');if(!workspaceContextRequestGate.isCurrent(requestId)||state.projectless)return;state.workspaceContext=context;if(!state.active)showEmpty()}catch{if(workspaceContextRequestGate.isCurrent(requestId)&&!state.projectless){state.workspaceContext={cwd:path,project:path.split('/').filter(Boolean).at(-1)||path,environment:'Local',branch:'No branch'};if(!state.active)showEmpty()}}}
function syncProjectControl(){const button=$('#composerProjectButton'),label=$('#composerProjectLabel');button.hidden=Boolean(state.active);label.textContent=state.projectless?'Tasks':($('#projectName').textContent||'Project')}
function refreshComposerPlaceholder(){const followUpType=state.active?(state.active.source==='cloud'?'cloud':'local'):undefined;$('#prompt').placeholder=resolveComposerPlaceholder({followUpType,composerMode:state.composerMode,cloudStartingState:state.cloudStartingState,isBackgroundSubagentsPanelVisible:state.backgroundAgentsVisible,isGoalModeActive:state.goalMode,isPlanModeActive:state.planMode,placeholderText:state.placeholderText,isHome:!state.active})}
function setWorkspace(path){const name=path.split('/').filter(Boolean).at(-1)||path,resolved=path.replace(/^~/,state.config.home);workspaceContextRequestGate.next();state.projectless=false;state.workspaceContext={cwd:resolved,project:name,environment:'Local',branch:null};$('#projectPath').textContent=shortPath(path);$('#projectName').textContent=name;profileStorage.setItem('codex-webui-project',path);syncProjectControl();if(!state.active)showEmpty();if(!$('#summaryPanel').hidden)syncSummaryPanel();syncWorkspaceContext(resolved);if(state.connected)loadPermissionProfiles()}
function setProjectless(){workspaceContextRequestGate.next();state.projectless=true;state.workspaceContext=null;$('#projectPath').textContent='~';$('#projectName').textContent=t('Tasks');profileStorage.setItem('codex-webui-project','~');syncProjectControl();if(!state.active){$('#threadPath').textContent='';showEmpty()}if(!$('#summaryPanel').hidden)syncSummaryPanel();if(state.connected)loadPermissionProfiles()}
function resetReviewState(){state.turnDiffs.clear();state.activeReview=null;reviewPatchState='undo';$('#reviewTab').hidden=true;if(!$('#reviewPanelContent').hidden)setSidePanelView('launcher','New tab');renderChanges()}
function clearConversationRuntime(){for(const animation of state.motion.values())animation?.destroy?.();queueSyncGeneration++;queueStartInFlight=null;state.items.clear();state.pendingMessages.clear();state.turns.clear();state.activities.clear();state.activityItems.clear();state.reasoningGroups.clear();state.sideTasks.clear();state.dividers.clear();state.motion.clear();state.requestCards.clear();renderSideTasks()}
function rememberActiveThread(id){if(id)profileStorage.setItem(ACTIVE_THREAD_STORAGE_KEY,String(id));else profileStorage.removeItem(ACTIVE_THREAD_STORAGE_KEY)}
function startNewTask(){conversationRequestGate.next();resetActiveThreadSync();setActiveTurnId('');rememberActiveThread(null);state.active=null;state.composerMentions=[];state.history=null;state.followConversationOutput=true;conversationLastScrollTop=0;clearConversationRuntime();state.changes.clear();resetReviewState();closeComposerAutocomplete();$('#threadTitle').textContent=t('New task');$('#threadPath').textContent=state.projectless?'':$('#projectPath').textContent;$('#prompt').value='';setPlanMode(false);syncProjectControl();renderContextTray();renderContextUsage();resizePrompt();if(!$('#summaryPanel').hidden)syncSummaryPanel();showEmpty();renderThreads();$('#prompt').focus()}
function useSelectedFolder(){if(!folderBrowse.selected)return;setWorkspace(folderBrowse.selected);$('#folderDialog').close();startNewTask()}
function useProjectless(){setProjectless();$('#folderDialog').close();startNewTask()}
function titleOf(t){return (t.name||t.preview||'Untitled task').replace(/\s+/g,' ').trim().slice(0,110)}
function shortPath(path=''){const home=state.config.home;return home&&path.startsWith(home)?'~'+path.slice(home.length):path}
function sidebarProjectKey(thread={}){return thread.projectless||!thread.cwd?'__tasks__':String(thread.cwd).replace(/\/+$/,'')}
function sidebarProjectName(key){if(key==='__tasks__')return'Tasks';if(key===state.config.home)return'Home';return key.split('/').filter(Boolean).at(-1)||key}
function currentSidebarProjectKey(){if(state.projectless)return'__tasks__';return String(state.active?.cwd||state.workspaceContext?.cwd||$('#projectPath').textContent||'').replace(/^~/,state.config.home).replace(/\/+$/,'')}
function saveSidebarProjectExpansion(){profileStorage.setItem(SIDEBAR_PROJECT_EXPANSION_KEY,JSON.stringify(sidebarProjectExpansion))}
function closeThreadActionMenu(){const menu=$('#threadActionMenu');if(threadActionAnchor)threadActionAnchor.setAttribute('aria-expanded','false');menu.hidden=true;threadActionTarget=null;threadActionAnchor=null}
function positionThreadActionMenu(anchor){const menu=$('#threadActionMenu'),anchorRect=anchor.getBoundingClientRect(),gap=4,padding=8;menu.hidden=false;const menuRect=menu.getBoundingClientRect(),left=Math.min(innerWidth-menuRect.width-padding,Math.max(padding,anchorRect.right-menuRect.width));let top=anchorRect.bottom+gap;if(top+menuRect.height>innerHeight-padding)top=Math.max(padding,anchorRect.top-menuRect.height-gap);menu.style.left=`${Math.round(left)}px`;menu.style.top=`${Math.round(top)}px`}
function toggleThreadActionMenu(thread,anchor){if(threadActionTarget?.id===thread.id&&!$('#threadActionMenu').hidden){closeThreadActionMenu();return}closeThreadActionMenu();threadActionTarget=thread;threadActionAnchor=anchor;anchor.setAttribute('aria-expanded','true');positionThreadActionMenu(anchor);$('#renameThreadAction').focus()}
function cancelThreadRename(){if(renamingThreadSaving)return;renamingThreadId=null;renamingThreadDraft='';renderThreads()}
function threadRenameForm(thread){
  const form=document.createElement('form');form.className='thread-rename-form';form.dataset.threadRename=thread.id;form.setAttribute('aria-busy',String(renamingThreadSaving));form.innerHTML=`<input class="thread-rename-input" aria-label="${escapeHtml(t('Rename chat'))}" maxlength="110"><button type="submit" title="${escapeHtml(t('Save'))}" aria-label="${escapeHtml(t('Save'))}">${codexIcon('check')}</button><button type="button" class="thread-rename-cancel" title="${escapeHtml(t('Cancel'))}" aria-label="${escapeHtml(t('Cancel'))}">${codexIcon('x')}</button>`;
  const input=form.querySelector('input'),save=form.querySelector('button[type="submit"]');input.value=renamingThreadDraft;input.disabled=renamingThreadSaving;save.disabled=renamingThreadSaving||!renamingThreadDraft.trim();form.querySelector('.thread-rename-cancel').disabled=renamingThreadSaving;input.oninput=event=>{renamingThreadDraft=event.currentTarget.value;save.disabled=!renamingThreadDraft.trim()};input.onkeydown=event=>{if(event.key==='Escape'){event.preventDefault();event.stopPropagation();cancelThreadRename()}};form.querySelector('.thread-rename-cancel').onclick=cancelThreadRename;form.onsubmit=event=>submitThreadRename(event,thread.id);requestAnimationFrame(()=>{if(renamingThreadId===thread.id&&!renamingThreadSaving&&input.isConnected){input.focus();input.select()}});return form;
}
function beginThreadRename(thread){closeThreadActionMenu();renamingThreadId=thread.id;renamingThreadDraft=thread.name||titleOf(thread);renamingThreadSaving=false;renderThreads()}
async function submitThreadRename(event,threadId){
  event.preventDefault();if(renamingThreadSaving||renamingThreadId!==threadId)return;const name=renamingThreadDraft.trim();if(!name){toast(t('Chat name cannot be empty'));return}renamingThreadSaving=true;renderThreads();
  try{await rpc('thread/name/set',{threadId,name});const thread=state.threads.find(item=>item.id===threadId);if(thread)thread.name=name;if(state.active?.id===threadId)state.active.name=name;renamingThreadId=null;renamingThreadDraft='';toast(t('Chat renamed'));renderThreads();renderHeader()}
  catch(error){if(!error?.silentTransportSwitch)toast(error?.message||t('Could not rename this chat'),4200)}
  finally{if(renamingThreadId===threadId){renamingThreadSaving=false;renderThreads()}else renamingThreadSaving=false}
}
function openThreadDeleteDialog(thread){const returnFocus=threadActionAnchor;closeThreadActionMenu();pendingDeleteThread={id:thread.id,title:titleOf(thread),returnFocus};$('#threadDeleteDescription').textContent=t('This will permanently delete “{title}”.',{title:pendingDeleteThread.title});const dialog=$('#threadDeleteDialog');if(!dialog.open)dialog.showModal();$('#confirmThreadDelete').focus()}
function removeThreadFromState(threadId){state.threads=state.threads.filter(thread=>thread.id!==threadId);state.tokenUsage.delete(threadId);if(profileStorage.getItem(ACTIVE_THREAD_STORAGE_KEY)===threadId)rememberActiveThread(null);if(state.active?.id===threadId)startNewTask();else renderThreads()}
async function confirmThreadDelete(){
  const target=pendingDeleteThread;if(!target)return;const button=$('#confirmThreadDelete');button.disabled=true;button.setAttribute('aria-busy','true');
  try{await rpc('thread/delete',{threadId:target.id});removeThreadFromState(target.id);if($('#threadDeleteDialog').open)$('#threadDeleteDialog').close();pendingDeleteThread=null;toast(t('Chat deleted'))}
  catch(error){if(!error?.silentTransportSwitch)toast(error?.message||t('Could not delete this chat'),4200)}
  finally{button.disabled=false;button.removeAttribute('aria-busy')}
}
function threadListParams(cursor=undefined){const params={limit:THREAD_PAGE_SIZE,sortKey:'recency_at',sortDirection:'desc'};if(cursor)params.cursor=cursor;if(threadListQuery)params.searchTerm=threadListQuery;return params}
async function loadThreadFirstPage(generation,resetScroll){
  try{const result=await rpc('thread/list',threadListParams());if(generation!==threadListGeneration)return false;threadListCursor=result.nextCursor||null;threadListPages=1;threadListError='';applyThreadSummaries(result.data||[],'replace');if(resetScroll)document.querySelector('.sidebar-scroll').scrollTop=0;return true}
  catch{if(generation===threadListGeneration)threadListError=t('Could not load chats');return false}
  finally{if(generation===threadListGeneration){threadListLoading=false;renderThreads()}}
}
function reloadThreadList(query='',{resetScroll=false}={}){clearTimeout(threadSearchTimer);threadListQuery=String(query||'').trim();threadListCursor=null;threadListPages=0;threadListError='';threadListLoading=true;const generation=++threadListGeneration;renderThreads();return loadThreadFirstPage(generation,resetScroll)}
function handleThreadSearchInput(){
  clearTimeout(threadSearchTimer);threadListQuery=$('#threadSearch').value.trim();threadListCursor=null;threadListPages=0;threadListError='';threadListLoading=true;const generation=++threadListGeneration;renderThreads();threadSearchTimer=setTimeout(()=>{void loadThreadFirstPage(generation,true)},THREAD_SEARCH_DEBOUNCE_MS);
}
async function loadMoreThreads(){
  if(threadListLoading||!threadListCursor)return;const generation=threadListGeneration,cursor=threadListCursor;threadListLoading=true;threadListError='';renderThreads();
  try{const result=await rpc('thread/list',threadListParams(cursor));if(generation!==threadListGeneration||cursor!==threadListCursor)return;threadListCursor=result.nextCursor||null;threadListPages+=1;applyThreadSummaries(result.data||[],'append')}
  catch{if(generation===threadListGeneration)threadListError=t('Could not load more chats')}
  finally{if(generation===threadListGeneration){threadListLoading=false;renderThreads()}}
}
function handleThreadListScroll(){closeThreadActionMenu();const scroll=$('.sidebar-scroll');if(!threadListLoading&&!threadListError&&threadListCursor&&scroll.scrollHeight-scroll.scrollTop-scroll.clientHeight<120)void loadMoreThreads()}
function renderThreads(){
  closeThreadActionMenu();const list=$('#threadList'),q=$('#threadSearch').value.trim().toLowerCase(),groups=new Map;list.innerHTML='';
  if(renamingThreadId&&!state.threads.some(thread=>thread.id===renamingThreadId)){renamingThreadId=null;renamingThreadDraft='';renamingThreadSaving=false}
  for(const thread of state.threads){if(q&&!titleOf(thread).toLowerCase().includes(q)&&!thread.cwd?.toLowerCase().includes(q))continue;const key=sidebarProjectKey(thread),group=groups.get(key)||{key,threads:[],recency:0};group.threads.push(thread);group.recency=Math.max(group.recency,Number(thread.recencyAt||thread.updatedAt)||0);groups.set(key,group)}
  const currentKey=currentSidebarProjectKey(),ordered=[...groups.values()].sort((a,b)=>(a.key===currentKey?-1:b.key===currentKey?1:b.recency-a.recency));
  for(const group of ordered){const containsActive=group.threads.some(thread=>thread.id===state.active?.id),expanded=Boolean(q)||(Object.hasOwn(sidebarProjectExpansion,group.key)?sidebarProjectExpansion[group.key]:containsActive||group.key===currentKey),section=document.createElement('section');section.className='sidebar-project-group';section.dataset.project=group.key;const heading=document.createElement('button');heading.type='button';heading.className='sidebar-project-row';heading.setAttribute('aria-expanded',String(expanded));heading.title=group.key==='__tasks__'?'Tasks':shortPath(group.key);heading.innerHTML=`${codexIcon(group.key==='__tasks__'?'messageSquare':'folderOpen')}<span>${escapeHtml(sidebarProjectName(group.key))}</span>${codexIcon('chevronRight','sidebar-project-chevron')}`;section.append(heading);const threads=document.createElement('div');threads.className='sidebar-project-threads'+(expanded?' expanded':'');threads.setAttribute('aria-hidden',String(!expanded));threads.style.setProperty('--sidebar-thread-count',String(group.threads.length));heading.onclick=()=>{const next=heading.getAttribute('aria-expanded')!=='true';sidebarProjectExpansion[group.key]=next;saveSidebarProjectExpansion();heading.setAttribute('aria-expanded',String(next));threads.setAttribute('aria-hidden',String(!next));threads.classList.toggle('expanded',next)};for(const thread of group.threads){const row=document.createElement('div');row.className='thread-item'+(state.active?.id===thread.id?' active':'');row.dataset.id=thread.id;if(thread.id===renamingThreadId)row.append(threadRenameForm(thread));else{const open=document.createElement('button');open.type='button';open.className='thread-open';open.title=[titleOf(thread),shortPath(thread.cwd)].filter(Boolean).join(' — ');open.innerHTML=`<span class="thread-name">${escapeHtml(titleOf(thread))}</span><span class="thread-meta"><time>${formatAge(thread.recencyAt||thread.updatedAt)}</time></span>`;open.onclick=()=>{if(mobileSidebarEnabled())setSidebarOpen(false);openThread(thread.id)};const more=document.createElement('button');more.type='button';more.className='thread-more';more.title=t('Chat options');more.setAttribute('aria-label',t('Chat options'));more.setAttribute('aria-haspopup','menu');more.setAttribute('aria-controls','threadActionMenu');more.setAttribute('aria-expanded','false');more.innerHTML=codexIcon('ellipsis');more.onclick=event=>{event.stopPropagation();toggleThreadActionMenu(thread,more)};row.append(open,more)}threads.append(row)}section.append(threads);list.append(section)}
  if(!ordered.length){const empty=document.createElement('div');empty.className='list-state';empty.textContent=!state.connected?t(state.recovering?'Reconnecting to Codex…':'Connecting to Codex…'):threadListLoading?t(q?'Searching chats…':'Loading chats…'):(threadListError||t('No matching tasks'));list.append(empty)}
  else if(threadListLoading){const loading=document.createElement('div');loading.className='thread-list-progress';loading.textContent=t('Loading more chats…');list.append(loading)}
  if(ordered.length&&!threadListLoading&&threadListError){const error=document.createElement('div');error.className='thread-list-progress error';error.textContent=threadListError;list.append(error)}
  if(state.connected&&!threadListLoading&&(threadListCursor||threadListError)){const more=document.createElement('button');more.type='button';more.className='thread-load-more';more.textContent=t(threadListError?'Try again':'Load more');more.onclick=()=>void(threadListError&&threadListPages===0?reloadThreadList(threadListQuery):loadMoreThreads());list.append(more)}
}
function createConversationHistory(threadId,initialCursor=null){
  return {threadId,initialCursor,cursor:null,initialized:false,metadataLoaded:false,loading:false,loadingAll:false,error:''};
}
function activateConversation(thread,history){
  resetActiveThreadSync();setActiveTurnId('');state.active={...thread,turns:[]};state.history=history;
  rememberActiveThread(thread.id);state.composerMentions=[];state.followConversationOutput=true;conversationLastScrollTop=0;
  clearConversationRuntime();state.changes.clear();resetReviewState();closeComposerAutocomplete();
  renderContextTray();renderContextUsage();renderHeader();renderThreads();$('#conversation').innerHTML='';renderPendingServerRequests();
}
function conversationPageParams(threadId,cursor=null){
  return {threadId,limit:DEFAULT_TURN_PAGE_SIZE,sortDirection:'desc',itemsView:'full',...(cursor?{cursor}:{})};
}
function renderConversationHistoryControl(){
  const root=$('#conversation'),history=state.history;
  root.querySelector(':scope > .conversation-history-control')?.remove();
  if(!history||(!history.loading&&!history.error&&history.initialized&&!history.cursor))return;
  const control=document.createElement('div');control.className='conversation-history-control';control.setAttribute('role','status');
  if(!history.initialized&&!root.querySelector('.turn'))control.classList.add('initial');
  if(history.error){const message=document.createElement('span');message.textContent=t(history.initialized?'Could not load earlier messages':'Could not load conversation history');control.append(message)}
  if(history.loadingAll){
    const progress=document.createElement('span');progress.textContent=t('Loading all messages… ({count} turns loaded)',{count:state.active.turns.length});
    const stop=document.createElement('button');stop.type='button';stop.className='history-action stop-loading-history';stop.textContent=t('Stop loading');
    stop.onclick=()=>{if(state.history!==history)return;history.loadingAll=false;renderConversationHistoryControl()};
    control.append(progress,stop);
  }
  else if(history.loading&&!history.initialized){control.textContent=t('Loading conversation…')}
  else{
    const button=document.createElement('button');button.type='button';button.className='history-action load-older';button.disabled=history.loading;
    button.textContent=t(history.loading?'Loading earlier messages…':history.error?'Try again':'Load earlier messages ({count} turns)',{count:DEFAULT_TURN_PAGE_SIZE});
    button.onclick=()=>{
      if(state.history!==history)return;
      if(!history.metadataLoaded)void openThread(history.threadId);
      else void loadConversationPage(history,!history.initialized);
    };
    control.append(button);
    if(history.initialized&&history.cursor){
      const all=document.createElement('button');all.type='button';all.className='history-action load-all';all.textContent=t('Load all');all.disabled=history.loading;
      all.onclick=()=>void loadAllConversationHistory(history);control.append(all);
    }
  }
  root.prepend(control);
}
function hasUserMessageContent(item){
  return Array.isArray(item?.content)&&item.content.some(part=>part.type!=='text'||part.text);
}
function mergeUserMessage(item,previous){
  return !hasUserMessageContent(item)&&hasUserMessageContent(previous)?{...previous,...item,content:previous.content}:item;
}
function rememberTurnUserMessage(item,turnId){
  if(!state.active||turnId==='optimistic')return item;
  const turns=state.active.turns||=[],existing=turns.find(turn=>turn.id===turnId);
  const turn=existing||{id:turnId,items:[]};
  const items=turn.items||=[],index=items.findIndex(previous=>previous.id===item.id);
  item=mergeUserMessage(item,index<0?null:items[index]);
  if(index<0)items.push(item);else items[index]=item;
  turn.items=items;if(!existing)turns.push(turn);state.active.turns=turns;
  return item;
}
function positionUserMessage(message,turnId,root=$('#conversation')){
  const timeline=state.turns.get(turnId),connected=root.contains(message);
  // Keep accepted steering messages at their insertion point inside the stream.
  if(connected&&message.parentElement!==root)return false;
  if(timeline?.parentElement!==root){if(!connected)appendConversationContent(root,message);return !connected}
  let next=message.nextElementSibling;
  while(next?.classList.contains('user-turn'))next=next.nextElementSibling;
  if(message.parentElement===root&&next===timeline)return false;
  // Prefer the next correctly placed input when a turn has several bubbles.
  const inputs=(state.active?.turns?.find(turn=>turn.id===turnId)?.items||[]).filter(item=>item.type==='userMessage');
  const index=inputs.findIndex(item=>state.items.get(item.id)===message);let before=timeline;
  if(index>=0)for(const item of inputs.slice(index+1)){
    const candidate=state.items.get(item.id);if(candidate?.parentElement!==root)continue;
    let following=candidate.nextElementSibling;
    while(following?.classList.contains('user-turn'))following=following.nextElementSibling;
    if(following===timeline){before=candidate;break}
  }
  root.insertBefore(message,before);return true;
}
function hydrateTurnUserMessages(turn,root=$('#conversation')){
  let restored=false;
  for(const item of turn?.items||[])if(item.type==='userMessage'){
    const message=state.items.get(item.id);
    if(!message||!root.contains(message)||message.querySelector('.user-message')?.textContent!==textFromInput(item.content)){
      upsertItem(item,turn.id,root,false);restored=true;
    }else if(positionUserMessage(message,turn.id,root))restored=true;
  }
  return restored;
}
function mergeTurnUserMessages(turn,previous){
  // Partial snapshots may omit confirmed inputs, but must not erase them.
  const users=new Map((previous?.items||[]).filter(item=>item.type==='userMessage').map(item=>[item.id,item]));
  let changed=false;
  const items=(turn.items||[]).map(item=>{
    const restored=users.get(item.id);users.delete(item.id);
    const merged=item.type==='userMessage'?mergeUserMessage(item,restored):item;
    if(merged!==item)changed=true;
    return merged;
  });
  return changed||users.size?{...turn,items:[...users.values(),...items]}:turn;
}
function insertConversationHistory(page){
  const root=$('#conversation'),current=state.active.turns||[],currentById=new Map(current.map(turn=>[turn.id,turn]));
  const pageById=new Map([...page].reverse().map(turn=>[turn.id,turn]));
  state.active.turns=[...[...pageById.values()].map(turn=>{
    const cached=currentById.get(turn.id);
    // A user item arriving before history does not establish the turn's status
    // or replace the rest of its history. Live snapshots still take precedence.
    return !cached?turn:cached.status?mergeTurnUserMessages(cached,turn):mergeTurnUserMessages(turn,cached);
  }),...current.filter(turn=>!pageById.has(turn.id))];
  const firstNodes=new Map();
  const untrackedTurn=[...root.children].find(node=>node.matches('.turn')&&!currentById.has(node.dataset.turnId));
  for(const node of root.children)if(node.dataset.turnId&&!firstNodes.has(node.dataset.turnId))firstNodes.set(node.dataset.turnId,node);
  const previousChanges=new Map(state.changes),previousReview=state.activeReview,previousTasks=new Map(state.sideTasks);
  // Use connected nodes for timeline lookups. Only new turns move into place;
  // existing output, text selections, and approval cards keep their nodes.
  for(const [index,turn]of state.active.turns.entries()){
    if((currentById.has(turn.id)||firstNodes.has(turn.id))&&state.turns.get(turn.id)?.isConnected){
      // Live events can create the timeline before history restores its prompt.
      // Hydrate missing user bubbles without replacing newer output or edits.
      hydrateTurnUserMessages(turn,root);
      continue;
    }
    renderTurn(turn,root);
    const fragment=document.createDocumentFragment();
    const nodes=[...root.children].filter(node=>node.dataset.turnId===turn.id);
    if(nodes.length)firstNodes.set(turn.id,nodes[0]);
    for(const node of nodes)fragment.append(node);
    const following=state.active.turns.slice(index+1).map(next=>firstNodes.get(next.id)).find(node=>node?.parentElement===root);
    const untracked=untrackedTurn?.parentElement===root?untrackedTurn:null;
    // A local prompt can precede its already-streaming timeline. Older history
    // must go before both, or it strands that prompt above the earlier turns.
    const before=untracked&&(!following||(untracked.compareDocumentPosition(following)&Node.DOCUMENT_POSITION_FOLLOWING))?untracked:following;
    root.insertBefore(fragment,before||pendingMessageList(root,false)||approvalCardHost(root,false));
  }
  for(const [path,change]of previousChanges)state.changes.set(path,change);
  if(previousReview)state.activeReview=previousReview;
  for(const [id,task]of previousTasks)state.sideTasks.set(id,task);
  renderChanges();renderSideTasks();
}

function applyConversationPage(history,result,initial){
  const root=$('#conversation'),top=root.getBoundingClientRect().top;
  const anchor=initial?null:[...root.children].find(node=>node.matches('.turn')&&node.getBoundingClientRect().bottom>top);
  const anchorTop=anchor?.getBoundingClientRect().top;
  insertConversationHistory(result.data||[]);
  history.cursor=result.nextCursor||null;history.initialized=true;history.error='';renderConversationHistoryControl();
  if(anchor?.isConnected){root.scrollTop+=anchor.getBoundingClientRect().top-anchorTop;conversationLastScrollTop=root.scrollTop}
  syncTurnRuntime(state.active.turns.findLast(turn=>turn.status==='inProgress')||state.active.turns.at(-1));
}
async function loadConversationPage(history,initial=false){
  if(state.history!==history||history.loading)return false;
  if(!initial&&!history.cursor)return false;
  if(!initial)state.followConversationOutput=false;
  history.loading=true;history.error='';renderConversationHistoryControl();
  try{
    const result=await rpc('thread/turns/list',conversationPageParams(history.threadId,initial?history.initialCursor:history.cursor));
    if(state.history!==history||state.active?.id!==history.threadId)return false;
    history.loading=false;applyConversationPage(history,result,initial);
    if(initial){if(state.followConversationOutput)scrollOpenedThreadToBottom();scheduleActiveThreadSync(0);void syncThreadQueue(history.threadId)}
    return true;
  }catch(error){
    if(state.history===history)history.error=error?.message||t('Could not load conversation history');
    return false;
  }finally{
    if(state.history===history){history.loading=false;renderConversationHistoryControl();if(history.initialized&&!$('#conversation').children.length)showEmpty();renderPendingServerRequests()}
  }
}
async function loadAllConversationHistory(history){
  if(state.history!==history||history.loading||history.loadingAll||!history.initialized||!history.cursor)return;
  history.loadingAll=true;renderConversationHistoryControl();
  const cursors=new Set();
  try{
    // Keep normal page sizes and viewport anchoring. Stopping or switching
    // conversations lets the current request finish without fetching more.
    while(state.history===history&&history.loadingAll&&history.cursor){
      if(cursors.has(history.cursor)){history.error=t('Could not load earlier messages');break}
      cursors.add(history.cursor);
      if(!await loadConversationPage(history))break;
    }
    if(state.history===history&&!history.cursor&&!history.error)toast(t('All messages loaded ({count} turns)',{count:state.active.turns.length}));
  }finally{
    history.loadingAll=false;
    if(state.history===history)renderConversationHistoryControl();
  }
}
async function openThread(id,fallbackSummary=null){
  const requestId=conversationRequestGate.next(),listedSummary=state.threads.find(thread=>thread.id===id),summary=listedSummary||fallbackSummary;
  const deferred=Boolean(fallbackSummary&&!listedSummary),history=createConversationHistory(id);
  if(!deferred){activateConversation({...summary,id},history);history.loading=true;renderConversationHistoryControl()}
  try{
    const result=await rpc('thread/read',{threadId:id,includeTurns:false});
    if(!conversationRequestGate.isCurrent(requestId))return false;
    history.metadataLoaded=true;
    if(deferred){
      const page=await rpc('thread/turns/list',conversationPageParams(id));
      if(!conversationRequestGate.isCurrent(requestId))return false;
      activateConversation({...summary,...result.thread},history);applyConversationPage(history,page,true);renderConversationHistoryControl();renderPendingServerRequests();
      if(!$('#conversation').children.length)showEmpty();scrollOpenedThreadToBottom();scheduleActiveThreadSync(0);void syncThreadQueue(id);return true;
    }
    state.active={...state.active,...result.thread,turns:state.active.turns};renderHeader();
    history.loading=false;
    return await loadConversationPage(history,true);
  }catch(error){
    if(!conversationRequestGate.isCurrent(requestId))return false;
    if(deferred){if(!error?.silentTransportSwitch)toast(error?.message||t('Could not load conversation history'));return false}
    history.loading=false;history.error=error?.message||t('Could not load conversation history');renderConversationHistoryControl();renderPendingServerRequests();return false;
  }
}

function renderHeader(){const t=state.active;if(!t)return;$('#threadTitle').textContent=titleOf(t);if(t.projectless){state.projectless=true;state.workspaceContext=null;$('#projectName').textContent='Tasks';$('#projectPath').textContent='~';$('#threadPath').textContent=''}else{$('#threadPath').textContent=shortPath(t.cwd);setWorkspace(t.cwd||state.config.home)}syncProjectControl();refreshComposerPlaceholder();$('#threadSource').textContent=t.source||'local'}

function showEmpty(){const root=$('#conversation'),project=state.projectless?null:(state.workspaceContext?.project||$('#projectName').textContent?.trim());root.innerHTML=`<div class="empty-state" id="emptyState">${codexInterfaceMark('empty-codex-mark')}<h1>${project?`What can I help with in ${escapeHtml(project)}?`:'What can I help?'}</h1></div>`}
function approvalCardHost(root=$('#conversation'),create=true){let host=root.querySelector(':scope > .approval-card-host');if(!host&&create){host=document.createElement('div');host.className='approval-card-host';root.append(host)}else if(host&&root.lastElementChild!==host)root.append(host);return host}
function removeEmptyApprovalCardHost(root=$('#conversation')){const host=approvalCardHost(root,false);if(host&&!host.children.length)host.remove()}
function removeApprovalCard(card,root=$('#conversation')){const following=state.followConversationOutput;card.remove();removeEmptyApprovalCardHost(root);if(following){root.scrollTop=root.scrollHeight;conversationLastScrollTop=root.scrollTop}}
function getApprovalAudioContext(){if(approvalAudioContext)return approvalAudioContext;const AudioContextClass=globalThis.AudioContext||globalThis.webkitAudioContext;if(!AudioContextClass)return null;try{approvalAudioContext=new AudioContextClass;return approvalAudioContext}catch{return null}}
function unlockApprovalAudio(){const context=getApprovalAudioContext();if(context?.state==='suspended')void context.resume().catch(()=>{})}
function playApprovalAlert(){const context=getApprovalAudioContext();if(!context)return;const play=()=>{try{const now=context.currentTime,oscillator=context.createOscillator(),gain=context.createGain();oscillator.type='sine';oscillator.frequency.setValueAtTime(740,now);oscillator.frequency.setValueAtTime(988,now+.12);gain.gain.setValueAtTime(.0001,now);gain.gain.exponentialRampToValueAtTime(.09,now+.018);gain.gain.exponentialRampToValueAtTime(.0001,now+.3);oscillator.connect(gain);gain.connect(context.destination);oscillator.start(now);oscillator.stop(now+.32)}catch{}};if(context.state==='suspended')void context.resume().then(play).catch(()=>{});else play()}
function pendingMessageList(root=$('#conversation'),create=true){let list=root.querySelector(':scope > .pending-message-list'),host=approvalCardHost(root,false);if(!list&&create){list=document.createElement('div');list.className='pending-message-list';host?root.insertBefore(list,host):root.append(list)}else if(list){host=approvalCardHost(root,false);if(host&&list.nextElementSibling!==host)root.insertBefore(list,host);else if(!host&&root.lastElementChild!==list)root.append(list)}return list}
function appendConversationContent(root,node){const pending=pendingMessageList(root,false),host=approvalCardHost(root,false);root.insertBefore(node,pending||host||null)}
function ensureTurnTimeline(turnId,root=$('#conversation')){let turn=state.turns.get(turnId);if(turn?.isConnected)return turn;turn=document.createElement('article');turn.className='turn assistant-turn native-turn-timeline';turn.dataset.turnId=turnId;turn.innerHTML='<div class="assistant-body"><div class="turn-event-stream"></div></div><div class="turn-final-slot"></div><div class="turn-end-note" data-turn-end-note role="status" hidden></div><div class="worked-for-divider" data-worked-for-divider hidden><span hidden></span><div></div></div>';appendConversationContent(root,turn);state.turns.set(turnId,turn);state.dividers.set(turnId,turn.querySelector('[data-worked-for-divider]'));return turn}
const concreteWorkItemTypes=new Set(['commandExecution','fileChange','mcpToolCall','dynamicToolCall','collabAgentToolCall','subAgentActivity','webSearch','imageGeneration','imageView']);
function formatWorkedDuration(durationMs){if(!Number.isFinite(durationMs)||durationMs<0)return null;const seconds=Math.floor(durationMs/1000);if(seconds<=60)return null;const minutes=Math.floor(seconds/60),rest=seconds%60;return rest?`${minutes}m ${rest}s`:`${minutes}m`}
function turnDurationMs(turn={}){if(Number.isFinite(turn.durationMs))return turn.durationMs;if(Number.isFinite(turn.startedAt)&&Number.isFinite(turn.completedAt))return Math.max(0,(turn.completedAt-turn.startedAt)*1000);if(Number.isFinite(turn.startedAtMs)&&Number.isFinite(turn.completedAtMs))return Math.max(0,turn.completedAtMs-turn.startedAtMs);return undefined}
function codexErrorType(error){const info=error?.codexErrorInfo;if(!info)return'';const key=typeof info==='string'?info:Object.keys(info)[0],details=typeof info==='object'?info[key]:null,labels={contextWindowExceeded:'Context window exceeded',sessionBudgetExceeded:'Session budget exceeded',usageLimitExceeded:'Usage limit exceeded',rateLimitExceeded:'Rate limit exceeded',serverOverloaded:'Server overloaded',cyberPolicy:'Blocked by cyber safety policy',misalignmentPolicyViolation:'Blocked by safety policy',httpConnectionFailed:'HTTP connection failed',responseStreamConnectionFailed:'Response stream connection failed',internalServerError:'Internal server error',unauthorized:'Unauthorized',badRequest:'Bad request',threadRollbackFailed:'Thread rollback failed',sandboxError:'Sandbox error',responseStreamDisconnected:'Response stream disconnected',responseTooManyFailedAttempts:'Too many failed response attempts',activeTurnNotSteerable:'Active turn cannot be steered',other:'Other API error'},label=t(labels[key]||key),rawStatus=details?.httpStatusCode,httpStatus=rawStatus==null?NaN:Number(rawStatus);return Number.isFinite(httpStatus)?`${label} (HTTP ${httpStatus})`:label}
function failedTurnNote(error){if(typeof error==='string')error={message:error};const type=codexErrorType(error),heading=[t('API request failed'),type].filter(Boolean).join(' · '),details=[error?.message,error?.additionalDetails].filter((value,index,all)=>value&&value!==heading&&all.indexOf(value)===index);return[heading,...details].join('\n')}
function syncWorkedForDivider(turnId,durationMs,status,error){const turn=state.turns.get(turnId),divider=state.dividers.get(turnId);if(!turn||!divider)return;if(Number.isFinite(durationMs))turn.dataset.durationMs=String(durationMs);if(status)turn.dataset.status=status;if(error)turn.dataset.errorMessage=failedTurnNote(error);else if(status&&status!=='failed')delete turn.dataset.errorMessage;const terminal=['completed','failed','interrupted'].includes(turn.dataset.status);divider.hidden=!terminal;const duration=formatWorkedDuration(Number(turn.dataset.durationMs)),label=divider.querySelector('span');label.hidden=!duration;label.textContent=duration?`Worked for ${duration}`:'';const note=turn.querySelector('[data-turn-end-note]'),message=turn.dataset.status==='failed'?(turn.dataset.errorMessage||t('API request failed')):turn.dataset.status==='interrupted'?t(turn.dataset.interruptionSource==='user'?'Turn interrupted by user':'Turn interrupted'):'';note.hidden=!message;note.textContent=message}
function reasoningTokenStorageKey(threadId,turnId){return`codex-webui-reasoning-tokens:${threadId}:${turnId}`}
function reasoningTurnState(turnId,create=false){let value=state.reasoningGroups.get(turnId);if(!value&&create){value={groups:new Map,itemToGroup:new Map,activeGroupId:null};state.reasoningGroups.set(turnId,value)}return value}
function createReasoningGroup(turnState,id,tokens=0,settled=false){const group={id:String(id),memberIds:new Set,items:new Map,tokens:Number(tokens)||0,settled:Boolean(settled||Number(tokens)>0)};turnState.groups.set(group.id,group);return group}
function storedReasoningGroups(threadId,turnId){const raw=threadId&&turnId?profileStorage.getItem(reasoningTokenStorageKey(threadId,turnId)):null;if(!raw)return{groups:[],legacyItems:[],legacy:0};try{const parsed=JSON.parse(raw);if(Array.isArray(parsed?.groups))return{groups:parsed.groups.filter(group=>group?.id&&Number(group.tokens)>=0),legacyItems:[],legacy:0};if(Array.isArray(parsed?.items))return{groups:[],legacyItems:parsed.items.filter(entry=>Array.isArray(entry)&&entry.length===2&&Number(entry[1])>0),legacy:0}}catch{}const legacy=Number(raw);return{groups:[],legacyItems:[],legacy:Number.isFinite(legacy)&&legacy>0?legacy:0}}
function restoreReasoningGroups(turn){const turnState=reasoningTurnState(turn.id,true),stored=storedReasoningGroups(state.active?.id,turn.id),reasoningItems=(turn.items||[]).filter(item=>item.type==='reasoning');for(const record of stored.groups){let group=turnState.groups.get(String(record.id));if(!group)group=createReasoningGroup(turnState,record.id,record.tokens,record.settled!==false);group.tokens=Number(record.tokens)||group.tokens;group.settled=record.settled!==false;for(const memberId of record.members||[record.id]){group.memberIds.add(String(memberId));turnState.itemToGroup.set(String(memberId),group.id)}}if(stored.legacyItems.length&&!turnState.groups.size){const tokensByItem=new Map(stored.legacyItems.map(([id,tokens])=>[String(id),Number(tokens)])),pending=[];for(const item of reasoningItems){const id=String(item.id);pending.push(id);if(!tokensByItem.has(id))continue;const group=createReasoningGroup(turnState,id,tokensByItem.get(id),true);for(const memberId of pending){group.memberIds.add(memberId);turnState.itemToGroup.set(memberId,id)}pending.length=0;tokensByItem.delete(id)}for(const[id,tokens]of tokensByItem){const group=createReasoningGroup(turnState,id,tokens,true);group.memberIds.add(id);turnState.itemToGroup.set(id,id)}}if(stored.legacy&&!turnState.groups.size){const id=String(reasoningItems.at(-1)?.id||reasoningProgressId(turn.id)),group=createReasoningGroup(turnState,id,stored.legacy,true);group.memberIds.add(id);turnState.itemToGroup.set(id,id)}return turnState}
function persistReasoningGroups(threadId,turnId){const turnState=reasoningTurnState(turnId);if(!threadId||!turnId||!turnState)return;const syntheticId=reasoningProgressId(turnId),groups=[...turnState.groups.values()].filter(group=>group.settled&&(group.tokens>0||[...group.memberIds].some(id=>id!==syntheticId))).map(group=>({id:group.id,members:[...group.memberIds],tokens:group.tokens,settled:true}));if(groups.length)profileStorage.setItem(reasoningTokenStorageKey(threadId,turnId),JSON.stringify({version:3,groups}))}
function reasoningGroupItem(group,turnId){const members=[...group.items.values()],summary=members.flatMap(item=>Array.isArray(item.summary)?item.summary:[]),content=members.flatMap(item=>Array.isArray(item.content)?item.content:[]),synthetic=!members.some(item=>!item.synthetic),status=group.settled?'completed':'inProgress';return{id:group.id,type:'reasoning',reasoningGroup:true,synthetic,status,summary,content,...(group.tokens>0?{reasoningTokens:group.tokens}:{})}}
function renderTurn(turn,root=$('#conversation')){
  const turnState=restoreReasoningGroups(turn),status=turn.status||'completed',live=status==='inProgress';
  for(const item of turn.items||[])upsertItem(item,turn.id,root,live);
  for(const group of turnState.groups.values())if(group.tokens>0&&!group.items.size)upsertItem(reasoningGroupItem(group,turn.id),turn.id,root,false);
  if(!turnState.groups.size)state.reasoningGroups.delete(turn.id);
  if(['completed','failed','interrupted'].includes(status)){
    ensureTurnTimeline(turn.id,root);
    // A stopped runtime can leave tool calls without item/completed events.
    // Settle those existing rows even when the final snapshot omits them.
    for(const item of [...(state.activityItems.get(turn.id)?.values()||[])]){
      if(summarizeActivity(item).active)upsertItem({...item,status},turn.id,root,false);
    }
    finalizeReasoningGroups(turn.id);
  }
  syncWorkedForDivider(turn.id,turnDurationMs(turn),status,turn.error||turn.failure);
}

function textFromInput(content=[]){return content.filter(x=>x.type==='text').map(x=>x.text).join('\n')}
function createClientUserMessageId(){return globalThis.crypto?.randomUUID?.()||`web-${Date.now()}-${Math.random().toString(36).slice(2)}`}
function removeEmptyPendingMessageList(root=$('#conversation')){const list=pendingMessageList(root,false);if(list&&!list.children.length)list.remove()}
function showPendingMessage({clientUserMessageId,input,kind='queue',queuedSubmissionId=null}){
  let record=state.pendingMessages.get(clientUserMessageId);
  if(record){record.input=input;record.kind=kind;record.queuedSubmissionId=queuedSubmissionId||record.queuedSubmissionId;record.element.querySelector('.user-message').textContent=textFromInput(input);return record}
  const root=$('#conversation');root.querySelector('#emptyState')?.remove();root.querySelectorAll('.conversation-loading').forEach(node=>node.remove());
  const element=document.createElement('article');element.className='turn user-turn pending-user-turn';element.dataset.clientUserMessageId=clientUserMessageId;element.innerHTML='<div class="user-message"></div>';element.querySelector('.user-message').textContent=textFromInput(input);pendingMessageList(root).append(element);
  record={clientUserMessageId,input,kind,queuedSubmissionId,status:'pending',element};state.pendingMessages.set(clientUserMessageId,record);scrollBottom();return record;
}
function markPendingMessageAccepted(clientUserMessageId,{turnId,kind}={}){
  const record=state.pendingMessages.get(clientUserMessageId);if(!record)return null;record.status='accepted';record.turnId=turnId||record.turnId;record.kind=kind||record.kind;const element=record.element;element.classList.remove('pending-user-turn');element.classList.add('accepted-user-turn');
  if(record.turnId){const timeline=ensureTurnTimeline(record.turnId);if(record.kind==='steer'){demoteFinalResponses(record.turnId);timeline.querySelector('.turn-event-stream').append(element)}else timeline.parentElement.insertBefore(element,timeline)}
  removeEmptyPendingMessageList();scrollBottom();return record;
}
function removePendingMessage(clientUserMessageId){const record=state.pendingMessages.get(clientUserMessageId);record?.element.remove();state.pendingMessages.delete(clientUserMessageId);removeEmptyPendingMessageList()}
function claimPendingUser(item,turnId,root){const clientId=item.clientId&&String(item.clientId),record=clientId&&state.pendingMessages.get(clientId);if(!record)return null;markPendingMessageAccepted(clientId,{turnId,kind:record.kind});state.pendingMessages.delete(clientId);record.element.classList.remove('accepted-user-turn');delete record.element.dataset.clientUserMessageId;removeEmptyPendingMessageList(root);state.items.set(item.id,record.element);return record.element}
function claimOptimisticUser(item,root){if(String(item.id).startsWith('local-'))return null;const text=textFromInput(item.content),candidates=[...root.querySelectorAll('.user-turn[data-optimistic-user="true"]')];const el=candidates.find(node=>node.querySelector('.user-message')?.textContent===text);if(!el)return null;for(const[id,node]of state.items)if(node===el)state.items.delete(id);delete el.dataset.optimisticUser;state.items.set(item.id,el);return el}
function agentMessageIdFamily(id){const value=String(id||'');return /^item[-_]/.test(value)?'app':/^(?:msg_|host-message-)/.test(value)?'rollout':''}
function claimEquivalentAgentMessage(item,turnId){const family=agentMessageIdFamily(item.id);if(!family)return null;const text=agentMessageText(item,''),commentary=item.phase==='commentary';for(const[id,node]of state.items){if(agentMessageIdFamily(id)===family||node.closest('[data-turn-id]')?.dataset.turnId!==turnId)continue;const body=node.querySelector('.message-text'),existingCommentary=node.dataset.localConversationCommentary!==undefined,intermediate=node.dataset.localConversationIntermediate!==undefined;if((existingCommentary===commentary||intermediate)&&body?.dataset.raw===text){state.items.set(item.id,node);return node}}return null}
function placeAgentMessage(el,item,timeline){const commentary=item.phase==='commentary'||el.dataset.localConversationIntermediate!==undefined,slot=timeline.querySelector(commentary?'.turn-event-stream':'.turn-final-slot');el.className=commentary?'assistant-response assistant-commentary':'assistant-response';if(commentary){delete el.dataset.localConversationFinalAssistant;el.dataset.localConversationCommentary=''}else{delete el.dataset.localConversationCommentary;el.dataset.localConversationFinalAssistant=''}if(el.parentElement!==slot)slot.append(el)}
function imageCwd(item={}){return item.cwd||state.active?.cwd||state.config.defaultCwd||'.'}
function sideTaskStatus(item,threadId){const agent=item.agentsStates?.[threadId];if(agent?.status)return agent.status;if(item.type==='subAgentActivity')return item.kind==='interrupted'?'interrupted':'running';return item.status==='failed'?'errored':item.status==='completed'?'completed':'running'}
function updateSideTasks(item){if(item.type==='collabAgentToolCall'){for(const threadId of item.receiverThreadIds||[]){const previous=state.sideTasks.get(threadId)||{};state.sideTasks.set(threadId,{...previous,threadId,prompt:item.prompt||previous.prompt||'',model:item.model||previous.model||'',reasoningEffort:item.reasoningEffort||previous.reasoningEffort||'',status:sideTaskStatus(item,threadId),message:item.agentsStates?.[threadId]?.message||previous.message||''})}}else if(item.type==='subAgentActivity'){const previous=state.sideTasks.get(item.agentThreadId)||{};state.sideTasks.set(item.agentThreadId,{...previous,threadId:item.agentThreadId,agentPath:item.agentPath||previous.agentPath||'',status:sideTaskStatus(item,item.agentThreadId)})}renderSideTasks()}
function renderSideTasks(){const list=$('#sideTaskList');if(!list)return;list.innerHTML='';for(const task of state.sideTasks.values()){const button=document.createElement('button');button.type='button';button.className='side-task-card';button.dataset.threadId=task.threadId;button.innerHTML=`${codexIcon('messageSquare')}<span class="side-task-copy"><strong>${escapeHtml(task.agentPath||task.model||'Side task')}</strong><small>${escapeHtml(task.message||task.prompt||task.threadId)}</small></span><span class="side-task-status ${escapeHtml(task.status||'running')}">${escapeHtml(task.status||'running')}</span>`;button.onclick=async()=>{button.disabled=true;button.setAttribute('aria-busy','true');await openThread(task.threadId,{id:task.threadId,name:task.agentPath||task.model||'Side task',preview:task.prompt||task.message||'',cwd:state.active?.cwd||state.config.defaultCwd,source:'local',sideTask:true});if(button.isConnected){button.disabled=false;button.removeAttribute('aria-busy')}};list.append(button)}if(!state.sideTasks.size)list.innerHTML='<div class="side-task-empty">Side tasks started by this chat will appear here.</div>';const summary=$('#summarySideTasks');if(summary)summary.textContent=state.sideTasks.size?`${state.sideTasks.size} side task${state.sideTasks.size===1?'':'s'}`:'No side tasks'}
function messageActionButton(label,icon){const button=document.createElement('button');button.type='button';button.className='message-action-button';button.title=label;button.setAttribute('aria-label',label);button.innerHTML=codexIcon(icon);return button}
function syncMessageActionAvailability(){const busy=Boolean(activeTurnId());for(const button of document.querySelectorAll('.message-action-button:not([data-copy-response])'))button.disabled=busy}
function cancelUserMessageEdit(turn){turn.classList.remove('editing');turn.querySelector('.user-message-editor')?.remove();turn.querySelector('.message-action-button')?.focus()}
function beginUserMessageEdit(turn){if(activeTurnId()||!state.active?.id)return;for(const other of document.querySelectorAll('.user-turn.editing'))cancelUserMessageEdit(other);const text=turn.querySelector('.user-message')?.textContent||'',form=document.createElement('form');form.className='user-message-editor';form.innerHTML='<textarea aria-label="Edit message" rows="1"></textarea><div class="user-message-editor-actions"><button type="button" class="user-message-edit-cancel">Cancel</button><button type="submit" class="user-message-edit-submit">Send</button></div>';const textarea=form.querySelector('textarea');textarea.value=text;const resize=()=>{textarea.style.height='auto';textarea.style.height=Math.min(260,textarea.scrollHeight)+'px'};textarea.oninput=resize;textarea.onkeydown=event=>{if(event.key==='Escape'){event.preventDefault();cancelUserMessageEdit(turn)}else if(event.key==='Enter'&&!event.shiftKey){event.preventDefault();form.requestSubmit()}};form.querySelector('.user-message-edit-cancel').onclick=()=>cancelUserMessageEdit(turn);form.onsubmit=event=>{event.preventDefault();submitEditedUserMessage(turn,textarea.value.trim())};turn.append(form);turn.classList.add('editing');requestAnimationFrame(()=>{resize();textarea.focus();textarea.setSelectionRange(textarea.value.length,textarea.value.length)})}
function renderUserMessageActions(turn,item,turnId){turn.dataset.turnId=turnId;turn.dataset.itemId=item.id;let actions=turn.querySelector('.message-actions');const persisted=!String(item.id).startsWith('local-')&&turnId!=='optimistic';if(!persisted){actions?.remove();return}if(!actions){actions=document.createElement('div');actions.className='message-actions user-message-actions';const edit=messageActionButton('Edit','pencil');edit.onclick=()=>beginUserMessageEdit(turn);actions.append(edit);turn.append(actions)}syncMessageActionAvailability()}
async function writeClipboardText(text){
  if(navigator.clipboard?.writeText){try{await navigator.clipboard.writeText(text);return}catch{}}
  // HTTP LAN access may not expose the Clipboard API. Preserve focus and the
  // reader's selection while using the browser's legacy copy command.
  const focused=document.activeElement,selection=document.getSelection(),ranges=[];
  for(let index=0;index<(selection?.rangeCount||0);index++)ranges.push(selection.getRangeAt(index).cloneRange());
  const buffer=document.createElement('textarea');buffer.value=text;buffer.readOnly=true;buffer.tabIndex=-1;buffer.setAttribute('aria-hidden','true');
  buffer.style.cssText='position:fixed;top:0;left:0;opacity:0;pointer-events:none';document.body.append(buffer);
  try{
    buffer.focus({preventScroll:true});buffer.select();
    if(!document.execCommand?.('copy'))throw new Error('Clipboard unavailable');
  }finally{
    buffer.remove();focused?.focus?.({preventScroll:true});
    if(selection){selection.removeAllRanges();for(const range of ranges)selection.addRange(range)}
  }
}
async function copyAssistantResponse(response,button){
  if(button.getAttribute('aria-busy')==='true')return;
  button.setAttribute('aria-busy','true');
  try{await writeClipboardText(agentMessageText({text:response.querySelector('.message-text')?.dataset.raw||''}));toast(t('Response copied'))}
  catch{toast(t('Could not copy this response'),4200)}
  finally{button.removeAttribute('aria-busy')}
}
function renderAssistantMessageActions(response,turnId,commentary){
  response.dataset.turnId=turnId;let actions=response.querySelector('.message-actions');
  if(commentary){actions?.remove();return}
  if(!actions){
    actions=document.createElement('div');actions.className='message-actions assistant-message-actions';
    const fork=messageActionButton('Fork','gitBranch');fork.onclick=()=>forkConversationAt(turnId,fork);
    const copy=messageActionButton('Copy','copy');copy.dataset.copyResponse='';copy.onclick=()=>void copyAssistantResponse(response,copy);
    actions.append(fork,copy);response.append(actions);
  }
  syncMessageActionAvailability();
}
function demoteFinalResponses(turnId,root=$('#conversation')){const timeline=state.turns.get(turnId)||root.querySelector(`[data-turn-id="${CSS.escape(String(turnId))}"]`),slot=timeline?.querySelector('.turn-final-slot'),stream=timeline?.querySelector('.turn-event-stream'),responses=slot?[...slot.querySelectorAll(':scope > [data-local-conversation-final-assistant]')]:[];if(!stream||!responses.length)return false;for(const response of responses){response.dataset.localConversationIntermediate='';response.classList.add('assistant-commentary');delete response.dataset.localConversationFinalAssistant;response.dataset.localConversationCommentary='';renderAssistantMessageActions(response,turnId,true);stream.append(response)}const turnState=reasoningTurnState(turnId),activeGroup=turnState?.groups.get(turnState.activeGroupId);if(activeGroup)activeGroup.settled=true;if(turnState)turnState.activeGroupId=null;return true}
function timelineItemAlreadyRendered(item,turnId,element){if(element)return true;const id=String(item.id||'');if(!id)return false;if(item.type==='reasoning'&&reasoningTurnState(turnId)?.itemToGroup.has(id))return true;if(state.activityItems.get(turnId)?.has(id))return true;return Boolean(state.turns.get(turnId)?.querySelector(`[data-item-id="${CSS.escape(id)}"]`))}
function prepareTimelineForItem(item,turnId,root,element){if(item.type==='userMessage'||timelineItemAlreadyRendered(item,turnId,element))return;demoteFinalResponses(turnId,root)}
function reasoningProgressId(turnId){return`reasoning-progress-${turnId}`}
function removeReasoningProgress(turnId){const id=reasoningProgressId(turnId),items=state.activityItems.get(turnId),turn=state.turns.get(turnId),row=turn?.querySelector(`[data-item-id="${CSS.escape(id)}"]`),activity=row?.closest('[data-agent-activity-group]'),turnState=reasoningTurnState(turnId),reasoningGroup=turnState?.groups.get(id);items?.delete(id);if(reasoningGroup){for(const memberId of reasoningGroup.memberIds)turnState.itemToGroup.delete(memberId);turnState.groups.delete(id);if(turnState.activeGroupId===id)turnState.activeGroupId=null;if(!turnState.groups.size)state.reasoningGroups.delete(turnId)}if(activity){if(state.activities.get(turnId)===activity)state.activities.delete(turnId);activity.remove()}}
function ensureReasoningProgress(turnId){if(!turnId)return;const turnState=reasoningTurnState(turnId,true);if(turnState.activeGroupId&&turnState.groups.has(turnState.activeGroupId))return;const id=reasoningProgressId(turnId);let group=turnState.groups.get(id);if(!group)group=createReasoningGroup(turnState,id);group.memberIds.add(id);group.items.set(id,{id,type:'reasoning',status:'inProgress',synthetic:true,summary:[],content:[]});turnState.itemToGroup.set(id,id);turnState.activeGroupId=id;upsertItem(reasoningGroupItem(group,turnId),turnId)}
function normalizeReasoningItem(item,turnId,live=true){if(item.type!=='reasoning'||item.reasoningGroup)return item;const itemId=String(item.id),turnState=reasoningTurnState(turnId,true);let groupId=turnState.itemToGroup.get(itemId),group=groupId&&turnState.groups.get(groupId);if(!group){if(live&&turnState.activeGroupId){const active=turnState.groups.get(turnState.activeGroupId);if(active&&!active.settled)group=active}if(!group)group=createReasoningGroup(turnState,itemId,0,!live&&activeTurnId()!==turnId);groupId=group.id;group.memberIds.add(itemId);turnState.itemToGroup.set(itemId,groupId);if(live)turnState.activeGroupId=groupId}group.items.set(itemId,{...item,id:itemId});const inlineTokens=Number(item.reasoningTokens);if(inlineTokens>0){group.tokens=inlineTokens;group.settled=true;if(turnState.activeGroupId===group.id)turnState.activeGroupId=null}return reasoningGroupItem(group,turnId)}
function upsertItem(item,turnId,root=$('#conversation'),live=true){
  // Item notifications are also a source of confirmed inputs. Keep them in
  // the turn model so partial snapshots cannot erase or forget the prompt.
  if(item.type==='userMessage')item=rememberTurnUserMessage(item,turnId);
  let el=state.items.get(item.id);if(!el&&item.type==='agentMessage')el=claimEquivalentAgentMessage(item,turnId);prepareTimelineForItem(item,turnId,root,el);if(item.type==='contextCompaction'){if(live)scrollBottom();return}
  item=normalizeReasoningItem(item,turnId,live);
  root.querySelector('#emptyState')?.remove();
  if(concreteWorkItemTypes.has(item.type))ensureTurnTimeline(turnId,root).dataset.hadWorkActivity='true';
  if(!el&&item.type==='userMessage')el=claimPendingUser(item,turnId,root)||claimOptimisticUser(item,root);if(!el){
    if(item.type==='userMessage'){el=document.createElement('article');el.className='turn user-turn';if(String(item.id).startsWith('local-'))el.dataset.optimisticUser='true';el.innerHTML='<div class="user-message"></div>'}
    else if(item.type==='agentMessage'){const timeline=ensureTurnTimeline(turnId,root);el=document.createElement('div');el.innerHTML='<div class="message-text"></div>';placeAgentMessage(el,item,timeline)}
    else if(item.type==='imageGeneration'){const timeline=ensureTurnTimeline(turnId,root);el=document.createElement('div');el.className='assistant-generated-image';timeline.querySelector('.turn-event-stream').append(el)}
    else if(['commandExecution','fileChange','mcpToolCall','dynamicToolCall','collabAgentToolCall','subAgentActivity','webSearch','reasoning','plan','imageView'].includes(item.type)){const id=activityItemId(item);el=ensureActivity(turnId,root,id,item.type==='imageView'||item.type==='reasoning');addActivity(item,el,id)}
    else return;
    if(item.type==='userMessage'||item.type==='agentMessage'||item.type==='imageGeneration')state.items.set(item.id,el);
  }
  if(item.type==='userMessage'){
    positionUserMessage(el,turnId,root);
    el.querySelector('.user-message').textContent=textFromInput(item.content);renderUserMessageActions(el,item,turnId);
  }
  if(item.type==='agentMessage'){const timeline=ensureTurnTimeline(turnId,root),body=el.querySelector('.message-text'),text=agentMessageText(item,body.dataset.raw??''),cwd=imageCwd(item),commentary=item.phase==='commentary';placeAgentMessage(el,item,timeline);body.dataset.raw=text;body.innerHTML=renderAssistantMarkdown(text,{cwd})+renderItemImages(item,{cwd,className:'message-image-grid structured-message-images',excludeText:text});renderAssistantMessageActions(el,turnId,commentary);syncWorkedForDivider(turnId)}
  if(item.type==='imageGeneration'){const html=renderItemImages(item,{cwd:imageCwd(item),className:'generated-image-grid'});el.innerHTML=html||`<div class="generated-image-pending ${item.status==='inProgress'?'loading-shimmer':''}">${item.status==='failed'?'Image generation failed':'Generating image'}</div>`}
  if(item.type==='fileChange'){for(const ch of item.changes||[]){const path=ch.path||ch.filePath||'Changed file';state.changes.set(path,ch)}syncTurnReviewFromItems(turnId);renderChanges()}
  if(item.type==='collabAgentToolCall'||item.type==='subAgentActivity')updateSideTasks(item)
  if(live)scrollBottom();
}
function activityGroupExpansionKey(activity){const threadId=state.active?.id,turnId=activity.closest('[data-turn-id]')?.dataset.turnId,anchor=activity.dataset.activityGroupAnchor;return threadId&&turnId&&anchor?`codex-webui-activity-group:${threadId}:${turnId}:${anchor}`:null}
function savedActivityGroupExpansion(activity){const key=activityGroupExpansionKey(activity),saved=key&&profileStorage.getItem(key);return saved==='open'?true:saved==='closed'?false:null}
function setActivityGroupOpen(activity,open,persist=false){const button=activity.querySelector('.activity-summary'),items=activity.querySelector('.activity-items');button.classList.toggle('open',open);items.classList.toggle('open',open);if(persist&&!activity.classList.contains('single')){const key=activityGroupExpansionKey(activity);if(key)profileStorage.setItem(key,open?'open':'closed')}}
function ensureActivity(turnId,root,itemId,standalone=false){const turn=ensureTurnTimeline(turnId,root),stream=turn.querySelector('.turn-event-stream'),existing=itemId?turn.querySelector(`[data-item-id="${CSS.escape(String(itemId))}"]`)?.closest('[data-agent-activity-group]'):null;if(existing)return existing;let activity=standalone?null:state.activities.get(turnId);if(!activity?.isConnected||activity.parentElement!==stream||stream.lastElementChild!==activity||activity.dataset.standalone==='true'){activity=document.createElement('div');activity.className='activity-group active';activity.dataset.agentActivityGroup='';activity.dataset.activityGroupAnchor=String(itemId||'activity');if(standalone)activity.dataset.standalone='true';activity.innerHTML=`<button class="activity-summary open"><span class="activity-summary-icon" aria-hidden="true"></span><span class="activity-summary-copy loading-shimmer">Working</span>${icons.chevron}</button><div class="activity-items open"></div>`;activity.querySelector('.activity-summary').onclick=()=>setActivityGroupOpen(activity,!activity.querySelector('.activity-summary').classList.contains('open'),true);stream.append(activity);state.activities.set(turnId,activity)}if(!state.activityItems.has(turnId))state.activityItems.set(turnId,new Map);return activity}
function joinActivityText(value){if(typeof value==='string')return value;if(Array.isArray(value))return value.filter(part=>typeof part==='string').join('\n');return''}
function activityOutput(item){if(item.type==='reasoning')return joinActivityText(item.summary)||joinActivityText(item.content);const output=item.aggregatedOutput??item.output?.aggregatedOutput??item.output;if(typeof output==='string')return output;if(Array.isArray(output))return output.join('\n');return joinActivityText(item.content)||(item.result?JSON.stringify(item.result,null,2):'')}
function commandText(item){return item.command||(item.commandActions||[]).map(action=>action?.command).filter(Boolean).join('\n')||''}
function commandExitCode(item){return item.exitCode??item.output?.exitCode}
function commandFooter(item,data){if(data.active)return{label:'',icon:''};if(item.executionStatus==='interrupted'||item.status==='interrupted'||item.status==='cancelled')return{label:'Stopped',icon:''};const exitCode=commandExitCode(item);if(data.tone==='error')return{label:exitCode==null?'Failed':`Exit code ${exitCode}`,icon:''};return{label:'Success',icon:icons.check}}
function renderCommandShell(out,item,data){if(out.dataset.outputKind!=='command'){out.dataset.outputKind='command';out.className='activity-output command-shell-wrap';out.innerHTML='<div class="command-shell"><div class="command-shell-body"><div class="command-shell-command"><span aria-hidden="true">$</span><code></code></div><div class="command-shell-output"><pre></pre></div></div><div class="command-shell-footer"></div></div>'}const output=activityOutput(item),pre=out.querySelector('.command-shell-output pre'),footer=commandFooter(item,data);out.querySelector('.command-shell-command code').textContent=commandText(item);pre.textContent=output||(data.active?'':'No output');pre.classList.toggle('empty',!output);out.querySelector('.command-shell-footer').innerHTML=`${footer.icon}<span>${footer.label}</span>`}
function inlineFileChangeDiff(change){const raw=unifiedDiffFromFileChanges([change]),review=parseUnifiedDiff(raw);if(!review.hasChanges){const diff=change.diff||change.unified_diff||'';return diff?`<pre>${escapeHtml(diff)}</pre>`:''}return `<div class="file-change-inline-diff">${review.files.flatMap(file=>file.hunks.map(hunk=>`<div class="file-change-inline-hunk"><div class="review-hunk-head">${escapeHtml(hunk.header)}</div><div class="review-lines">${hunk.lines.map(reviewLineHtml).join('')}</div></div>`)).join('')}</div>`}
function renderFileChangeOutput(out,item,data){out.dataset.outputKind='file-change';out.className='activity-output file-change-output';const changes=item.changes||[],legacy=activityOutput(item);if(!changes.length){out.innerHTML=`<div class="file-change-progress ${data.active?'loading-shimmer':''}">${escapeHtml(legacy||(data.active?'Waiting for patch details…':'No patch details'))}</div>`;return}out.innerHTML=changes.map(change=>{const path=change.path||change.filePath||'Changed file',kind=typeof change.kind==='string'?change.kind:change.kind?.type||'update';return `<section class="file-change-output-item"><div class="file-change-output-head">${codexIcon('fileDiff')}<span>${escapeHtml(shortPath(path))}</span><small>${escapeHtml(kind)}</small></div>${inlineFileChangeDiff(change)}</section>`}).join('')}
function isExplorationActivity(item,data=summarizeActivity(item)){return item.type==='commandExecution'&&['read','search','list'].includes(data.category)}
function renderActivityOutput(out,item,data){if(item.type==='imageView'){out.dataset.outputKind='image';out.className='activity-output activity-image-output';out.innerHTML=renderItemImages(item,{cwd:imageCwd(item),className:'activity-image-grid'})||'<div class="message-image-unavailable" data-i18n-ui>Image unavailable</div>';return}if(item.type==='commandExecution'&&data.category==='command'){renderCommandShell(out,item,data);return}if(item.type==='fileChange'){renderFileChangeOutput(out,item,data);return}if(item.type==='reasoning'){const text=activityOutput(item);out.dataset.outputKind='reasoning';out.className='activity-output reasoning-output message-text';out.innerHTML=text?renderAssistantMarkdown(text,{cwd:imageCwd(item)}):'';return}out.dataset.outputKind='plain';out.className='activity-output';out.textContent=isExplorationActivity(item,data)?'':activityOutput(item)||''}
function activityItemExpansionKey(row){const threadId=state.active?.id,turnId=row.closest('[data-turn-id]')?.dataset.turnId,itemId=row.dataset.itemId;return threadId&&turnId&&itemId?`codex-webui-activity-item:${threadId}:${turnId}:${itemId}`:null}
function savedActivityItemExpansion(row){const key=activityItemExpansionKey(row),saved=key&&profileStorage.getItem(key);return saved==='open'?true:saved==='closed'?false:null}
function setActivityExpanded(row,expanded,persist=false){row.classList.toggle('expanded',expanded);row.setAttribute('aria-expanded',String(expanded));if(persist){const key=activityItemExpansionKey(row);if(key)profileStorage.setItem(key,expanded?'open':'closed')}}
function motionIcon(name){return `<span class="activity-motion" data-animation="${name}"></span>`}
async function mountMotion(row,name){const holder=row.querySelector('.activity-motion');if(!holder)return;state.motion.get(row)?.destroy();try{const animationData=await fetch(`/assets/codex-motion/${name}.json`).then(r=>r.json());if(!holder.isConnected)return;const animation=lottie.loadAnimation({container:holder,renderer:'svg',loop:true,autoplay:true,animationData,rendererSettings:{preserveAspectRatio:'xMidYMid meet'}});state.motion.set(row,animation)}catch{holder.innerHTML=codexIcon('loaderCircle','motion-fallback')}}
function activityIconName(item,data=summarizeActivity(item)){if(item.type==='reasoning')return null;if(data.tone==='error')return'triangleAlert';if(item.type==='fileChange')return'fileDiff';if(data.category==='image')return'image';if(data.category==='read')return'file';if(data.category==='search'||item.type==='webSearch')return'search';if(data.category==='list')return'list';if(data.category==='command')return'terminal';return'wrench'}
function stopMotion(row,tone){const animation=state.motion.get(row);animation?.destroy();state.motion.delete(row);const holder=row.querySelector('.activity-motion'),turnId=row.closest('[data-turn-id]')?.dataset.turnId,item=state.activityItems.get(turnId)?.get(row.dataset.itemId),data=item?summarizeActivity(item):{tone};if(!holder)return;const icon=activityIconName(item||{},data);holder.innerHTML=icon?codexIcon(icon):''}
function activityItemId(item){return String(item.id||item.callId||item.requestId||`${item.type}-${Date.now()}`)}
function joinActivityParts(parts){return parts.length<2?parts[0]||'Worked':`${parts.slice(0,-1).join(', ')} and ${parts.at(-1)}`}
function completedActivitySummary(items){const summaries=items.map(item=>({item,data:summarizeActivity(item)})),commands=summaries.filter(({item,data})=>item.type==='commandExecution'&&data.category==='command').length,explored=summaries.some(({data})=>['read','search','list'].includes(data.category)&&data.tone!=='error'),edits=summaries.filter(({item,data})=>item.type==='fileChange'&&data.tone!=='error').reduce((count,{item})=>count+Math.max(1,item.changes?.length||0),0),web=summaries.some(({item,data})=>item.type==='webSearch'&&data.tone!=='error'),images=summaries.some(({data})=>data.category==='image'&&data.tone!=='error'),failed=summaries.some(({data})=>data.tone==='error'),parts=[],add=(leading,following)=>parts.push(parts.length?following:leading);if(edits)add(edits===1?'Edited a file':'Edited files',edits===1?'edited a file':'edited files');if(explored)add('Read files','read files');if(commands)add(commands===1?'Ran a command':'Ran commands',commands===1?'ran a command':'ran commands');if(web)add('Searched the web','searched the web');if(images)add('Viewed images','viewed images');if(!parts.length&&failed)return'Activity failed';return joinActivityParts(parts)}
function completedActivityPrimaryItem(items){const summaries=items.map(item=>({item,data:summarizeActivity(item)})),find=predicate=>summaries.find(predicate)?.item;return find(({item,data})=>item.type==='fileChange'&&data.tone!=='error')||find(({data})=>['read','search','list'].includes(data.category)&&data.tone!=='error')||find(({data})=>data.category==='command'&&data.tone!=='error')||find(({item,data})=>item.type==='webSearch'&&data.tone!=='error')||find(({data})=>data.category==='image'&&data.tone!=='error')||items.find(item=>summarizeActivity(item).tone==='error')||items[0]}
function setActivitySummaryIcon(activity,item){const holder=activity.querySelector('.activity-summary-icon'),icon=item&&activityIconName(item);if(holder){holder.hidden=!icon;holder.innerHTML=icon?codexIcon(icon):''}}
function commandRowSummary(item,data,expanded){if(data.active)return data.label;const interrupted=item.executionStatus==='interrupted'||item.status==='interrupted'||item.status==='cancelled',command=commandText(item);if(expanded)return interrupted?'Stopped command':'Ran command';return`${interrupted?'Stopped':'Ran'}${command?` ${command}`:' command'}`}
function updateCommandRowSummary(row,item,data,expanded=row.classList.contains('expanded')){const summary=row.querySelector('.activity-name');if(summary)summary.textContent=commandRowSummary(item,data,expanded)}
function updateActivitySummary(activity){const turn=activity.closest('[data-turn-id]'),turnId=turn?.dataset.turnId,allItems=state.activityItems.get(turnId),rows=[...activity.querySelectorAll('.activity-item')],items=rows.map(row=>allItems?.get(row.dataset.itemId)).filter(Boolean),summary=activity.querySelector('.activity-summary-copy');if(!turn||!summary)return;activity.classList.toggle('single',items.length===1);const activeItem=items.findLast?.(item=>summarizeActivity(item).active)||[...items].reverse().find(item=>summarizeActivity(item).active),savedOpen=savedActivityGroupExpansion(activity);if(activeItem){const data=summarizeActivity(activeItem);setActivitySummaryIcon(activity,activeItem);summary.textContent=data.label;summary.classList.add('loading-shimmer');activity.classList.add('active');setActivityGroupOpen(activity,items.length===1||(savedOpen??true))}else{setActivitySummaryIcon(activity,completedActivityPrimaryItem(items));summary.textContent=completedActivitySummary(items);summary.classList.remove('loading-shimmer');activity.classList.remove('active');setActivityGroupOpen(activity,items.length===1||(savedOpen??false))}syncWorkedForDivider(turnId)}
function addActivity(item,activity,id=activityItemId(item)){const data=summarizeActivity(item),turn=activity.closest('[data-turn-id]'),turnId=turn.dataset.turnId,items=state.activityItems.get(turnId)||new Map,box=activity.querySelector('.activity-items');items.set(id,item);state.activityItems.set(turnId,items);let row=box.querySelector(`[data-item-id="${CSS.escape(id)}"]`);if(!row){row=document.createElement('div');row.className='activity-item entering';row.dataset.itemId=id;box.append(row);const out=document.createElement('div');out.className='activity-output';box.append(out)}const imageView=item.type==='imageView',reasoning=item.type==='reasoning',command=item.type==='commandExecution'&&data.category==='command',fileChange=item.type==='fileChange',wasActive=row.dataset.activityWasActive==='true',savedExpanded=savedActivityItemExpansion(row),existingExpanded=row.dataset.expansionInitialized?row.classList.contains('expanded'):imageView,expanded=reasoning?(data.active?true:wasActive?false:(savedExpanded??existingExpanded)):(savedExpanded??existingExpanded);row.dataset.expansionInitialized='true';row.dataset.activityWasActive=String(data.active);row.className=`activity-item ${command?'command-activity ':''}${reasoning?'reasoning-activity ':''}${imageView?'image-activity ':''}${fileChange?'file-change-activity ':''}${data.active?'active':'settled'} ${data.tone}`;if(command){state.motion.get(row)?.destroy();state.motion.delete(row);row.innerHTML=`<span class="activity-command-icon">${icons.terminal}</span><div class="activity-copy"><div class="activity-name ${data.active?'loading-shimmer':''}">${escapeHtml(commandRowSummary(item,data,expanded))}</div></div><span class="activity-command-chevron">${icons.chevron}</span>`}else if(reasoning){state.motion.get(row)?.destroy();state.motion.delete(row);row.innerHTML=`<div class="activity-copy"><div class="activity-name ${data.active?'loading-shimmer':''}">${escapeHtml(t(data.label))}</div></div><span class="activity-reasoning-chevron">${icons.chevron}</span>`}else{const detail=shortPath(data.detail||'');row.innerHTML=`${motionIcon(data.animation)}<div class="activity-copy"><div class="activity-name ${data.active?'loading-shimmer':''}"><span class="activity-label">${escapeHtml(t(data.label))}</span>${detail?` <span class="activity-detail">${escapeHtml(detail)}</span>`:''}</div></div><span class="activity-result">${fileChange?icons.chevron:''}</span>`}const out=row.nextElementSibling;renderActivityOutput(out,item,data);const reasoningOutput=reasoning&&!!activityOutput(item),expandable=imageView||command||fileChange||(reasoning&&!data.active&&reasoningOutput)||(!reasoning&&!isExplorationActivity(item,data)&&!!activityOutput(item));if(reasoning&&data.active&&reasoningOutput){row.removeAttribute('role');row.removeAttribute('aria-expanded');row.tabIndex=-1;row.classList.add('expanded')}else if(expandable){row.setAttribute('role','button');row.tabIndex=0;setActivityExpanded(row,expanded)}else{row.removeAttribute('role');row.removeAttribute('aria-expanded');row.tabIndex=-1;row.classList.remove('expanded')}row.onclick=expandable?()=>{const next=!row.classList.contains('expanded');setActivityExpanded(row,next,true);if(command)updateCommandRowSummary(row,item,data,next)}:null;row.onkeydown=expandable?event=>{if(event.key==='Enter'||event.key===' '){event.preventDefault();row.click()}}:null;if(!command&&!reasoning){if(data.active)mountMotion(row,data.animation);else stopMotion(row,data.tone)}updateActivitySummary(activity)}
function diffForTurn(turnId){return state.turnDiffs.get(turnId)||null}
function recordTurnReview(turnId,raw,source='fileChange'){if(!turnId||!raw)return null;const existing=state.turnDiffs.get(turnId);if(source!=='native'&&existing?.source==='native')return existing;const review=parseUnifiedDiff(raw);if(!review.hasChanges)return null;review.turnId=turnId;review.raw=raw;review.source=source;state.turnDiffs.set(turnId,review);state.activeReview=review;$('#reviewTab').hidden=false;renderChanges();return review}
function syncTurnReviewFromItems(turnId){const items=state.activityItems.get(turnId),changes=items?[...items.values()].flatMap(item=>item?.type==='fileChange'&&Array.isArray(item.changes)?item.changes:[]):[],raw=unifiedDiffFromFileChanges(changes);if(raw)recordTurnReview(turnId,raw)}
function saveReviewPreferences(){profileStorage.setItem('codex-webui-review-preferences',JSON.stringify(reviewPreferences))}
function reviewLineHtml(line){if(!line)return '<div class="review-line empty"><span class="review-sign"></span><code></code></div>';return `<div class="review-line ${line.type}"><span class="review-sign">${line.type==='add'?'+':line.type==='delete'?'−':' '}</span><code>${escapeHtml(line.text)}</code></div>`}
function reviewHunkHtml(hunk){if(reviewPreferences.mode==='split'){return `<div class="review-split-lines">${splitDiffHunk(hunk).map(row=>`<div class="review-split-row"><div class="review-side old">${reviewLineHtml(row.left)}</div><div class="review-side new">${reviewLineHtml(row.right)}</div></div>`).join('')}</div>`}return `<div class="review-lines">${hunk.lines.map(reviewLineHtml).join('')}</div>`}
function syncReviewControls(review){const has=!!review?.hasChanges;$('#reviewMode').disabled=!has;$('#reviewWrap').disabled=!has;$('#reviewExpand').disabled=!has;$('#reviewPatch').disabled=!has||!state.active?.id||!review?.turnId;$('#reviewMode').title=reviewPreferences.mode==='unified'?'Switch to split diff':'Switch to unified diff';$('#reviewWrap').title=reviewPreferences.wrap?'Disable word wrap':'Enable word wrap';$('#reviewExpand').title=reviewPreferences.expanded?'Collapse all diffs':'Expand all diffs';$('#reviewPatch').title=reviewPatchState==='undo'?'Undo changes':'Reapply changes';$('#reviewPatch').innerHTML=codexIcon(reviewPatchState==='undo'?'undo':'redo')}
function renderChanges(){const list=$('#changeList'),review=state.activeReview||[...state.turnDiffs.values()].at(-1)||null,reviewVisible=document.body.classList.contains('side-panel-open')&&!$('#reviewPanelContent').hidden;document.body.classList.toggle('review-split-open',reviewVisible&&reviewPreferences.mode==='split'&&!!review?.hasChanges&&innerWidth>1200);list.dataset.mode=reviewPreferences.mode;list.classList.toggle('wrap',reviewPreferences.wrap);if(review?.hasChanges){$('#changeCount').textContent=review.fileCount;$('#changeSummary').textContent=`${review.fileCount} changed file${review.fileCount===1?'':'s'}`;$('#reviewStats').innerHTML=`<span class="plus">+${review.linesAdded}</span><span class="minus">−${review.linesDeleted}</span>`;list.innerHTML='';for(const file of review.files){const section=document.createElement('section');section.className='review-file';section.dataset.path=file.path;section.innerHTML=`<button class="review-file-head" aria-expanded="${reviewPreferences.expanded}">${codexIcon('chevronDown','review-chevron')}<span class="review-file-name">${escapeHtml(shortPath(file.path))}</span><span class="review-file-stats"><span class="plus">+${file.linesAdded}</span><span class="minus">−${file.linesDeleted}</span></span></button><div class="review-hunks"${reviewPreferences.expanded?'':' hidden'}></div>`;const body=section.querySelector('.review-hunks');for(const hunk of file.hunks){const h=document.createElement('div');h.className='review-hunk';h.innerHTML=`<div class="review-hunk-head">${escapeHtml(hunk.header)}</div>${reviewHunkHtml(hunk)}`;body.append(h)}section.querySelector('.review-file-head').onclick=e=>{const open=e.currentTarget.getAttribute('aria-expanded')==='true';e.currentTarget.setAttribute('aria-expanded',String(!open));body.hidden=open};list.append(section)}syncReviewControls(review);return}$('#reviewStats').textContent='';$('#changeCount').textContent=state.changes.size;$('#changeSummary').textContent=state.changes.size?`${state.changes.size} changed file${state.changes.size===1?'':'s'}`:'No changes yet';list.innerHTML='';for(const [path,ch] of state.changes){const el=document.createElement('div');el.className='change-item';el.innerHTML=`<div class="change-path">${icons.file}<span>${escapeHtml(shortPath(path))}</span></div><div class="change-stats"><span class="plus">+${ch.additions||0}</span> <span class="minus">−${ch.deletions||0}</span></div>`;list.append(el)}if(!state.changes.size)list.innerHTML='<div class="panel-empty">Changes made by Codex will appear here.</div>';syncReviewControls(null)}
async function applyActiveReviewPatch(){const review=state.activeReview;if(!review?.turnId||!state.active?.id)return;const action=reviewPatchState,button=$('#reviewPatch');button.disabled=true;button.innerHTML=codexIcon('loaderCircle','review-loading');try{const response=await fetch(profilePath('/api/review/patch'),{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({threadId:state.active.id,turnId:review.turnId,action})}),result=await response.json();if(!response.ok)throw new Error(result.error||'Review patch failed');reviewPatchState=action==='undo'?'reapply':'undo';toast(action==='undo'?'Changes reverted':'Changes reapplied')}catch(error){toast(error.message)}finally{syncReviewControls(review)}}
function applyTerminalInteraction(p){const itemId=String(p.itemId),current=state.activityItems.get(p.turnId)?.get(itemId);if(current?.type!=='commandExecution')return;let buffer=current.terminalInputBuffer||'',commands=[];for(const char of String(p.stdin||'')){if(char==='\r'||char==='\n'){const command=buffer.trim();if(command)commands.push(command);buffer='';continue}if(char==='\u0003'){buffer='';continue}if(char==='\b'||char==='\u007f'){buffer=buffer.slice(0,-1);continue}buffer+=char}const actions=[...(current.commandActions||[]),...commands.map(command=>({type:'unknown',command}))];upsertItem({...current,status:'inProgress',terminalInputBuffer:buffer,commandActions:actions},p.turnId)}

function isActiveThreadEvent(p){return Boolean(state.active?.id)&&(!p.threadId||p.threadId===state.active.id)}
function onNotification(method,p){
  if((method.startsWith('item/')||method.startsWith('turn/')||(method==='error'&&(p.threadId||p.turnId)))&&!isActiveThreadEvent(p))return;
  if(method==='account/updated')loadAccount(true);
  else if(method==='account/rateLimits/updated'){state.accountUsage={rateLimits:p.rateLimits,rateLimitsByLimitId:null};if(settingsRoutePage()==='usage')renderAccountUsage()}
  else if(method==='thread/started'){prependThread(p.thread)}
  else if(method==='thread/name/updated'){const name=p.threadName??p.name??null,thread=state.threads.find(item=>item.id===p.threadId);if(thread)thread.name=name;if(state.active?.id===p.threadId)state.active.name=name;renderThreads();renderHeader()}
  else if(method==='thread/deleted'){removeThreadFromState(p.threadId);if(pendingDeleteThread?.id===p.threadId){if($('#threadDeleteDialog').open)$('#threadDeleteDialog').close();pendingDeleteThread=null}}
  else if(method==='serverRequest/resolved')forgetPendingServerRequest(p.requestId);
  else if(method==='thread/queue/changed'){if(p.threadId===state.active?.id)void syncThreadQueue(p.threadId)}
  else if(method==='turn/started'){if(!p.threadId||p.threadId===state.active?.id){const turnId=p.turn?.id||'';if(p.turn)syncTurnSnapshot(p.turn,p.threadId||state.active?.id);setActiveTurnId(turnId);ensureReasoningProgress(turnId)}scheduleActiveThreadSync(0)}
  else if(method==='item/started')upsertItem({...p.item,status:'inProgress'},p.turnId);
  else if(method==='item/completed'){const status=['failed','declined','interrupted','cancelled','canceled'].includes(p.item?.status)?p.item.status:'completed';upsertItem({...p.item,status},p.turnId)}
  else if(method==='item/agentMessage/delta'){let el=state.items.get(p.itemId);if(!el){upsertItem({id:p.itemId,type:'agentMessage',text:''},p.turnId);el=state.items.get(p.itemId)}const body=el.querySelector('.message-text');body.dataset.raw=(body.dataset.raw||'')+p.delta;body.innerHTML=renderAssistantMarkdown(body.dataset.raw,{cwd:imageCwd()});scrollBottom()}
  else if(method==='item/reasoning/summaryPartAdded')upsertReasoningDelta(p,null);
  else if(method==='item/reasoning/summaryTextDelta')upsertReasoningDelta(p,'summary');
  else if(method==='item/reasoning/textDelta')upsertReasoningDelta(p,'content');
  else if(method==='item/commandExecution/outputDelta'){const turn=state.turns.get(p.turnId),row=turn?.querySelector(`[data-item-id="${CSS.escape(p.itemId)}"]`),item=state.activityItems.get(p.turnId)?.get(String(p.itemId));if(item)item.aggregatedOutput=(item.aggregatedOutput||'')+(p.delta||'');if(row){const target=row.nextElementSibling.querySelector('.command-shell-output pre')||row.nextElementSibling;target.textContent=(target.classList.contains('empty')?'':target.textContent||'')+(p.delta||'');target.classList.remove('empty')}}
  else if(method==='item/commandExecution/terminalInteraction')applyTerminalInteraction(p)
  else if(method==='item/fileChange/outputDelta'){const itemId=String(p.itemId),current=state.activityItems.get(p.turnId)?.get(itemId),item=current?.type==='fileChange'?{...current,status:'inProgress'}:{id:itemId,type:'fileChange',status:'inProgress',changes:[]};item.aggregatedOutput=(item.aggregatedOutput||'')+(p.delta||'');upsertItem(item,p.turnId)}
  else if(method==='item/fileChange/patchUpdated'){const itemId=String(p.itemId),current=state.activityItems.get(p.turnId)?.get(itemId),item=current?.type==='fileChange'?{...current,status:'inProgress',changes:p.changes||[]}:{id:itemId,type:'fileChange',status:'inProgress',changes:p.changes||[]};upsertItem(item,p.turnId)}
  else if(method==='turn/diff/updated'){if(p.threadId&&state.active?.id&&p.threadId!==state.active.id)return;recordTurnReview(p.turnId,p.diff||'','native')}
  else if(method==='turn/completed'){const currentThread=!p.threadId||p.threadId===state.active?.id;if(currentThread&&p.turn)syncTurnSnapshot(p.turn,p.threadId||state.active?.id);else if(currentThread&&(!p.turn?.id||activeTurnId()===p.turn.id))setActiveTurnId('');if(currentThread&&p.turn?.id){finalizeReasoningGroups(p.turn.id,p.threadId||state.active?.id);syncWorkedForDivider(p.turn.id,turnDurationMs(p.turn),p.turn.status||'completed');void startNextQueuedSubmission()}scheduleActiveThreadSync(0);refreshThreadsSoon()}
  else if(method==='thread/tokenUsage/updated'){const threadId=p.threadId||state.active?.id;if(threadId&&p.tokenUsage)state.tokenUsage.set(threadId,p.tokenUsage);if(threadId===state.active?.id){ensureReasoningMarkerFromUsage(p.turnId,p.tokenUsage,true,threadId);renderContextUsage()}}
  else if(method==='thread/status/changed'){if(p.threadId===state.active?.id){state.active.status=p.status;scheduleActiveThreadSync(0)}refreshThreadsSoon()}
  else if(method==='error'){const message=p.error?.message||p.message||'Codex error',currentThread=!p.threadId||p.threadId===state.active?.id;if(currentThread&&p.turnId&&!p.willRetry){ensureTurnTimeline(p.turnId);syncWorkedForDivider(p.turnId,undefined,'failed',typeof p.error==='object'?p.error:{message});scheduleActiveThreadSync(0)}toast(message)}
}
function upsertReasoningDelta(p,field){const itemId=String(p.itemId),turnState=reasoningTurnState(p.turnId),groupId=turnState?.itemToGroup.get(itemId),current=groupId&&turnState?.groups.get(groupId)?.items.get(itemId),item=current?.type==='reasoning'?{...current,status:'inProgress'}:{id:itemId,type:'reasoning',status:'inProgress',summary:[],content:[]};if(field){const index=field==='summary'?(p.summaryIndex??0):(p.contentIndex??0),parts=Array.isArray(item[field])?[...item[field]]:[];while(parts.length<=index)parts.push('');parts[index]=(parts[index]||'')+(p.delta||'');item[field]=parts}upsertItem(item,p.turnId);scrollBottom()}
function removeUnusedReasoningProgress(turnId){const turnState=reasoningTurnState(turnId),id=reasoningProgressId(turnId),group=turnState?.groups.get(id);if(!group||group.tokens>0||[...group.items.values()].some(item=>!item.synthetic))return;removeReasoningProgress(turnId)}
function finalizeReasoningGroups(turnId,threadId=state.active?.id){const turnState=reasoningTurnState(turnId);if(!turnState)return;turnState.activeGroupId=null;for(const group of turnState.groups.values()){if(!group.settled)group.settled=true;if([...group.items.values()].some(item=>!item.synthetic)||group.tokens>0)upsertItem(reasoningGroupItem(group,turnId),turnId)}removeUnusedReasoningProgress(turnId);persistReasoningGroups(threadId,turnId)}
function ensureReasoningMarkerFromUsage(turnId,tokenUsage,persist=false,threadId=state.active?.id){const reasoningTokens=Number(tokenUsage?.last?.reasoningOutputTokens||0);if(!turnId)return;let turnState=reasoningTurnState(turnId),group=turnState?.groups.get(turnState.activeGroupId)||[...(turnState?.groups.values()||[])].findLast(candidate=>!candidate.settled);if(!group){ensureReasoningProgress(turnId);turnState=reasoningTurnState(turnId);group=turnState?.groups.get(turnState.activeGroupId)}if(!group)return;group.tokens=Math.max(0,reasoningTokens);group.settled=true;turnState.activeGroupId=null;if(group.tokens>0||[...group.items.values()].some(item=>!item.synthetic))upsertItem(reasoningGroupItem(group,turnId),turnId);else removeUnusedReasoningProgress(turnId);if(persist)persistReasoningGroups(threadId,turnId)}
function setApprovalWaiting(group,itemId,waiting){if(!group)return;const row=itemId?group.querySelector(`[data-item-id="${CSS.escape(itemId)}"]`):null,summary=group.querySelector('.activity-summary-copy');group.classList.toggle('waiting-approval',waiting);if(waiting){summary.textContent='Waiting for approval';summary.classList.remove('loading-shimmer');if(row){row.querySelector('.activity-name')?.classList.remove('loading-shimmer');state.motion.get(row)?.pause()}}else{if(row){const item=state.activityItems.get(group.closest('[data-turn-id]')?.dataset.turnId)?.get(String(itemId)),active=item&&summarizeActivity(item).active;row.querySelector('.activity-name')?.classList.toggle('loading-shimmer',Boolean(active));if(active)state.motion.get(row)?.play();else state.motion.get(row)?.pause()}updateActivitySummary(group)}}
function approvalIcon(kind){return kind==='network'?codexIcon('globe'):kind==='patch'?codexIcon('fileDiff'):kind==='permission'?codexIcon('shield'):codexIcon('terminal')}
function approvalBody(model,p){if(model.kind==='exec'||model.kind==='network')return `<div class="approval-command"><code>${escapeHtml(p.command||model.title)}</code></div>`;if(model.kind==='patch'){const review=diffForTurn(p.turnId);return review?.hasChanges?`<button type="button" class="approval-review-link">${codexIcon('fileDiff')}<span>Review ${review.fileCount} changed file${review.fileCount===1?'':'s'}</span><span class="plus">+${review.linesAdded}</span><span class="minus">−${review.linesDeleted}</span></button>`:''}return permissionRows(p.permissions).map(row=>`<div class="permission-row"><span>${escapeHtml(row.label)}</span><code>${escapeHtml(shortPath(row.value))}</code></div>`).join('')}
function serverRequestActivity(params,create=false){
  const turn=state.turns.get(params.turnId),row=params.itemId?turn?.querySelector(`[data-item-id="${CSS.escape(String(params.itemId))}"]`):null;
  return row?.closest('[data-agent-activity-group]')||(create?ensureActivity(params.turnId||'approval',$('#conversation'),params.itemId):state.activities.get(params.turnId));
}
function forgetPendingServerRequest(id,expected=null){
  const request=state.pendingServerRequests.get(id);if(expected&&request!==expected)return;
  state.pendingServerRequests.delete(id);
  const card=state.requestCards.get(id);state.requestCards.delete(id);
  if(request&&isActiveThreadEvent(request.params||{}))setApprovalWaiting(serverRequestActivity(request.params||{}),request.params?.itemId,false);
  if(card?.isConnected)removeApprovalCard(card);
}
function clearPendingServerRequests(){
  for(const id of [...state.pendingServerRequests.keys()])forgetPendingServerRequest(id);
}
function renderPendingServerRequests(){
  for(const request of state.pendingServerRequests.values())void onServerRequest(request);
}
async function onServerRequest(req){
  // The server replays these before startup has restored the active thread.
  // Keep the original request until it is answered or explicitly resolved.
  const pending=state.pendingServerRequests.get(req.id);
  if(pending)req=pending;else state.pendingServerRequests.set(req.id,req);
  const p=req.params||{};if(!isActiveThreadEvent(p))return;
  const existing=state.requestCards.get(req.id);
  if(existing?.isConnected){setApprovalWaiting(serverRequestActivity(p),p.itemId,true);return}
  if(existing)state.requestCards.delete(req.id);
  if(!['item/commandExecution/requestApproval','item/fileChange/requestApproval','item/permissions/requestApproval'].includes(req.method)){
    void respondToCodex(req.id,null,{code:-32601,message:'Unsupported request'})
      .then(()=>forgetPendingServerRequest(req.id,req))
      .catch(error=>{if(!error?.silentTransportSwitch)toast(error.message)});
    return;
  }
  if(shouldNotifyApproval({following:state.followConversationOutput,pageFocused:document.visibilityState==='visible'&&document.hasFocus()}))playApprovalAlert();
  const root=$('#conversation'),approvalItem={id:p.itemId||'',type:'commandExecution'};
  root.querySelector('#emptyState')?.remove();
  if(p.turnId&&!timelineItemAlreadyRendered(approvalItem,p.turnId,null))demoteFinalResponses(p.turnId,root);
  // A card can be restored while history is still loading. Avoid creating a
  // placeholder timeline that would cause the initial page to skip this turn.
  const group=serverRequestActivity(p,!state.history||state.history.initialized),model=buildApprovalModel(req),card=document.createElement('section');
  card.className='approval-card';card.dataset.codexApprovalSurface='';
  card.innerHTML=`<div class="approval-content"><div class="approval-identity">${approvalIcon(model.kind)}<span>${escapeHtml(model.identity)}</span></div><div class="approval-title">${escapeHtml(model.title)}</div>${model.subtitle?`<div class="approval-subtitle">${escapeHtml(shortPath(model.subtitle))}</div>`:''}${model.reason?`<div class="approval-reason"><span>Reason</span><p>${escapeHtml(model.reason)}</p></div>`:''}</div><div class="approval-body">${approvalBody(model,p)}</div><form class="approval-actions">${model.leading?`<button type="button" class="approval-leading">${escapeHtml(model.leading.label)}</button>`:''}<div class="approval-actions-main"><button type="button" class="approval-deny">${escapeHtml(model.deny.label)}</button>${model.scoped?`<div class="approval-split"><button type="submit" class="approval-primary">${escapeHtml(model.primary.label)}</button><button type="button" class="approval-menu-toggle" aria-label="Approval options" aria-expanded="false">${codexIcon('chevronDown')}</button><div class="approval-menu" hidden><button type="button" class="approval-scoped">${escapeHtml(model.scoped.label)}</button></div></div>`:`<button type="submit" class="approval-primary">${escapeHtml(model.primary.label)}</button>`}</div></form>`;
  approvalCardHost(root).append(card);pendingMessageList(root,false);state.requestCards.set(req.id,card);setApprovalWaiting(group,p.itemId,true);
  const answer=async(decision)=>{
    if(card.getAttribute('aria-busy')==='true')return;
    card.setAttribute('aria-busy','true');card.querySelectorAll('button').forEach(button=>button.disabled=true);
    try{await respondToCodex(req.id,model.kind==='permission'?decision:{decision});forgetPendingServerRequest(req.id,req)}
    catch(error){
      if(state.pendingServerRequests.get(req.id)!==req||!card.isConnected)return;
      card.removeAttribute('aria-busy');card.querySelectorAll('button').forEach(button=>button.disabled=false);setApprovalWaiting(serverRequestActivity(p),p.itemId,true);
      if(!error?.silentTransportSwitch)toast(error.message);
    }
  };
  card.querySelector('form').onsubmit=event=>{event.preventDefault();void answer(model.primary.decision)};
  card.querySelector('.approval-deny').onclick=()=>void answer(model.deny.decision);
  card.querySelector('.approval-scoped')?.addEventListener('click',()=>void answer(model.scoped.decision));
  card.querySelector('.approval-leading')?.addEventListener('click',()=>void answer(model.leading.decision));
  card.querySelector('.approval-review-link')?.addEventListener('click',()=>openReviewPanel(diffForTurn(p.turnId)));
  const menuToggle=card.querySelector('.approval-menu-toggle'),menu=card.querySelector('.approval-menu');
  menuToggle?.addEventListener('click',()=>{const open=menu.hidden;menu.hidden=!open;menuToggle.setAttribute('aria-expanded',String(open))});
  card.querySelector('.approval-primary')?.focus({preventScroll:true});scrollBottom();
}

const slashCommandCatalog=[
  {id:'model',title:'Model',description:'Choose model and reasoning effort',icon:'wrench'},
  {id:'plan',title:'Plan mode',description:'Turn plan mode on',icon:'list'},
  {id:'project',title:'Project',description:'Choose project for new tasks',icon:'folderOpen'},
  {id:'reasoning',title:'Reasoning',description:'Choose reasoning effort',icon:'wrench'},
  {id:'init',title:'Init',description:'Create an AGENTS.md file with instructions for Codex',icon:'file'},
  {id:'mcp',title:'MCP',description:'Show MCP server status',icon:'wrench'},
  {id:'compact',title:'Compact',description:"Compact this task's context",icon:'list',requiresThread:true},
  {id:'status',title:'Status',description:'Show task id, context usage, and rate limits',icon:'info',requiresThread:true},
];
function closeComposerAutocomplete(){const menu=$('#composerAutocomplete');autocompleteState.requestId++;menu.hidden=true;menu.replaceChildren();delete menu.dataset.type;autocompleteState.match=null;autocompleteState.items=[];autocompleteState.selected=0;autocompleteState.message=''}
function renderComposerAutocomplete(){const menu=$('#composerAutocomplete'),items=autocompleteState.items;menu.innerHTML='';menu.dataset.type=autocompleteState.match?.type||'';menu.setAttribute('aria-label',autocompleteState.match?.type==='slash'?'Slash command menu':'Mention menu');if(!items.length){const empty=document.createElement('div');empty.className='autocomplete-empty';empty.textContent=autocompleteState.message||(autocompleteState.match?.type==='mention'?'Type to search for files':'No commands');menu.append(empty)}else for(const[index,item]of items.entries()){const button=document.createElement('button');button.type='button';button.className='autocomplete-item'+(index===autocompleteState.selected?' selected':'');button.dataset.autocompleteId=item.id;button.role='option';button.setAttribute('aria-selected',String(index===autocompleteState.selected));button.innerHTML=`${codexIcon(item.icon||'file')}<span class="autocomplete-copy"><strong class="autocomplete-title">${escapeHtml(item.title)}</strong><small class="autocomplete-description">${escapeHtml(item.description)}</small></span>`;button.onpointerdown=event=>event.preventDefault();button.onclick=()=>selectComposerAutocomplete(index);menu.append(button)}menu.hidden=false}
function currentComposerCwd(){if(state.projectless&&!state.active)return'';const path=state.active?.cwd||$('#projectPath').textContent||state.config.defaultCwd;return path.startsWith('~')?state.config.home+path.slice(1):path}
async function searchMentionSuggestions(match){const query=match.query.trim(),requestId=++autocompleteState.requestId;if(!query){autocompleteState.items=[];autocompleteState.message=state.projectless&&!state.active?'Choose a project to mention files':'Type to search for files';renderComposerAutocomplete();return}const tasks=state.threads.filter(thread=>titleOf(thread).toLowerCase().includes(query.toLowerCase())).slice(0,5).map(thread=>({id:`task:${thread.id}`,source:'task',threadId:thread.id,title:titleOf(thread),description:`Task · ${shortPath(thread.cwd)}`,icon:'messageSquare'})),cwd=currentComposerCwd();if(!cwd){autocompleteState.items=[{id:'choose-project',source:'action',title:'Choose project',description:'Select a project to mention files',icon:'folderOpen'},...tasks];autocompleteState.selected=0;autocompleteState.message='';renderComposerAutocomplete();return}autocompleteState.items=[];autocompleteState.message='Searching files…';renderComposerAutocomplete();try{const response=await fetch(`/api/files/search?cwd=${encodeURIComponent(cwd)}&query=${encodeURIComponent(query)}`,{cache:'no-store'}),data=await response.json();if(!response.ok)throw new Error(data.error||'File search unavailable');if(requestId!==autocompleteState.requestId||autocompleteState.match?.type!=='mention'||autocompleteState.match.query!==match.query)return;const files=(data.items||[]).map(item=>{const parts=item.path.split('/');return{id:`${item.kind}:${item.path}`,source:item.kind,path:item.path,title:parts.at(-1),description:parts.length>1?parts.slice(0,-1).join('/'):(item.kind==='folder'?'Folder':'File'),icon:item.kind==='folder'?'folderOpen':'file'}});autocompleteState.items=[...files,...tasks];autocompleteState.selected=0;autocompleteState.message=autocompleteState.items.length?'':'No files or tasks found';renderComposerAutocomplete()}catch(error){if(requestId!==autocompleteState.requestId)return;autocompleteState.items=tasks;autocompleteState.message=tasks.length?'':error.message;renderComposerAutocomplete()}}
function updateComposerAutocomplete(){const input=$('#prompt'),match=getComposerAutocomplete(input.value,input.selectionStart??input.value.length);if(!match){closeComposerAutocomplete();return}autocompleteState.match=match;autocompleteState.selected=0;if(match.type==='slash'){autocompleteState.requestId++;const query=match.query.trim().toLowerCase();autocompleteState.items=slashCommandCatalog.filter(item=>(!item.requiresThread||state.active)&&(item.id.includes(query)||item.title.toLowerCase().includes(query)));autocompleteState.message='';renderComposerAutocomplete();return}searchMentionSuggestions(match)}
function moveComposerAutocomplete(delta){if(!autocompleteState.items.length)return;autocompleteState.selected=(autocompleteState.selected+delta+autocompleteState.items.length)%autocompleteState.items.length;renderComposerAutocomplete()}
function setPlanMode(active){state.planMode=Boolean(active);refreshComposerPlaceholder();syncPermissionControl()}
function applyAutocompleteToken(match,replacement){const input=$('#prompt'),result=applyComposerSuggestion(input.value,match,replacement);input.value=result.text;input.setSelectionRange(result.cursor,result.cursor);resizePrompt()}
function renderContextTray(){const tray=$('#composerContextTray');tray.innerHTML='';for(const mention of state.composerMentions){const chip=document.createElement('div');chip.className='composer-context-chip';chip.dataset.contextId=mention.id;chip.innerHTML=`${codexIcon(mention.icon||'file')}<span>${escapeHtml(mention.title)}</span><button type="button" aria-label="Remove ${escapeHtml(mention.title)}">${codexIcon('x')}</button>`;chip.querySelector('button').onclick=()=>{state.composerMentions=state.composerMentions.filter(item=>item.id!==mention.id);renderContextTray()};tray.append(chip)}tray.hidden=!state.composerMentions.length}
function selectComposerAutocomplete(index=autocompleteState.selected){const item=autocompleteState.items[index],match=autocompleteState.match;if(!item||!match)return;const id=item.id;if(item.source==='action'&&id==='choose-project'){closeComposerAutocomplete();openFolderPicker()}else if(item.source==='file'||item.source==='folder'){applyAutocompleteToken(match,`@${item.path}`);if(!state.composerMentions.some(mention=>mention.id===item.id))state.composerMentions.push({...item});renderContextTray();closeComposerAutocomplete()}else if(item.source==='task'){applyAutocompleteToken(match,`@${item.title}`);if(!state.composerMentions.some(mention=>mention.id===item.id))state.composerMentions.push({...item});renderContextTray();closeComposerAutocomplete()}else{if(id==='init')applyAutocompleteToken(match,'/init');closeComposerAutocomplete();if(id==='plan'){setPlanMode(!state.planMode);$('#prompt').value='';resizePrompt()}else if(id==='model'){ $('#prompt').value='';resizePrompt();openModelMenu()}else if(id==='reasoning'){ $('#prompt').value='';resizePrompt();openModelMenu()}else if(id==='project'){ $('#prompt').value='';resizePrompt();openFolderPicker()}else if(id==='mcp'){ $('#prompt').value='';resizePrompt();toast('MCP status requires the native desktop status surface.')}else if(id==='compact'){ $('#prompt').value='';resizePrompt();toast('Compact requires the native desktop command bridge.')}else if(id==='status'){ $('#prompt').value='';resizePrompt();toast(state.active?.id?`Task ${state.active.id}`:'No active task')}}requestAnimationFrame(()=>$('#prompt').focus())}
function handlePromptInput(){resizePrompt();updateComposerAutocomplete()}
function handlePromptKeydown(event){if(event.key==='Enter'&&!event.shiftKey&&(event.ctrlKey||event.metaKey)){event.preventDefault();closeComposerAutocomplete();void submitPrompt({preventDefault(){},immediate:true});return}const open=!$('#composerAutocomplete').hidden;if(open){if(event.key==='ArrowDown'||event.key==='ArrowUp'){event.preventDefault();moveComposerAutocomplete(event.key==='ArrowDown'?1:-1);return}if((event.key==='Enter'&&!event.shiftKey)||event.key==='Tab'){event.preventDefault();selectComposerAutocomplete();return}if(event.key==='Escape'){event.preventDefault();closeComposerAutocomplete();return}}if(event.key==='Enter'&&!event.shiftKey){event.preventDefault();$('#composer').requestSubmit()}}
async function resumeActiveThread(){const threadId=state.active?.id;if(!threadId)return null;const resumed=await rpc('thread/resume',{threadId,excludeTurns:true});if(state.active?.id!==threadId)throw transportSwitchError();state.active={...state.active,...resumed.thread,turns:state.active.turns};renderHeader();return resumed}
function prependThread(thread){state.threads=[thread,...state.threads.filter(existing=>existing.id!==thread.id)];renderThreads()}
async function forkConversationAt(turnId,button){
  const threadId=state.active?.id;if(!threadId||!turnId||activeTurnId())return;button.disabled=true;button.setAttribute('aria-busy','true');
  try{const result=await rpc('thread/fork',{threadId,lastTurnId:turnId,excludeTurns:true,deferGoalContinuation:true}),thread=result.thread;if(!await openThread(thread.id,thread))throw new Error(t('Could not fork this conversation'));prependThread({...thread,...state.active});toast(t('Fork created'))}
  catch(error){if(!error?.silentTransportSwitch)toast(error?.message||t('Could not fork this conversation'),4200);if(button.isConnected){button.disabled=false;button.removeAttribute('aria-busy')}}
}
async function revertEditedThread(threadId,turnId,isCurrent){
  const resume=async()=>{await resumeActiveThread();if(!isCurrent())throw transportSwitchError()};
  const needsResume=state.active?.canAcceptDirectInput!==true;
  if(needsResume)await resume();
  try{return await rpc('thread/revert',{threadId,beforeTurnId:turnId})}
  catch(error){
    // A service restart can invalidate a capability cached by the open tab.
    // Retry only a missing runtime, once, after a metadata-only resume.
    if(needsResume||bridgeErrorCode(error)!==THREAD_NOT_FOUND||!isCurrent())throw error;
  }
  await resume();
  return rpc('thread/revert',{threadId,beforeTurnId:turnId});
}
async function submitEditedUserMessage(turn,text){
  const threadId=state.active?.id,turnId=turn.dataset.turnId,form=turn.querySelector('.user-message-editor');
  if(!threadId||!turnId||!text||activeTurnId()||form?.getAttribute('aria-busy')==='true')return;
  const requestId=conversationRequestGate.next();
  form?.setAttribute('aria-busy','true');for(const button of form?.querySelectorAll('button')||[])button.disabled=true;
  const textarea=form?.querySelector('textarea');if(textarea)textarea.disabled=true;
  try{
    const isCurrent=()=>state.active?.id===threadId&&conversationRequestGate.isCurrent(requestId);
    const result=await revertEditedThread(threadId,turnId,isCurrent);
    if(!isCurrent())return;
    const history=createConversationHistory(threadId,result.turnsBackwardsCursor);history.metadataLoaded=true;
    activateConversation({...state.active,...result.thread},history);
    // Rehydrate retained history independently: a slow or failed page must not
    // prevent sending the replacement after the durable revert has succeeded.
    void loadConversationPage(history,true);
    const prompt=$('#prompt');prompt.value=text;resizePrompt();await submitPrompt({preventDefault(){}});
  }catch(error){
    if(state.active?.id!==threadId||!conversationRequestGate.isCurrent(requestId))return;
    if(turn.isConnected){form?.removeAttribute('aria-busy');for(const button of form?.querySelectorAll('button')||[])button.disabled=false;if(textarea)textarea.disabled=false}
    else{const prompt=$('#prompt');prompt.value=text;resizePrompt()}
    if(!error?.silentTransportSwitch)toast(error?.message||t('Could not edit this message'),4200);
  }
}

async function listThreadQueue(threadId){const submissions=[];let cursor;do{const result=await rpc('thread/queue/list',{threadId,cursor,limit:100});submissions.push(...(result.data||[]));cursor=result.nextCursor||null}while(cursor);return submissions}
async function syncThreadQueue(threadId=state.active?.id){if(!threadId||threadId!==state.active?.id)return;const generation=++queueSyncGeneration;try{const submissions=await listThreadQueue(threadId);if(generation!==queueSyncGeneration||threadId!==state.active?.id)return;const seen=new Set,list=pendingMessageList($('#conversation'),submissions.length>0);for(const submission of submissions){const clientUserMessageId=String(submission.clientUserMessageId),record=showPendingMessage({...submission,clientUserMessageId,kind:'queue',queuedSubmissionId:submission.id});seen.add(clientUserMessageId);if(record.status==='pending')list.append(record.element)}for(const[clientId,record]of state.pendingMessages){if(record.kind==='queue'&&record.status==='pending'&&record.queuedSubmissionId&&!seen.has(clientId))removePendingMessage(clientId)}if(!activeTurnId())void startNextQueuedSubmission()}catch{}}
function nextQueuedMessage(){const list=pendingMessageList($('#conversation'),false);if(!list)return null;for(const element of list.children){const record=state.pendingMessages.get(element.dataset.clientUserMessageId);if(record?.kind==='queue'&&record.status==='pending'&&record.queuedSubmissionId)return record}return null}
function queueStartNeedsResume(error){return /resume the thread before starting a queued message/i.test(error?.message||'')}
async function startQueuedSubmission(threadId,queuedSubmissionId){try{return await rpc('thread/queue/start',{threadId,queuedSubmissionId})}catch(error){if(!queueStartNeedsResume(error)||state.active?.id!==threadId)throw error}await resumeActiveThread();return rpc('thread/queue/start',{threadId,queuedSubmissionId})}
async function startNextQueuedSubmission(){const threadId=state.active?.id;if(!threadId||activeTurnId()||queueStartInFlight)return;const record=nextQueuedMessage();if(!record)return;const request={threadId,clientUserMessageId:record.clientUserMessageId};queueStartInFlight=request;record.status='starting';try{const result=await startQueuedSubmission(threadId,record.queuedSubmissionId);if(threadId!==state.active?.id)return;delete record.lastStartError;const turn=result.turn;markPendingMessageAccepted(record.clientUserMessageId,{turnId:turn?.id,kind:'queue'});if(turn)syncTurnSnapshot(turn,threadId);void syncThreadQueue(threadId)}catch(error){if(state.pendingMessages.get(record.clientUserMessageId)===record){record.status='pending';const message=t(threadInputErrorMessage(error));if(record.lastStartError!==message){record.lastStartError=message;toast(message,5200)}}scheduleActiveThreadSync(0)}finally{if(queueStartInFlight===request)queueStartInFlight=null}}
async function steerActiveTurn({threadId,turnId,input,clientUserMessageId}){try{const result=await rpc('turn/steer',{threadId,expectedTurnId:turnId,input,clientUserMessageId});markPendingMessageAccepted(clientUserMessageId,{turnId:result.turnId||turnId,kind:'steer'});return}catch(error){if(bridgeErrorCode(error)!==THREAD_NOT_FOUND||state.active?.id!==threadId)throw error}await resumeActiveThread();const result=await rpc('turn/steer',{threadId,expectedTurnId:turnId,input,clientUserMessageId});markPendingMessageAccepted(clientUserMessageId,{turnId:result.turnId||turnId,kind:'steer'})}
async function interruptActiveTurn(){
  const threadId=state.active?.id,turnId=activeTurnId();if(!threadId||!turnId)return;
  try{
    await rpc('turn/interrupt',{threadId,turnId});
    if(state.active?.id===threadId){const turn=state.turns.get(turnId);if(turn){turn.dataset.interruptionSource='user';syncWorkedForDivider(turnId)}}
  }
  catch(error){if(state.active?.id===threadId&&!error?.silentTransportSwitch)toast(t(threadInputErrorMessage(error)),5200)}
  finally{if(state.active?.id===threadId)scheduleActiveThreadSync(0)}
}
async function submitPrompt(event){event.preventDefault();closeComposerAutocomplete();closePermissionMenu();const input=$('#prompt'),text=input.value.trim(),turnId=activeTurnId(),immediate=Boolean(event.immediate);if(turnId&&!text){await interruptActiveTurn();return}if(!text)return;const mentions=state.composerMentions,inputItems=[{type:'text',text}],clientUserMessageId=createClientUserMessageId();input.value='';state.composerMentions=[];renderContextTray();resizePrompt();const restoreInput=()=>{input.value=text;state.composerMentions=mentions;renderContextTray();resizePrompt()};if(turnId){const threadId=state.active?.id,kind=immediate?'steer':'queue';showPendingMessage({clientUserMessageId,input:inputItems,kind});try{if(!threadId)throw new Error('No active thread');if(immediate)await steerActiveTurn({threadId,turnId,input:inputItems,clientUserMessageId});else{const result=await rpc('thread/queue/add',{threadId,input:inputItems,clientUserMessageId}),record=state.pendingMessages.get(clientUserMessageId);if(record){record.queuedSubmissionId=result.queuedSubmission?.id;record.status='pending'}if(!activeTurnId())void startNextQueuedSubmission()}}catch(error){removePendingMessage(clientUserMessageId);if(state.active?.id===threadId)restoreInput();if(!error?.silentTransportSwitch)toast(t(threadInputErrorMessage(error)),5200)}return}let optimisticId=null;try{if(!state.active){const startingProjectless=state.projectless,cwd=$('#projectPath').textContent.replace(/^~/,state.config.home);const res=await rpc('thread/start',{cwd,...modelRequestPolicy(),...permissionThreadPolicy(),sessionStartSource:'startup'});state.active={...res.thread,projectless:startingProjectless};rememberActiveThread(state.active.id);state.threads.unshift(state.active);renderContextUsage();renderHeader();renderThreads();$('#conversation').innerHTML=''}else if(state.active.canAcceptDirectInput!==true)await resumeActiveThread();const optimistic={id:'local-'+Date.now(),type:'userMessage',clientId:clientUserMessageId,content:inputItems};optimisticId=optimistic.id;upsertItem(optimistic,'optimistic');await rpc('turn/start',{threadId:state.active.id,clientUserMessageId,input:inputItems,...modelRequestPolicy(true),cwd:state.active.cwd,...permissionTurnPolicy(state.active.cwd)});}catch(error){if(optimisticId){state.items.get(optimisticId)?.remove();state.items.delete(optimisticId)}restoreInput();if(!error?.silentTransportSwitch)toast(t(threadInputErrorMessage(error)),5200)}}
function threadSummarySignature(threads){return JSON.stringify(threads.map(thread=>[thread.id,thread.name,thread.preview,thread.cwd,thread.updatedAt,thread.recencyAt,thread.status]))}
function applyThreadSummaries(threads,mode='replace'){const merged=mergeThreadSummaries(state.threads,threads,mode),nextSignature=threadSummarySignature(merged),changed=nextSignature!==threadListSignature;threadListSignature=nextSignature;state.threads=merged;const summary=state.active&&merged.find(thread=>thread.id===state.active.id);if(summary){const turns=state.active.turns;state.active={...state.active,...summary,turns};if(summary.status?.type==='active')scheduleActiveThreadSync(0)}if(changed)renderThreads()}
function scheduleThreadListRefresh(delay=THREAD_LIST_POLL_MS){clearTimeout(threadListTimer);threadListTimer=setTimeout(refreshThreadList,document.visibilityState==='hidden'?Math.max(delay,8000):delay)}
async function refreshThreadList(){if(threadListInFlight||threadListLoading||!state.connected){scheduleThreadListRefresh(1000);return}threadListInFlight=true;const generation=threadListGeneration,pages=threadListPages;try{const result=await rpc('thread/list',threadListParams());if(generation!==threadListGeneration)return;applyThreadSummaries(result.data||[],pages>1?'refresh':'replace');if(pages<=1)threadListCursor=result.nextCursor||null}catch{}finally{threadListInFlight=false;scheduleThreadListRefresh()}}
function refreshThreadsSoon(){scheduleThreadListRefresh(600)}
function resetActiveThreadSync(){activeThreadSyncGeneration++;clearTimeout(activeThreadSyncTimer);activeThreadSyncTimer=null;activeThreadSyncSignature=''}
function scheduleActiveThreadSync(delay=ACTIVE_THREAD_SYNC_IDLE_MS){clearTimeout(activeThreadSyncTimer);if(!state.active)return;activeThreadSyncTimer=setTimeout(syncActiveThread,document.visibilityState==='hidden'?Math.max(delay,6000):delay)}
async function latestThreadTurn(threadId){
  const params={threadId,limit:1,sortDirection:'desc'};
  const snapshot=await rpc('thread/turns/list',{...params,itemsView:'notLoaded'}),latest=snapshot.data?.[0];
  if(!latest)return null;
  // Rollout files may end mid-command after a process exits. Consult Codex's
  // current turn status before using a file snapshot as live output.
  if(latest.status==='inProgress'){
    try{
      const live=await rpc('host/thread/live',{threadId});
      if(live?.active&&live.turn?.id===latest.id){
        const cached=state.active?.id===threadId?state.active.turns?.find(turn=>turn.id===latest.id):null;
        const hasUserMessage=turn=>(turn?.items||[]).some(item=>item.type==='userMessage'&&hasUserMessageContent(item));
        // A turn first discovered by polling may be newer than the opened page.
        // Recover its inputs once, preserving the fresher live output.
        if(!hasUserMessage(live.turn)&&!hasUserMessage(cached)){
          try{
            const result=await rpc('thread/turns/list',{...params,itemsView:'full'}),full=result.data?.find(turn=>turn.id===latest.id);
            if(full)return mergeTurnUserMessages(live.turn,full);
          }catch{}
        }
        return live.turn;
      }
    }catch{}
  }
  try{
    const result=await rpc('thread/turns/list',{...params,itemsView:'full'});
    return result.data?.[0]||latest;
  }catch(error){
    if(!['completed','failed','interrupted'].includes(latest.status))throw error;
    const cached=state.active?.id===threadId?state.active.turns?.find(turn=>turn.id===latest.id):null;
    return {...latest,items:cached?.items||[]};
  }
}

function activeTurnId(){return $('#sendButton')?.dataset.turnId||''}
function syncComposerSubmitState(){const button=$('#sendButton');if(!button)return;const mode=activeTurnId()?($('#prompt').value.trim()?'queue':'stop'):'send',label=mode==='stop'?'Stop':mode==='queue'?'Queue message':'Send message';button.dataset.submitMode=mode;button.classList.toggle('stop',mode==='stop');button.classList.toggle('queue',mode==='queue');button.innerHTML=codexIcon(mode==='stop'?'square':'arrowUp');button.title=mode==='queue'?t('Queue message (Ctrl+Enter to send immediately)'):t(label);button.setAttribute('aria-label',t(label))}
function setActiveTurnId(turnId=''){const button=$('#sendButton');if(!button)return;button.dataset.turnId=turnId||'';syncComposerSubmitState();syncMessageActionAvailability()}
function syncTurnRuntime(turn){const active=turn?.status==='inProgress';if(active)setActiveTurnId(turn.id);else if(activeTurnId()===turn?.id)setActiveTurnId('')}
function syncTurnSnapshot(turn,threadId=state.active?.id){
  if(!turn||!threadId||threadId!==state.active?.id)return false;
  const root=$('#conversation'),turns=state.active.turns||[],index=turns.findIndex(existing=>existing.id===turn.id);
  if(index<0)turns.push(turn);
  else{turn=mergeTurnUserMessages(turn,turns[index]);turns[index]=turn}
  state.active.turns=turns;root.querySelectorAll('.conversation-loading').forEach(node=>node.remove());
  renderTurn(turn,root);syncTurnRuntime(turn);renderPendingServerRequests();scrollBottom();return true;
}
async function syncActiveThread(){
  if(activeThreadSyncInFlight||!state.active||(state.history&&!state.history.initialized)){scheduleActiveThreadSync();return}
  const generation=activeThreadSyncGeneration,threadId=state.active.id;
  activeThreadSyncInFlight=true;let nextDelay=ACTIVE_THREAD_SYNC_IDLE_MS;
  try{
    const turn=await latestThreadTurn(threadId);
    if(generation!==activeThreadSyncGeneration||threadId!==state.active?.id)return;
    if(turn){
      const signature=JSON.stringify(turn);
      nextDelay=turn.status==='inProgress'?ACTIVE_THREAD_SYNC_ACTIVE_MS:ACTIVE_THREAD_SYNC_IDLE_MS;
      if(signature!==activeThreadSyncSignature){activeThreadSyncSignature=signature;syncTurnSnapshot(turn,threadId)}
      // Repair missing inputs even when the output snapshot has not changed.
      // This uses the cached model and leaves live output nodes untouched.
      if(hydrateTurnUserMessages(state.active.turns.find(cached=>cached.id===turn.id)))scrollBottom();
      if(turn.status!=='inProgress')void startNextQueuedSubmission();
    }
  }catch{}
  finally{
    activeThreadSyncInFlight=false;
    if(generation===activeThreadSyncGeneration&&threadId===state.active?.id)scheduleActiveThreadSync(nextDelay);
  }
}
function resizePrompt(){const e=$('#prompt');e.style.height='auto';e.style.height=Math.min(190,e.scrollHeight)+'px';syncComposerSubmitState()}
function handleConversationScroll(){const root=$('#conversation'),scrollTop=root.scrollTop;state.followConversationOutput=resolveConversationFollow({following:state.followConversationOutput,previousScrollTop:conversationLastScrollTop,scrollTop,scrollHeight:root.scrollHeight,clientHeight:root.clientHeight});conversationLastScrollTop=scrollTop}
function handleConversationWheel(event){if(event.deltaY<0)state.followConversationOutput=resolveConversationFollow({following:state.followConversationOutput,previousScrollTop:conversationLastScrollTop,scrollTop:event.currentTarget.scrollTop,scrollHeight:event.currentTarget.scrollHeight,clientHeight:event.currentTarget.clientHeight,upwardIntent:true})}
function handleConversationScrollKey(event){if(event.defaultPrevented)return;const target=event.target instanceof Element?event.target:null;if(target?.closest('input,textarea,[contenteditable="true"]'))return;if(event.key==='ArrowUp'||event.key==='PageUp'||event.key==='Home'||(event.key===' '&&event.shiftKey))state.followConversationOutput=false}
function scrollBottom(){if(!state.followConversationOutput)return;requestAnimationFrame(()=>{if(!state.followConversationOutput)return;const root=$('#conversation');root.scrollTop=root.scrollHeight;conversationLastScrollTop=root.scrollTop})}
function scrollOpenedThreadToBottom(){const root=$('#conversation'),apply=()=>{state.followConversationOutput=true;root.scrollTop=root.scrollHeight;conversationLastScrollTop=root.scrollTop};apply();requestAnimationFrame(()=>{apply();requestAnimationFrame(apply)})}
function formatAge(ts){const s=Math.max(0,Date.now()/1000-ts);if(s<60)return'now';if(s<3600)return Math.floor(s/60)+'m';if(s<86400)return Math.floor(s/3600)+'h';return new Date(ts*1000).toLocaleDateString(undefined,{month:'short',day:'numeric'})}
function escapeHtml(v=''){return String(v).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}
function toast(text,duration=2200){const e=$('#toast');e.textContent=text;e.classList.add('show');clearTimeout(toast.t);toast.t=setTimeout(()=>e.classList.remove('show'),duration)}
function syncSummaryPanel(){const workspace=state.projectless?'No project':($('#projectName').textContent||'Local workspace');$('#summaryWorkspace').textContent=workspace;$('#summaryBranch').textContent=state.projectless?'':state.active?.source==='remote'?'Remote workspace':'Local workspace'}
function overlayPanelsEnabled(){return matchMedia('(max-width:1200px)').matches}
function setOverlayBackgroundInert(inert){for(const selector of ['.topbar','.sidebar','.conversation-shell','.bottom-panel']){const node=$(selector);if(node)node.inert=inert}}
function focusPanel(panel,closeButton){if(!overlayPanelsEnabled())return;setOverlayBackgroundInert(true);panel.setAttribute('aria-modal','true');requestAnimationFrame(()=>closeButton.focus())}
function restorePanelFocus(panel,target){panel.setAttribute('aria-modal','false');if(!document.body.classList.contains('side-panel-open')&&!document.body.classList.contains('summary-panel-open'))setOverlayBackgroundInert(false);if(overlayPanelsEnabled()&&target?.isConnected)requestAnimationFrame(()=>target.focus())}
function syncOverlayPanelMode(){const overlay=overlayPanelsEnabled(),sideOpen=document.body.classList.contains('side-panel-open'),summaryOpen=document.body.classList.contains('summary-panel-open');setOverlayBackgroundInert(overlay&&(sideOpen||summaryOpen));$('#sidePanel').setAttribute('aria-modal',String(overlay&&sideOpen));$('#summaryPanel').setAttribute('aria-modal',String(overlay&&summaryOpen));if(overlay){const panel=summaryOpen?$('#summaryPanel'):sideOpen?$('#sidePanel'):null,close=summaryOpen?$('#closeSummaryPanel'):sideOpen?$('#closeSidePanel'):null;if(panel&&close&&!panel.contains(document.activeElement))requestAnimationFrame(()=>close.focus())}renderChanges()}
function setSidebarOpen(open){const sidebar=$('#sidebar'),mobile=mobileSidebarEnabled();document.body.classList.toggle('sidebar-hidden',!mobile&&!open);sidebar.classList.toggle('mobile-open',mobile&&open);const visible=mobile?sidebar.classList.contains('mobile-open'):!document.body.classList.contains('sidebar-hidden');if(!visible)closeThreadActionMenu();$('#toggleSidebar').setAttribute('aria-expanded',String(visible));$('#toggleSidebar').setAttribute('aria-pressed',String(visible))}
function syncSidebarLayout(){const mobile=mobileSidebarEnabled();if(mobile===sidebarLayoutMobile)return;sidebarLayoutMobile=mobile;setSidebarOpen(!mobile)}
function setBrowserStatus(text,tone='ready'){const status=$('#browserStatus');status.dataset.tone=tone;$('#browserStatusText').textContent=text}
function updateBrowserControls(){const current=browserState.history[browserState.index]||'';$('#browserBack').disabled=browserState.index<=0;$('#browserForward').disabled=browserState.index<0||browserState.index>=browserState.history.length-1;$('#browserRefresh').disabled=!current;for(const link of [$('#browserOpenExternal'),$('#browserNoticeExternal')]){link.hidden=!current;if(current)link.href=current}}
function showBrowserNotice(title,description){$('#browserNoticeTitle').textContent=title;$('#browserNoticeDescription').textContent=description;$('#browserNotice').hidden=false;$('#browserLoading').hidden=true;$('#browserFrameShell').setAttribute('aria-busy','false');setBrowserStatus(title,'error')}
function finishBrowserLoad(requestId){if(requestId!==browserState.loadRequest)return;clearTimeout(browserState.loadTimer);$('#browserLoading').hidden=true;$('#browserNotice').hidden=true;$('#browserFrameShell').setAttribute('aria-busy','false');setBrowserStatus('Loaded. If the page is blank, the site may block embedding.','loaded')}
function navigateBrowser(value,{push=true}={}){const result=normalizeBrowserUrl(value);if(result.error){showBrowserNotice('Invalid address',result.error);$('#browserUrl').setAttribute('aria-invalid','true');return false}const url=result.url;$('#browserUrl').removeAttribute('aria-invalid');$('#browserUrl').value=url;if(push&&browserState.history[browserState.index]!==url){browserState.history=browserState.history.slice(0,browserState.index+1);browserState.history.push(url);browserState.index=browserState.history.length-1}const requestId=++browserState.loadRequest,frame=$('#browserFrame');clearTimeout(browserState.loadTimer);$('#browserEmpty').hidden=true;$('#browserNotice').hidden=true;$('#browserLoading').hidden=false;frame.hidden=false;frame.setAttribute('sandbox',browserSandboxFor(url,location.href));$('#browserFrameShell').setAttribute('aria-busy','true');setBrowserStatus('Loading page...','loading');updateBrowserControls();frame.onload=()=>finishBrowserLoad(requestId);frame.onerror=()=>requestId===browserState.loadRequest&&showBrowserNotice('Page could not be loaded','The site did not complete the embedded request. Open it externally to continue.');frame.src=url;browserState.loadTimer=setTimeout(()=>{if(requestId===browserState.loadRequest)showBrowserNotice('Page may have blocked embedding','This site did not finish loading in the panel. It may block embedded browsers; you can open it externally instead.')},10000);return true}
function moveBrowserHistory(delta){const next=browserState.index+delta;if(next<0||next>=browserState.history.length)return;browserState.index=next;navigateBrowser(browserState.history[next],{push:false});updateBrowserControls()}
function openBrowserPanel(){const tab=$('#utilityTab');tab.textContent='Browser';tab.dataset.sidePanelTab='browser';tab.hidden=false;setSidePanelOpen(true,false);setSidePanelView('browser','Browser');updateBrowserControls();if(browserState.index<0&&!overlayPanelsEnabled())requestAnimationFrame(()=>$('#browserUrl').focus())}
function setSidePanelView(view,title){const launcher=view==='launcher',review=view==='review',utility=view==='utility',browser=view==='browser',terminal=view==='terminal',sideTask=view==='side-task';$('#sidePanelLauncher').hidden=!launcher;$('#reviewPanelContent').hidden=!review;$('#browserPanel').hidden=!browser;$('#sideTerminalPanel').hidden=!terminal;$('#sideTaskPanel').hidden=!sideTask;$('#utilityPanelContent').hidden=!utility;for(const tab of document.querySelectorAll('.side-panel-tab')){const selected=tab.dataset.sidePanelTab===view;tab.classList.toggle('active',selected);tab.setAttribute('aria-selected',String(selected))}$('#newTab').hidden=false;if(review)$('#reviewTab').hidden=false;if(utility||browser||terminal||sideTask)$('#utilityTab').hidden=false;$('#sidePanelTitle').textContent=title||(launcher?'New tab':review?'Review':$('#utilityTab').textContent);renderChanges();if(terminal)requestAnimationFrame(()=>{initializeTerminal(terminalStates.side);fitTerminal(terminalStates.side);terminalStates.side.term?.focus()});if(sideTask)renderSideTasks();if(overlayPanelsEnabled()&&document.body.classList.contains('side-panel-open'))requestAnimationFrame(()=>$('#closeSidePanel').focus())}
function openReviewPanel(review=null){state.activeReview=review||[...state.turnDiffs.values()].at(-1)||state.activeReview;setSidePanelOpen(true,false);setSidePanelView('review','Review')}
function openUtilityPanel(kind){if(kind==='browser'){openBrowserPanel();return}const tab=$('#utilityTab');if(kind==='terminal'){tab.textContent='Terminal';tab.dataset.sidePanelTab='terminal';setSidePanelOpen(true,false);setSidePanelView('terminal','Terminal');return}if(kind==='side-task'){tab.textContent='Side tasks';tab.dataset.sidePanelTab='side-task';setSidePanelOpen(true,false);setSidePanelView('side-task','Side tasks');return}const labels={files:['Files','folderOpen','Choose or switch the local project folder available to this WebUI.']},entry=labels[kind];if(!entry)return;const[title,icon,description]=entry;tab.textContent=title;tab.dataset.sidePanelTab='utility';$('#utilityPanelTitle').textContent=title;$('#utilityPanelDescription').textContent=description;$('#utilityPanelIcon').innerHTML=codexIcon(icon);const action=$('#utilityPanelAction');action.hidden=false;action.textContent='Choose project folder';action.onclick=openFolderPicker;setSidePanelOpen(true,false);setSidePanelView('utility',title)}
function setSidePanelOpen(open,reset=true){const panel=$('#sidePanel'),trigger=$('#toggleSidePanel'),wasOpen=!panel.hidden;if(open){setSummaryPanelOpen(false);if(!wasOpen){sidePanelReturnFocus=document.activeElement instanceof HTMLElement?document.activeElement:trigger;panel.hidden=false;document.body.classList.add('side-panel-open');trigger.setAttribute('aria-pressed','true');trigger.setAttribute('aria-expanded','true')}if(reset)setSidePanelView('launcher','New tab');if(!wasOpen)focusPanel(panel,$('#closeSidePanel'))}else{panel.hidden=true;document.body.classList.remove('side-panel-open','review-split-open');trigger.setAttribute('aria-pressed','false');trigger.setAttribute('aria-expanded','false');restorePanelFocus(panel,sidePanelReturnFocus);sidePanelReturnFocus=null}}
function setSummaryPanelOpen(open){const panel=$('#summaryPanel'),trigger=$('#toggleSummaryPanel');if(open){setSidePanelOpen(false,false);summaryPanelReturnFocus=document.activeElement instanceof HTMLElement?document.activeElement:trigger;panel.hidden=false;document.body.classList.add('summary-panel-open');trigger.setAttribute('aria-pressed','true');trigger.setAttribute('aria-expanded','true');syncSummaryPanel();focusPanel(panel,$('#closeSummaryPanel'))}else{panel.hidden=true;document.body.classList.remove('summary-panel-open');trigger.setAttribute('aria-pressed','false');trigger.setAttribute('aria-expanded','false');restorePanelFocus(panel,summaryPanelReturnFocus);summaryPanelReturnFocus=null}}
function closeImageViewer(){const dialog=$('#imageViewer');if(dialog.open)dialog.close()}
function openImageViewer(source,title='Image',path=''){const dialog=$('#imageViewer'),image=$('#imageViewerImage');imageViewerReturnFocus=document.activeElement instanceof HTMLElement?document.activeElement:null;$('#imageViewerTitle').textContent=title||'Image';$('#imageViewerPath').textContent=path||title||'';$('#imageViewerError').hidden=true;image.hidden=false;image.alt=title||'';image.src=source;$('#imageViewerOriginal').href=source;if(!dialog.open)dialog.showModal();requestAnimationFrame(()=>$('#closeImageViewer').focus())}
function currentTerminalCwd(){const path=state.active?.cwd||profileStorage.getItem('codex-webui-project')||state.config.defaultCwd||$('#projectPath').textContent||'.';return path.startsWith('~')?state.config.home+path.slice(1):path}
function terminalIsVisible(terminalState){const host=$(`#${terminalState.hostId}`),panel=$(`#${terminalState.panelId}`);return host&&!host.hidden&&panel&&!panel.hidden}
function fitTerminal(terminalState){const host=$(`#${terminalState.hostId}`);if(!terminalState.fit||!terminalIsVisible(terminalState)||host.clientWidth<1||host.clientHeight<1)return;try{terminalState.fit.fit()}catch{}}
function sendTerminalResize(terminalState){const ws=terminalState.ws,term=terminalState.term;if(ws?.readyState===WebSocket.OPEN&&term)ws.send(JSON.stringify({type:'resize',cols:term.cols,rows:term.rows}))}
function connectTerminal(terminalState){if(terminalState.ws&&[WebSocket.OPEN,WebSocket.CONNECTING].includes(terminalState.ws.readyState))return;clearTimeout(terminalState.reconnectTimer);const proto=location.protocol==='https:'?'wss:':'ws:',host=$(`#${terminalState.hostId}`),ws=new WebSocket(`${proto}//${location.host}/terminal?cwd=${encodeURIComponent(currentTerminalCwd())}`);terminalState.ws=ws;ws.binaryType='arraybuffer';host.dataset.connected='false';ws.onopen=()=>{host.dataset.connected='true';requestAnimationFrame(()=>{fitTerminal(terminalState);sendTerminalResize(terminalState);terminalState.term?.focus()})};ws.onmessage=async event=>{const data=event.data instanceof Blob?new Uint8Array(await event.data.arrayBuffer()):event.data instanceof ArrayBuffer?new Uint8Array(event.data):String(event.data);terminalState.term?.write(data)};ws.onerror=()=>ws.close();ws.onclose=()=>{host.dataset.connected='false';if(terminalState.ws===ws)terminalState.ws=null;if(terminalIsVisible(terminalState))terminalState.reconnectTimer=setTimeout(()=>connectTerminal(terminalState),1000)}}
function initializeTerminal(terminalState){if(terminalState.term){connectTerminal(terminalState);requestAnimationFrame(()=>fitTerminal(terminalState));return}const dark=matchMedia('(prefers-color-scheme:dark)').matches,host=$(`#${terminalState.hostId}`),term=new Terminal({cursorBlink:true,cursorStyle:'block',fontFamily:'ui-monospace, "SFMono-Regular", "SF Mono", Menlo, Consolas, monospace',fontSize:12,lineHeight:1.2,scrollback:5000,theme:dark?{background:'#181818',foreground:'#f2f2f2',cursor:'#f2f2f2',selectionBackground:'#3b4a5a'}:{background:'#ffffff',foreground:'#0d0d0d',cursor:'#0d0d0d',selectionBackground:'#c8dcf4'}}),fit=new FitAddon;term.loadAddon(fit);term.open(host);terminalState.term=term;terminalState.fit=fit;term.onData(data=>{const ws=terminalState.ws;if(ws?.readyState===WebSocket.OPEN)ws.send(new TextEncoder().encode(data))});term.onResize(()=>sendTerminalResize(terminalState));terminalState.resizeObserver=new ResizeObserver(()=>requestAnimationFrame(()=>fitTerminal(terminalState)));terminalState.resizeObserver.observe(host);connectTerminal(terminalState);globalThis.__codexTerminals=terminalStates;if(terminalState===terminalStates.bottom)globalThis.__codexTerminal={term,fit,state:terminalState}}
function setBottomPanelView(kind='launcher'){const launcher=kind==='launcher',terminal=kind==='terminal',labels={browser:['Browser','globe','Open Browser from the right panel to keep it beside the chat.'],files:['Files','folderOpen','Choose or switch the local project folder available to this WebUI.']};$('#bottomPanelLauncher').hidden=!launcher;$('#terminalHost').hidden=!terminal;$('#bottomPanelUtility').hidden=launcher||terminal;$('#bottomPanelTab').textContent=launcher?'New tab':terminal?'Terminal':labels[kind]?.[0]||'New tab';if(launcher)return;bottomPanelLastView=kind;if(terminal){initializeTerminal(terminalStates.bottom);requestAnimationFrame(()=>{fitTerminal(terminalStates.bottom);terminalStates.bottom.term?.focus()});return}const[title,icon,description]=labels[kind];$('#bottomPanelIcon').innerHTML=codexIcon(icon);$('#bottomPanelUtilityTitle').textContent=title;$('#bottomPanelDescription').textContent=description;const action=$('#bottomPanelAction');action.hidden=kind!=='files';action.textContent='Choose project folder';action.onclick=kind==='files'?openFolderPicker:null}
function setBottomPanelOpen(open){const panel=$('#bottomPanel');panel.hidden=!open;document.body.classList.toggle('bottom-panel-open',open);$('#toggleBottomPanel').setAttribute('aria-pressed',String(open));$('#toggleBottomPanel').setAttribute('aria-expanded',String(open));if(open)setBottomPanelView(bottomPanelLastView||'launcher')}
function setSidebarHelpOpen(open){$('#sidebarHelpMenu').hidden=!open;$('#sidebarHelpButton').setAttribute('aria-expanded',String(open))}

$('#renameThreadAction').onclick=()=>{const thread=threadActionTarget;if(thread)beginThreadRename(thread)};
$('#deleteThreadAction').onclick=()=>{const thread=threadActionTarget;if(thread)openThreadDeleteDialog(thread)};
$('#confirmThreadDelete').onclick=confirmThreadDelete;
$('#threadDeleteDialog').addEventListener('close',()=>{const returnFocus=pendingDeleteThread?.returnFocus;pendingDeleteThread=null;$('#confirmThreadDelete').disabled=false;$('#confirmThreadDelete').removeAttribute('aria-busy');if(returnFocus?.isConnected)requestAnimationFrame(()=>returnFocus.focus())});
$('.sidebar-scroll').addEventListener('scroll',handleThreadListScroll,{passive:true});
$('#conversation').addEventListener('scroll',handleConversationScroll,{passive:true});
$('#conversation').addEventListener('wheel',handleConversationWheel,{passive:true});
addEventListener('pointerdown',unlockApprovalAudio,{once:true,capture:true,passive:true});
addEventListener('keydown',unlockApprovalAudio,{once:true,capture:true});
addEventListener('keydown',handleConversationScrollKey);
document.addEventListener('click',event=>{const path=event.composedPath(),menu=$('#threadActionMenu');if(!path.includes(menu)&&(!threadActionAnchor||!path.includes(threadActionAnchor)))closeThreadActionMenu();if(renamingThreadId&&!path.includes(menu)&&!event.target.closest?.(`[data-id="${CSS.escape(renamingThreadId)}"]`))cancelThreadRename()});
addEventListener('keydown',event=>{if(event.key!=='Escape')return;if($('#threadDeleteDialog').open){event.stopImmediatePropagation();return}if(!$('#threadActionMenu').hidden){const returnFocus=threadActionAnchor;event.preventDefault();event.stopImmediatePropagation();closeThreadActionMenu();returnFocus?.focus();return}if(renamingThreadId){event.preventDefault();event.stopImmediatePropagation();cancelThreadRename()}});
addEventListener('resize',closeThreadActionMenu);

$('#newTab').onclick=()=>setSidePanelView('launcher','New tab');$('#reviewTab').onclick=()=>openReviewPanel(state.activeReview);$('#utilityTab').onclick=()=>setSidePanelView($('#utilityTab').dataset.sidePanelTab,$('#utilityTab').textContent);$('#openSidePanelTab').onclick=()=>setSidePanelView('launcher','New tab');for(const action of document.querySelectorAll('[data-side-panel-action]'))action.onclick=()=>action.dataset.sidePanelAction==='review'?openReviewPanel():openUtilityPanel(action.dataset.sidePanelAction);$('#browserAddressForm').onsubmit=event=>{event.preventDefault();navigateBrowser($('#browserUrl').value)};$('#browserBack').onclick=()=>moveBrowserHistory(-1);$('#browserForward').onclick=()=>moveBrowserHistory(1);$('#browserRefresh').onclick=()=>browserState.index>=0&&navigateBrowser(browserState.history[browserState.index],{push:false});$('#bottomPanelTab').onclick=()=>setBottomPanelView();for(const action of document.querySelectorAll('[data-bottom-panel-action]'))action.onclick=()=>setBottomPanelView(action.dataset.bottomPanelAction);$('#reviewMode').onclick=()=>{reviewPreferences.mode=reviewPreferences.mode==='unified'?'split':'unified';saveReviewPreferences();renderChanges()};$('#reviewWrap').onclick=()=>{reviewPreferences.wrap=!reviewPreferences.wrap;saveReviewPreferences();renderChanges()};$('#reviewExpand').onclick=()=>{reviewPreferences.expanded=!reviewPreferences.expanded;saveReviewPreferences();renderChanges()};$('#reviewPatch').onclick=applyActiveReviewPatch;$('#composer').addEventListener('submit',submitPrompt);$('#prompt').addEventListener('input',handlePromptInput);$('#prompt').addEventListener('keydown',handlePromptKeydown);$('#threadSearch').addEventListener('input',handleThreadSearchInput);$('#modelButton').addEventListener('click',toggleModelMenu);$('#modeButton').onclick=togglePermissionMenu;$('#confirmFullAccess').onclick=()=>{const action=pendingFullAccessAction;$('#fullAccessDialog').close();if(action==='enable')setPermissionVisibility('fullAccess',true);else setPermissionMode('full-access');pendingFullAccessAction='select'};$('#fullAccessDialog').addEventListener('close',()=>{pendingFullAccessAction='select';syncPermissionSettings()});document.querySelector('[data-composer-control="add"]').onclick=()=>toast('File attachments require the native desktop attachment bridge.');document.querySelector('[data-composer-control="dictation"]').onclick=()=>toast('Dictation requires the native desktop audio bridge.');$('#newTask').onclick=startNewTask;$('#projectButton').onclick=openFolderPicker;$('#composerProjectButton').onclick=openFolderPicker;$('#projectlessOption').onclick=useProjectless;$('#accountButton').onclick=e=>{e.stopPropagation();if(state.account?.type==='chatgpt')toggleAccountMenu();else openSettings('general')};$('#folderGo').onclick=()=>loadFolders($('#folderPathInput').value);$('#folderPathInput').onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();loadFolders(e.currentTarget.value)}};$('#folderUp').onclick=()=>folderBrowse.parent&&loadFolders(folderBrowse.parent);$('#folderConfirm').onclick=useSelectedFolder;$('#toggleSummaryPanel').onclick=()=>setSummaryPanelOpen($('#summaryPanel').hidden);$('#closeImageViewer').onclick=closeImageViewer;$('#imageViewerImage').onload=()=>{$('#imageViewerImage').hidden=false;$('#imageViewerError').hidden=true};$('#imageViewerImage').onerror=()=>{$('#imageViewerImage').hidden=true;$('#imageViewerError').hidden=false};$('#imageViewer').addEventListener('click',event=>{if(event.target===event.currentTarget)closeImageViewer()});$('#imageViewer').addEventListener('close',()=>{const image=$('#imageViewerImage');image.removeAttribute('src');if(imageViewerReturnFocus?.isConnected)imageViewerReturnFocus.focus();imageViewerReturnFocus=null});function mobileSidebarEnabled(){return document.documentElement.classList.contains('mobile-device')||innerWidth<720}
$('#sidebarHelpButton').onclick=event=>{event.stopPropagation();setSidebarHelpOpen($('#sidebarHelpMenu').hidden)};$('#sidebarHelpSettings').onclick=()=>{setSidebarHelpOpen(false);openSettings('general-settings')};$('#sidebarHelpShortcuts').onclick=()=>{setSidebarHelpOpen(false);openSettings('keyboard-shortcuts')};$('#accountSettings').onclick=()=>openSettings('general-settings');$('#accountProfile').onclick=()=>openSettings('profile');$('#accountUsage').onclick=()=>openSettings('usage');$('#accountShortcuts').onclick=()=>openSettings('keyboard-shortcuts');for(const button of document.querySelectorAll('[data-settings-page]'))button.onclick=()=>setSettingsPage(button.dataset.settingsPage);$('#settingsAutoReviewToggle').onchange=event=>setPermissionVisibility('autoReview',event.currentTarget.checked);$('#settingsFullAccessToggle').onchange=event=>{if(!event.currentTarget.checked){setPermissionVisibility('fullAccess',false);return}event.currentTarget.checked=false;pendingFullAccessAction='enable';const dialog=$('#fullAccessDialog');if(!dialog.open)dialog.showModal()};$('#accountLogout').onclick=async()=>{if(!confirm('Log out?'))return;try{await rpc('account/logout');toggleAccountMenu(false);await loadAccount(true)}catch(error){toast(error.message)}};$('#settingsDialog').addEventListener('cancel',event=>{event.preventDefault();closeSettings()});
$('#languageSelect').value=i18n.preference;
$('#languageSelect').onchange=event=>i18n.setPreference(event.currentTarget.value);
function refreshLocalizedRuntime(){
  $('#languageSelect').value=i18n.preference;
  if(!state.active)$('#threadTitle').textContent=t('New task');
  if(!folderBrowse.selected)$('#folderSelection').textContent=t('No folder selected');
  if(state.account)renderAccount(state.account);else for(const id of ['accountName','accountMenuName','settingsAccountName'])$(`#${id}`).textContent=t('Settings');
  syncPermissionControl();syncModelLabel();refreshComposerPlaceholder();renderContextUsage();renderAccountUsage();renderChanges();renderConnectionStatus();
  syncComposerSubmitState();
  renderThreads();
  renderConversationHistoryControl();
  if(pendingDeleteThread)$('#threadDeleteDescription').textContent=t('This will permanently delete “{title}”.',{title:pendingDeleteThread.title});
  if(!$('#modelMenu').hidden)renderModelMenuMain();
  if($('#settingsDialog').open){const current=document.querySelector('[data-settings-page].active')?.dataset.settingsPage||settingsRoutePage()||'general-settings';setSettingsPage(current,{updateRoute:false});filterSettingsNavigation($('#settingsSearch').value)}
}
i18n.subscribe(refreshLocalizedRuntime);
refreshLocalizedRuntime();
$('#toggleSidePanel').onclick=()=>setSidePanelOpen($('#sidePanel').hidden);$('#toggleBottomPanel').onclick=()=>setBottomPanelOpen($('#bottomPanel').hidden);$('#closeBottomPanel').onclick=()=>setBottomPanelOpen(false);$('#toggleSidebar').onclick=()=>setSidebarOpen(mobileSidebarEnabled()?!$('#sidebar').classList.contains('mobile-open'):document.body.classList.contains('sidebar-hidden'));$('#closeSidePanel').onclick=()=>setSidePanelOpen(false);$('#closeSummaryPanel').onclick=()=>setSummaryPanelOpen(false);document.addEventListener('click',e=>{const target=e.target instanceof Element?e.target:null,image=target?.closest('[data-image-src]');if(image){e.preventDefault();openImageViewer(image.dataset.imageSrc,image.dataset.imageTitle||image.querySelector('img')?.alt||'Image',image.dataset.imagePath||'');return}if(target?.closest('a[data-file-download]'))return;const citation=target?.closest('a[data-file-reference]');if(!citation)return;e.preventDefault();dispatchEvent(new CustomEvent('codex-webui:file-reference',{detail:{path:citation.dataset.fileReference,lineStart:Number(citation.dataset.fileLineStart)||null,lineEnd:Number(citation.dataset.fileLineEnd)||null}}))});document.addEventListener('click',e=>{const path=e.composedPath();if(!path.includes($('#modelPicker')))closeModelMenu();if(!path.includes($('#permissionPicker')))closePermissionMenu();if(!path.includes($('#accountMenu'))&&!path.includes($('#accountButton')))toggleAccountMenu(false);if(!path.includes($('#sidebarHelpMenu'))&&!path.includes($('#sidebarHelpButton')))setSidebarHelpOpen(false)});document.addEventListener('visibilitychange',()=>{if(document.visibilityState!=='visible')return;scheduleThreadListRefresh(0);scheduleActiveThreadSync(0)});addEventListener('keydown',e=>{if(e.target instanceof Element&&e.target.closest('.terminal-host'))return;if(e.key==='Escape'){if($('#imageViewer').open){e.preventDefault();closeImageViewer();return}if($('#folderDialog').open||$('#fullAccessDialog').open)return;if(e.defaultPrevented)return;if(!$('#sidebarHelpMenu').hidden){e.preventDefault();setSidebarHelpOpen(false);return}if($('#settingsDialog').open){e.preventDefault();closeSettings();return}closeModelMenu();closePermissionMenu();toggleAccountMenu(false);if(document.body.classList.contains('side-panel-open'))setSidePanelOpen(false);else if(document.body.classList.contains('summary-panel-open'))setSummaryPanelOpen(false)}if((e.metaKey||e.ctrlKey)&&e.key==='k'){e.preventDefault();startNewTask()}if((e.metaKey||e.ctrlKey)&&e.key==='b'){e.preventDefault();$('#toggleSidebar').click()}if((e.metaKey||e.ctrlKey)&&e.key==='j'){e.preventDefault();$('#toggleBottomPanel').click()}});addEventListener('resize',()=>{syncOverlayPanelMode();syncSidebarLayout();for(const terminalState of Object.values(terminalStates))requestAnimationFrame(()=>fitTerminal(terminalState))});
globalThis.__codexWebuiDebug={notify:onNotification,request:onServerRequest,state,browserState,navigateBrowser,renderChanges,renderAccount,renderHeader,refreshComposerPlaceholder,setProjectless,openImageViewer,openThread,loadInitial,startNewTask,setSidebarOpen,openSettings,closeSettings,settingsRoutePage,selectedPermission,permissionThreadPolicy,permissionTurnPolicy,setPermissionMode,setPermissionProfiles,setPermissionVisibility,renderPermissionMenu,filterAppModels,renderModels,syncTurnSnapshot,syncActiveThread,recordTurnReview,scrollOpenedThreadToBottom};
async function boot(){const savedProject=profileStorage.getItem('codex-webui-project');syncSidebarLayout();syncPermissionControl();try{state.config=await fetch(profilePath('/api/config')).then(r=>r.json())}catch{}if(savedProject==='~')setProjectless();else setWorkspace(savedProject||state.config.defaultCwd||'.');refreshComposerPlaceholder();const initialSettingsPage=settingsRoutePage();if(initialSettingsPage)showSettings(initialSettingsPage,{updateRoute:false});connect()}
boot();
