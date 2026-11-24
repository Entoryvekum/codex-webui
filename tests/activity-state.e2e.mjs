import { chromium } from 'playwright';
import { launchOptions } from './browser-runtime.mjs';

const browser=await chromium.launch(launchOptions());
const page=await browser.newPage({viewport:{width:1280,height:800},colorScheme:'dark'});
const errors=[];
page.on('pageerror',error=>errors.push(error.message));
page.on('console',message=>{if(message.type()==='error'&&!message.text().includes('404'))errors.push(message.text())});
await page.goto(process.env.CODEX_WEBUI_TEST_URL||'http://127.0.0.1:8899',{waitUntil:'networkidle'});
await page.waitForFunction(()=>globalThis.__codexWebuiDebug);

const reasoning=await page.evaluate(()=>{
  const api=globalThis.__codexWebuiDebug,{state}=api;
  const reset=()=>{for(const animation of state.motion.values())animation?.destroy?.();for(const key of ['items','turns','activities','activityItems','reasoningGroups','dividers','motion'])state[key].clear();document.querySelector('#conversation').replaceChildren()};
  reset();state.active={id:'reasoning-thread',cwd:'/tmp',source:'local'};
  api.notify('item/reasoning/summaryPartAdded',{threadId:'reasoning-thread',turnId:'reasoning-turn',itemId:'reasoning-item',summaryIndex:0});
  const startedRow=document.querySelector('[data-item-id="reasoning-item"]');
  const started={text:startedRow?.querySelector('.activity-name')?.textContent?.trim(),visible:!!startedRow&&getComputedStyle(startedRow).display!=='none',hasLeadingIcon:!!startedRow?.querySelector('.activity-motion svg,.activity-command-icon svg'),role:startedRow?.getAttribute('role')};
  api.notify('item/reasoning/summaryTextDelta',{threadId:'reasoning-thread',turnId:'reasoning-turn',itemId:'reasoning-item',summaryIndex:0,delta:'Inspecting the source'});
  const streamingRow=document.querySelector('[data-item-id="reasoning-item"]'),streamingOutput=streamingRow?.nextElementSibling;
  const streaming={text:streamingRow?.querySelector('.activity-name')?.textContent?.trim(),output:streamingOutput?.textContent?.trim(),outputVisible:streamingOutput&&getComputedStyle(streamingOutput).display!=='none',expanded:streamingRow?.classList.contains('expanded')};
  api.notify('item/completed',{threadId:'reasoning-thread',turnId:'reasoning-turn',item:{id:'reasoning-item',type:'reasoning',summary:['Inspecting the source']}});
  api.notify('thread/tokenUsage/updated',{threadId:'reasoning-thread',turnId:'reasoning-turn',tokenUsage:{last:{reasoningOutputTokens:0},total:{reasoningOutputTokens:0}}});
  const completedRow=document.querySelector('[data-item-id="reasoning-item"]'),completedOutput=completedRow?.nextElementSibling;
  const completed={text:completedRow?.querySelector('.activity-name')?.textContent?.trim(),hasLeadingIcon:!!completedRow?.querySelector('.activity-motion svg,.activity-command-icon svg'),hasChevron:!!completedRow?.querySelector('.activity-reasoning-chevron svg'),role:completedRow?.getAttribute('role'),expanded:completedRow?.getAttribute('aria-expanded'),outputHidden:completedOutput&&getComputedStyle(completedOutput).display==='none'};
  return{started,streaming,completed};
});

const responseGroupedReasoning=await page.evaluate(()=>{
  const api=globalThis.__codexWebuiDebug,{state}=api,turnId='multi-reasoning-turn';
  const reset=()=>{for(const animation of state.motion.values())animation?.destroy?.();for(const key of ['items','turns','activities','activityItems','reasoningGroups','dividers','motion'])state[key].clear();document.querySelector('#conversation').replaceChildren()};
  const items=[
    {id:'reasoning-first',type:'reasoning',status:'completed',summary:['First reasoning block.']},
    {id:'reasoning-second',type:'reasoning',status:'completed',summary:['Second reasoning block.']},
    {id:'reasoning-third',type:'reasoning',status:'completed',summary:['Third reasoning block.']},
  ];
  const labels=()=>[...document.querySelectorAll('.reasoning-activity .activity-name')].map(node=>node.textContent?.trim());
  reset();state.active={id:'multi-reasoning-thread',cwd:'/tmp',source:'local',turns:[]};
  api.notify('turn/started',{threadId:state.active.id,turn:{id:turnId,status:'inProgress',itemsView:'full',items:[]}});
  api.notify('item/completed',{threadId:state.active.id,turnId,item:items[0]});
  api.notify('item/completed',{threadId:state.active.id,turnId,item:items[1]});
  const firstResponsePending=labels();
  api.notify('thread/tokenUsage/updated',{threadId:state.active.id,turnId,tokenUsage:{last:{reasoningOutputTokens:111},total:{reasoningOutputTokens:111}}});
  const firstResponseComplete=labels();
  api.notify('item/completed',{threadId:state.active.id,turnId,item:items[2]});
  const secondResponsePending=labels();
  api.syncTurnSnapshot({id:turnId,status:'inProgress',itemsView:'full',items});
  const afterLiveSnapshot=labels();
  reset();state.active={id:'multi-reasoning-thread',cwd:'/tmp',source:'local',turns:[]};
  api.syncTurnSnapshot({id:turnId,status:'inProgress',itemsView:'full',items});
  const afterReconnectPending=labels();
  api.notify('thread/tokenUsage/updated',{threadId:state.active.id,turnId,tokenUsage:{last:{reasoningOutputTokens:222},total:{reasoningOutputTokens:333}}});
  const secondResponseComplete=labels();
  api.syncTurnSnapshot({id:turnId,status:'completed',itemsView:'full',items});
  const afterSnapshot=labels();
  reset();state.active={id:'multi-reasoning-thread',cwd:'/tmp',source:'local',turns:[]};
  api.syncTurnSnapshot({id:turnId,status:'completed',itemsView:'full',items});
  return{firstResponsePending,firstResponseComplete,secondResponsePending,afterLiveSnapshot,afterReconnectPending,secondResponseComplete,afterSnapshot,afterReload:labels()};
});

const legacyReasoningMigration=await page.evaluate(()=>{
  const api=globalThis.__codexWebuiDebug,{state}=api,threadId='legacy-reasoning-thread',turnId='legacy-reasoning-turn';
  for(const animation of state.motion.values())animation?.destroy?.();for(const key of ['items','turns','activities','activityItems','reasoningGroups','dividers','motion'])state[key].clear();document.querySelector('#conversation').replaceChildren();
  state.active={id:threadId,cwd:'/tmp',source:'local',turns:[]};
  localStorage.setItem(`codex-webui-reasoning-tokens:${threadId}:${turnId}`,JSON.stringify({version:2,items:[['legacy-reasoning-second',444]]}));
  api.syncTurnSnapshot({id:turnId,status:'completed',itemsView:'full',items:[
    {id:'legacy-reasoning-first',type:'reasoning',status:'completed',summary:['First legacy block.']},
    {id:'legacy-reasoning-second',type:'reasoning',status:'completed',summary:['Second legacy block.']},
  ]});
  return[...document.querySelectorAll('.reasoning-activity .activity-name')].map(node=>node.textContent?.trim());
});

const groupPersistence=await page.evaluate(()=>{
  const api=globalThis.__codexWebuiDebug,{state}=api;
  const reset=()=>{for(const animation of state.motion.values())animation?.destroy?.();for(const key of ['items','turns','activities','activityItems','dividers','motion'])state[key].clear();document.querySelector('#conversation').replaceChildren()};
  const replay=()=>{api.notify('item/completed',{threadId:'persist-thread',turnId:'persist-turn',item:{id:'persist-command-1',type:'commandExecution',command:'bun test',aggregatedOutput:'ok'}});api.notify('item/completed',{threadId:'persist-thread',turnId:'persist-turn',item:{id:'persist-command-2',type:'commandExecution',command:'bun run check',aggregatedOutput:'ok'}})};
  reset();state.active={id:'persist-thread',cwd:'/tmp',source:'local'};replay();
  const firstGroup=document.querySelector('[data-agent-activity-group]'),summary=firstGroup?.querySelector('.activity-summary');summary?.click();
  const storageKey=Object.keys(localStorage).find(key=>key.startsWith('codex-webui-activity-group:persist-thread:persist-turn:persist-command-1'));
  const firstOpen=summary?.classList.contains('open')&&firstGroup?.querySelector('.activity-items')?.classList.contains('open');
  reset();replay();
  const restoredGroup=document.querySelector('[data-agent-activity-group]'),restoredSummary=restoredGroup?.querySelector('.activity-summary');
  return{firstOpen,storageValue:storageKey?localStorage.getItem(storageKey):null,restoredOpen:restoredSummary?.classList.contains('open')&&restoredGroup?.querySelector('.activity-items')?.classList.contains('open')};
});

const reloadPersistenceBefore=await page.evaluate(()=>{
  const api=globalThis.__codexWebuiDebug,{state}=api;
  const reset=()=>{for(const animation of state.motion.values())animation?.destroy?.();for(const key of ['items','turns','activities','activityItems','dividers','motion'])state[key].clear();document.querySelector('#conversation').replaceChildren()};
  const replay=()=>{api.notify('item/completed',{threadId:'reload-persist-thread',turnId:'reload-persist-turn',item:{id:'reload-command-1',type:'commandExecution',command:'bun test',aggregatedOutput:'tests passed'}});api.notify('item/completed',{threadId:'reload-persist-thread',turnId:'reload-persist-turn',item:{id:'reload-command-2',type:'commandExecution',command:'bun run check',aggregatedOutput:'build passed'}})};
  reset();state.active={id:'reload-persist-thread',cwd:'/tmp',source:'local'};replay();
  const group=document.querySelector('[data-agent-activity-group]'),summary=group?.querySelector('.activity-summary'),row=group?.querySelector('[data-item-id="reload-command-1"]');summary?.click();row?.click();api.setSidebarOpen(false);
  const groupKey=Object.keys(localStorage).find(key=>key.startsWith('codex-webui-activity-group:reload-persist-thread:reload-persist-turn:reload-command-1'));
  const itemKey='codex-webui-activity-item:reload-persist-thread:reload-persist-turn:reload-command-1';
  return{groupOpen:summary?.classList.contains('open'),itemExpanded:row?.getAttribute('aria-expanded'),groupStored:groupKey?localStorage.getItem(groupKey):null,itemStored:localStorage.getItem(itemKey),sidebarHidden:document.body.classList.contains('sidebar-hidden')};
});

await page.reload({waitUntil:'networkidle'});
await page.waitForFunction(()=>globalThis.__codexWebuiDebug);
const reloadPersistenceAfter=await page.evaluate(()=>{
  const api=globalThis.__codexWebuiDebug,{state}=api;
  for(const animation of state.motion.values())animation?.destroy?.();for(const key of ['items','turns','activities','activityItems','dividers','motion'])state[key].clear();document.querySelector('#conversation').replaceChildren();
  state.active={id:'reload-persist-thread',cwd:'/tmp',source:'local'};
  api.notify('item/completed',{threadId:'reload-persist-thread',turnId:'reload-persist-turn',item:{id:'reload-command-1',type:'commandExecution',command:'bun test',aggregatedOutput:'tests passed'}});
  api.notify('item/completed',{threadId:'reload-persist-thread',turnId:'reload-persist-turn',item:{id:'reload-command-2',type:'commandExecution',command:'bun run check',aggregatedOutput:'build passed'}});
  const group=document.querySelector('[data-agent-activity-group]'),summary=group?.querySelector('.activity-summary'),row=group?.querySelector('[data-item-id="reload-command-1"]'),output=row?.nextElementSibling;
  return{groupOpen:summary?.classList.contains('open')&&group?.querySelector('.activity-items')?.classList.contains('open'),itemExpanded:row?.getAttribute('aria-expanded'),outputVisible:output&&getComputedStyle(output).display!=='none',sidebarOpen:!document.body.classList.contains('sidebar-hidden'),sidebarShadow:getComputedStyle(document.querySelector('#sidebar')).boxShadow};
});
await page.screenshot({path:'/tmp/codex-webui-reload-state.png',fullPage:false});

const threadRestore=await page.evaluate(async()=>{
  const api=globalThis.__codexWebuiDebug,{state}=api,now=Date.now()/1000,cwd=state.config.defaultCwd;
  const url=new URL(location.href);url.searchParams.delete('thread');history.replaceState(history.state,'',url.pathname+url.search+url.hash);
  localStorage.setItem('codex-webui-active-thread','remembered-thread');state.active=null;state.threads=[];
  state.transport='ws';state.ws={readyState:WebSocket.OPEN,send(raw){const request=JSON.parse(raw);queueMicrotask(()=>{const pending=state.pending.get(request.id);if(!pending)return;state.pending.delete(request.id);if(request.method==='model/list')pending.resolve({data:[]});else if(request.method==='thread/list')pending.resolve({data:[{id:'remembered-thread',name:'Remembered task',cwd,source:'local',recencyAt:now,updatedAt:now}]});else if(request.method==='thread/read')pending.resolve({thread:{id:'remembered-thread',name:'Remembered task',cwd,source:'local',turns:[]}});else pending.reject(new Error(`Unexpected RPC ${request.method}`))})}};
  await api.loadInitial();
  return{activeId:state.active?.id,storedId:localStorage.getItem('codex-webui-active-thread'),heading:document.querySelector('#threadTitle')?.textContent?.trim(),selected:document.querySelector('.thread-item.active')?.dataset.id};
});

const sidebar=await page.evaluate(()=>{
  const api=globalThis.__codexWebuiDebug,node=document.querySelector('#sidebar'),button=document.querySelector('#toggleSidebar'),heading=document.querySelector('.thread-heading'),topbar=document.querySelector('.topbar'),main=document.querySelector('.conversation-shell');api.setSidebarOpen(true);const open={hidden:document.body.classList.contains('sidebar-hidden'),width:node.getBoundingClientRect().width,pressed:button.getAttribute('aria-pressed'),headingLeft:heading.getBoundingClientRect().left,topbarBackground:getComputedStyle(topbar).backgroundColor};api.setSidebarOpen(false);const closed={hidden:document.body.classList.contains('sidebar-hidden'),width:node.getBoundingClientRect().width,shadow:getComputedStyle(node).boxShadow,pressed:button.getAttribute('aria-pressed'),headingLeft:heading.getBoundingClientRect().left,topbarBackground:getComputedStyle(topbar).backgroundColor};api.setSidebarOpen(true);return{open,closed,mainBackground:getComputedStyle(main).backgroundColor};
});

console.log(JSON.stringify({reasoning,responseGroupedReasoning,legacyReasoningMigration,groupPersistence,reloadPersistenceBefore,reloadPersistenceAfter,threadRestore,sidebar,errors},null,2));
await browser.close();

if(reasoning.started.text!=='Thinking'||!reasoning.started.visible||reasoning.started.hasLeadingIcon||reasoning.started.role!==null)throw new Error(`Reasoning must render immediately without a leading tool icon: ${JSON.stringify(reasoning)}`);
if(reasoning.streaming.text!=='Thinking'||reasoning.streaming.output!=='Inspecting the source'||!reasoning.streaming.outputVisible||!reasoning.streaming.expanded)throw new Error(`Reasoning deltas must stream while thinking: ${JSON.stringify(reasoning.streaming)}`);
if(reasoning.completed.text!=='Thought'||reasoning.completed.hasLeadingIcon||!reasoning.completed.hasChevron||reasoning.completed.role!=='button'||reasoning.completed.expanded!=='false'||!reasoning.completed.outputHidden)throw new Error(`Completed reasoning must collapse to the native Thought disclosure: ${JSON.stringify(reasoning.completed)}`);
if(JSON.stringify(responseGroupedReasoning.firstResponsePending)!==JSON.stringify(['Thinking'])||JSON.stringify(responseGroupedReasoning.firstResponseComplete)!==JSON.stringify(['Thought for 111 tokens'])||JSON.stringify(responseGroupedReasoning.secondResponsePending)!==JSON.stringify(['Thought for 111 tokens','Thinking'])||JSON.stringify(responseGroupedReasoning.afterLiveSnapshot)!==JSON.stringify(responseGroupedReasoning.secondResponsePending)||JSON.stringify(responseGroupedReasoning.afterReconnectPending)!==JSON.stringify(responseGroupedReasoning.secondResponsePending)||JSON.stringify(responseGroupedReasoning.secondResponseComplete)!==JSON.stringify(['Thought for 111 tokens','Thought for 222 tokens'])||JSON.stringify(responseGroupedReasoning.afterSnapshot)!==JSON.stringify(responseGroupedReasoning.secondResponseComplete)||JSON.stringify(responseGroupedReasoning.afterReload)!==JSON.stringify(responseGroupedReasoning.secondResponseComplete))throw new Error(`Reasoning items must be grouped and retain one token count per model response: ${JSON.stringify(responseGroupedReasoning)}`);
if(JSON.stringify(legacyReasoningMigration)!==JSON.stringify(['Thought for 444 tokens']))throw new Error(`Legacy per-item reasoning counts must migrate into response groups: ${JSON.stringify(legacyReasoningMigration)}`);
if(!groupPersistence.firstOpen||groupPersistence.storageValue!=='open'||!groupPersistence.restoredOpen)throw new Error(`Activity group expansion must survive reconstruction: ${JSON.stringify(groupPersistence)}`);
if(!reloadPersistenceBefore.groupOpen||reloadPersistenceBefore.itemExpanded!=='true'||reloadPersistenceBefore.groupStored!=='open'||reloadPersistenceBefore.itemStored!=='open'||!reloadPersistenceBefore.sidebarHidden)throw new Error(`Activity expansion must persist before reload: ${JSON.stringify(reloadPersistenceBefore)}`);
if(!reloadPersistenceAfter.groupOpen||reloadPersistenceAfter.itemExpanded!=='true'||!reloadPersistenceAfter.outputVisible||!reloadPersistenceAfter.sidebarOpen||reloadPersistenceAfter.sidebarShadow!=='none')throw new Error(`Activity expansion and default sidebar state must survive a real reload: ${JSON.stringify(reloadPersistenceAfter)}`);
if(threadRestore.activeId!=='remembered-thread'||threadRestore.storedId!=='remembered-thread'||threadRestore.heading!=='Remembered task'||threadRestore.selected!=='remembered-thread')throw new Error(`The selected thread must restore on bootstrap: ${JSON.stringify(threadRestore)}`);
if(sidebar.open.hidden||sidebar.open.width<250||sidebar.open.pressed!=='true'||!sidebar.closed.hidden||sidebar.closed.width!==0||sidebar.closed.shadow!=='none'||sidebar.closed.pressed!=='false'||Math.abs(sidebar.open.headingLeft-sidebar.closed.headingLeft)>.5||sidebar.open.topbarBackground!==sidebar.mainBackground||sidebar.closed.topbarBackground!==sidebar.mainBackground)throw new Error(`Desktop sidebar state, topbar color, collapsed shadow, or fixed heading position is incorrect: ${JSON.stringify(sidebar)}`);
if(errors.length)throw new Error(`Browser errors: ${errors.join('; ')}`);
