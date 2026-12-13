import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { IDBFactory } from 'fake-indexeddb';

// Execute the real browser entrypoint in two independent DOMs. Only animation
// and terminal libraries are stubbed; event routing and rendering are real.
const build=await Bun.build({
  entrypoints:[new URL('../public/app.js',import.meta.url).pathname],
  target:'browser',format:'iife',write:false,
  plugins:[{name:'unused-ui-libraries',setup(builder){
    builder.onResolve({filter:/^(lottie-web\/|@xterm\/)/},args=>({path:args.path,namespace:'ui-stub'}));
    builder.onLoad({filter:/.*/,namespace:'ui-stub'},()=>({loader:'js',contents:'export default {loadAnimation(){return {pause(){},play(){},destroy(){}}}}; export class Terminal {} export class FitAddon {}'}));
  }}],
});
if(!build.success)throw new Error(`UI test build failed: ${build.logs.join('\n')}`);
const source=await build.outputs[0].text();
const html=readFileSync(new URL('../public/index.html',import.meta.url),'utf8');

async function createTab(transport:string,threadId:string,handleRpc?:(payload:any)=>any,tabOptions:{storage?:Record<string,string>;storageQuota?:number;indexedDB?:any;profile?:string;thread?:string;restoreThread?:boolean;account?:()=>Promise<Response>;approvalModelRouting?:boolean;resizeObserver?:any;files?:(url:URL)=>Response|Promise<Response>}={}){
  const url=new URL('http://codex-webui.test/');if(tabOptions.profile)url.searchParams.set('profile',tabOptions.profile);
  if(tabOptions.thread)url.searchParams.set('thread',tabOptions.thread);
  const dom=new JSDOM(html,{url:url.href,runScripts:'outside-only',storageQuota:tabOptions.storageQuota});
  const window=dom.window as any,calls:any[]=[];
  if(tabOptions.indexedDB)window.indexedDB=tabOptions.indexedDB;
  let socket:any,events:any;
  const rpcResult=async(payload:any)=>{
    calls.push(payload);
    if(handleRpc)return handleRpc(payload);
    if(payload.type==='codex/response'||payload.type==='codex/error')return {type:'ack'};
    expect(['turn/start','turn/steer','turn/interrupt','thread/resume','thread/queue/start']).not.toContain(payload.method);
    return {type:'rpc/result',id:payload.id,result:{data:[],nextCursor:null,active:false,thread:{id:payload.params.threadId,turns:[]}}};
  };
  class MockWebSocket{
    static CONNECTING=0;static OPEN=1;static CLOSING=2;static CLOSED=3;
    readyState=1;onmessage:any;
    constructor(){if(transport==='sse')throw new Error('Use mocked SSE');socket=this}
    send(raw:string){void rpcResult(JSON.parse(raw)).then(result=>this.onmessage?.({data:JSON.stringify(result)}))}
    close(){this.readyState=3}
  }
  window.WebSocket=MockWebSocket;
  window.EventSource=class{constructor(){events=this}close(){}};
  window.matchMedia=(media:string)=>({matches:false,media,addEventListener(){},removeEventListener(){}});
  window.CSS={escape:(value:string)=>value.replace(/[^\w-]/g,'_')};
  if(tabOptions.resizeObserver)window.ResizeObserver=tabOptions.resizeObserver;
  window.requestAnimationFrame=()=>0;
  // Prevent background polling and toast timers from making network calls.
  window.setTimeout=()=>1;window.clearTimeout=()=>{};
  window.fetch=async(resource:string,options:any={})=>{
    const url=new URL(resource,window.location.href);
    if(url.pathname==='/api/rpc')return Response.json(await rpcResult(JSON.parse(options.body)));
    if(url.pathname==='/api/codex/respond'){const payload=JSON.parse(options.body);return Response.json(await rpcResult({...payload,type:payload.error?'codex/error':'codex/response'}))}
    if(url.pathname==='/api/config')return Response.json({home:'/tmp',defaultCwd:'/tmp/shared-project',approvalModelRouting:tabOptions.approvalModelRouting??true,speedControl:true});
    if(url.pathname==='/api/account'&&tabOptions.account)return tabOptions.account();
    if(url.pathname.startsWith('/api/files/')&&tabOptions.files)return tabOptions.files(url);
    return Response.json({});
  };
  window.localStorage.setItem('codex-webui-locale','en');
  for(const [key,value]of Object.entries(tabOptions.storage||{}))window.localStorage.setItem(key,value);
  window.eval(source);
  for(let i=0;i<5;i++)await Promise.resolve();
  const api=window.__codexWebuiDebug;
  if(tabOptions.indexedDB)for(let i=0;i<100&&api.state.transport!==transport;i++)await Bun.sleep(1);
  // Explicit frame boundaries keep the mocked transport deterministic.
  const notify=api.notify;api.notify=(...args:any[])=>{const result=notify(...args);api.flushConversationRender();return result};
  expect(api.state.transport).toBe(transport);
  if(!tabOptions.restoreThread){api.startNewTask();api.state.active={id:threadId,name:threadId,cwd:'/tmp/shared-project',turns:[]};api.renderHeader()}
  return {dom,api,calls,document:window.document,emit(message:any){(api.state.transport==='ws'?socket:events).onmessage({data:JSON.stringify(message)});api.flushConversationRender()}};
}

describe('same-project session isolation',()=>{
  for(const transport of ['ws','sse'])test(`${transport} broadcasts update only the session open in each tab`,async()=>{
    const tabs=[await createTab(transport,'session-a'),await createTab(transport,'session-b')];
    try{
      const broadcast=(message:any)=>{for(const tab of tabs)tab.emit(message)};
      const notify=(method:string,params:any)=>broadcast({type:'codex/notification',payload:{method,params}});
      for(const threadId of ['session-a','session-b']){
        const turnId=`${threadId}-turn`;
        notify('turn/started',{threadId,turn:{id:turnId,status:'inProgress',items:[]}});
        // Identical item IDs must still remain isolated by threadId.
        notify('item/started',{threadId,turnId,item:{id:'shared-message-id',type:'agentMessage',phase:'commentary',text:''}});
        notify('item/agentMessage/delta',{threadId,turnId,itemId:'shared-message-id',delta:`Output from ${threadId}`});
        notify('item/reasoning/summaryTextDelta',{threadId,turnId,itemId:`${threadId}-reasoning`,delta:`Reasoning for ${threadId}`});
        notify('item/started',{threadId,turnId,item:{id:`${threadId}-command`,type:'commandExecution',command:`echo ${threadId}`}});
        notify('item/commandExecution/outputDelta',{threadId,turnId,itemId:`${threadId}-command`,delta:`Command output ${threadId}`});
        notify('item/commandExecution/terminalInteraction',{threadId,turnId,itemId:`${threadId}-command`,stdin:`echo ${threadId}\n`});
        notify('item/fileChange/patchUpdated',{threadId,turnId,itemId:`${threadId}-file`,changes:[{path:`/tmp/shared-project/${threadId}.txt`,diff:'@@ -1 +1 @@\n-old\n+new\n'}]});
        notify('item/fileChange/outputDelta',{threadId,turnId,itemId:`${threadId}-file`,delta:`File output ${threadId}`});
        notify('turn/diff/updated',{threadId,turnId,diff:`diff --git a/${threadId}.txt b/${threadId}.txt\n--- a/${threadId}.txt\n+++ b/${threadId}.txt\n@@ -1 +1 @@\n-old\n+new\n`});
        notify('item/completed',{threadId,turnId,item:{id:`${threadId}-final`,type:'agentMessage',phase:'final_answer',text:`Final from ${threadId}`}});
        broadcast({type:'codex/request',payload:{id:threadId==='session-a'?81:82,method:'item/commandExecution/requestApproval',params:{threadId,turnId,itemId:`${threadId}-approval`,command:`approve ${threadId}`,availableDecisions:['accept','decline']}}});
        notify('thread/tokenUsage/updated',{threadId,turnId,tokenUsage:{last:{reasoningOutputTokens:threadId==='session-a'?111:222}}});
      }
      for(const [index,tab]of tabs.entries()){
        const own=index===0?'session-a':'session-b',other=index===0?'session-b':'session-a',state=tab.api.state,text=tab.document.querySelector('#conversation').textContent;
        expect(text).toContain(`Output from ${own}`);expect(text).toContain(`Final from ${own}`);expect(text).not.toContain(other);
        expect([...state.turns.keys()]).toEqual([`${own}-turn`]);
        expect(tab.document.querySelector('#sendButton').dataset.turnId).toBe(`${own}-turn`);
        expect([...state.changes.keys()]).toEqual([`/tmp/shared-project/${own}.txt`]);
        expect([...state.turnDiffs.keys()]).toEqual([`${own}-turn`]);expect([...state.requestCards.keys()]).toEqual([index===0?81:82]);
        expect(text).toContain(index===0?'111 tokens':'222 tokens');
      }
      notify('error',{threadId:'session-b',turnId:'session-b-turn',error:{message:'Only session-b failed.'},willRetry:false});
      expect(tabs[0].document.querySelector('#toast').textContent).not.toContain('Only session-b failed.');
      expect(tabs[1].document.querySelector('#toast').textContent).toContain('Only session-b failed.');
      notify('turn/completed',{threadId:'session-b',turn:{id:'session-b-turn',status:'completed',items:[]}});
      expect(tabs[0].document.querySelector('#sendButton').dataset.turnId).toBe('session-a-turn');
      notify('serverRequest/resolved',{threadId:'session-b',requestId:82});
      expect(tabs[0].document.querySelectorAll('.approval-card')).toHaveLength(1);expect(tabs[1].document.querySelectorAll('.approval-card')).toHaveLength(0);
      tabs[0].api.startNewTask();
      notify('item/agentMessage/delta',{threadId:'session-b',turnId:'session-b-turn',itemId:'late-message',delta:'Late foreign output'});
      broadcast({type:'codex/request',payload:{id:83,method:'item/commandExecution/requestApproval',params:{threadId:'session-b',turnId:'session-b-turn',command:'approve late'}}});
      expect(tabs[0].document.querySelector('#conversation').textContent).not.toContain('Late foreign output');
      expect(tabs[0].document.querySelectorAll('.approval-card')).toHaveLength(0);
      notify('thread/name/updated',{threadId:'session-b',threadName:'Renamed session-b'});
      expect(tabs[1].document.querySelector('#threadTitle').textContent).toBe('Renamed session-b');
    }finally{for(const tab of tabs)tab.dom.window.close()}
  },30000);
});

async function flushUi(){for(let i=0;i<60;i++)await Promise.resolve()}

describe('streaming render isolation',()=>{
  for(const transport of ['ws','sse'])test(`${transport} buffers dense text without reprojecting long history and keeps cached state current`,async()=>{
    const tab=await createTab(transport,'streaming-thread');
    try{
      tab.api.syncTurnSnapshot({id:'stream-turn',status:'inProgress',items:[
        {id:'stream-user',type:'userMessage',content:[{type:'text',text:'Preserve this bubble'}]},
        ...Array.from({length:200},(_,i)=>({id:`old-tool-${i}`,type:'commandExecution',status:'completed',command:'echo done',aggregatedOutput:'done'})),
        {id:'stream-answer',type:'agentMessage',phase:'commentary',text:''},
      ]});
      const turns=tab.api.state.active.turns,answer=turns[0].items.at(-1),activities=tab.api.state.activityItems;
      const body=tab.document.querySelector('[data-item-id="stream-answer"] .message-text')||tab.api.state.items.get('stream-answer').querySelector('.message-text');
      const bubble=tab.document.querySelector('[data-item-id="stream-user"]');
      const frames:Array<()=>void>=[];tab.dom.window.requestAnimationFrame=(callback:()=>void)=>{frames.push(callback);return frames.length};
      tab.api.conversationStore.turns=()=>{throw new Error('No full projections for streaming deltas')};
      const connection=transport==='ws'?tab.api.state.ws:tab.api.state.events;
      for(let i=0;i<80;i++)connection.onmessage({data:JSON.stringify({type:'codex/notification',payload:{method:'item/agentMessage/delta',params:{threadId:'streaming-thread',turnId:'stream-turn',itemId:'stream-answer',delta:'字'}}})});
      expect(frames).toHaveLength(1);expect(body.dataset.raw).toBe('');
      expect(answer.text).toBe('字'.repeat(80));expect(tab.api.state.active.turns).toBe(turns);expect(tab.api.state.activityItems).toBe(activities);
      frames[0]();expect(body.dataset.raw).toBe('字'.repeat(80));expect(bubble.isConnected).toBe(true);
      expect(tab.api.state.activityItems.get('stream-turn').get('stream-answer').text).toBe('字'.repeat(80));
      expect(tab.calls.some(call=>['turn/start','thread/resume','turn/interrupt','thread/revert'].includes(call.method))).toBe(false);
    }finally{tab.dom.window.close()}
  },30000);
});

describe('activity output lifetime',()=>{
  for(const transport of ['ws','sse'])test(`${transport} collapsed command output stays out of the DOM and reopens with the latest output`,async()=>{
    const tab=await createTab(transport,'lazy-output');
    try{
      tab.api.syncTurnSnapshot({id:'lazy-turn',status:'inProgress',items:[{id:'lazy-command',type:'commandExecution',status:'inProgress',command:'printf output',aggregatedOutput:'initial command output'}]});
      const row=tab.document.querySelector('[data-item-id="lazy-command"]'),out=row.nextElementSibling;
      expect(out.childNodes).toHaveLength(0);row.click();expect(out.querySelector('.command-shell-output pre').textContent).toBe('initial command output');
      row.click();expect(out.childNodes).toHaveLength(0);
      tab.api.notify('item/commandExecution/outputDelta',{threadId:'lazy-output',turnId:'lazy-turn',itemId:'lazy-command',delta:' and latest output'});
      expect(out.childNodes).toHaveLength(0);row.click();expect(out.querySelector('.command-shell-output pre').textContent).toBe('initial command output and latest output');
      row.click();expect(out.childNodes).toHaveLength(0);
    }finally{tab.dom.window.close()}
  },30000);

  test('removing an active activity destroys its animation and does not retain detached rows',async()=>{
    const tab=await createTab('ws','released-activity');let destroyed=0;
    try{
      tab.api.syncTurnSnapshot({id:'old-activity-turn',status:'inProgress',items:[{id:'old-search',type:'webSearch',status:'inProgress',query:'synthetic fixture'}]});await flushUi();
      const row=tab.document.querySelector('[data-item-id="old-search"]');tab.api.state.motion.set(row,{destroy(){destroyed++}});
      tab.api.conversationStore.reset({threadId:'released-activity',profile:null});
      tab.api.syncTurnSnapshot({id:'new-small-turn',status:'inProgress',items:[{id:'new-small-response',type:'agentMessage',text:'New content'}]});
      expect(destroyed).toBe(1);expect(tab.api.state.motion.size).toBe(0);expect(row.isConnected).toBe(false);expect(tab.api.state.activities.size).toBe(0);
      tab.api.startNewTask();expect(destroyed).toBe(1);
    }finally{tab.dom.window.close()}
  },30000);
});

describe('external conversation input lock',()=>{
  for(const transport of ['ws','sse']){
    test(`${transport} preserves drafts and live output while locked, then enables input when the writer exits`,async()=>{
      let locked:boolean|null=true,status='inProgress';
      const tab=await createTab(transport,'external-thread',payload=>{
        const inputStatus={threadId:'external-thread',locked};
        if(payload.method==='thread/read')return rpcReply(payload,{thread:{id:'external-thread',cwd:'/tmp/shared-project',status:{type:'notLoaded'}},inputStatus});
        if(payload.method==='thread/turns/list')return rpcReply(payload,{data:[{...historyTurn(1),status}],nextCursor:null,inputStatus});
        if(payload.method==='host/thread/live')return rpcReply(payload,{active:true,turn:{id:'history-1',status:'inProgress',items:[]}});
        if(payload.method==='thread/resume')return rpcReply(payload,{thread:{id:'external-thread',canAcceptDirectInput:true},inputStatus:{threadId:'external-thread',locked:false}});
        if(payload.method==='turn/start')return rpcReply(payload,{turn:{id:'new-turn',status:'inProgress',items:[]}});
        return historyRpcResult(payload);
      });
      try{
        const prompt=tab.document.querySelector('#prompt'),form=tab.document.querySelector('#composer'),send=tab.document.querySelector('#sendButton');
        prompt.value='Keep this draft.';await tab.api.openThread('external-thread');await flushUi();
        expect(prompt.disabled).toBe(true);expect(send.disabled).toBe(true);expect(form.hasAttribute('inert')).toBe(true);expect(form.classList.contains('is-locked')).toBe(true);
        expect(prompt.placeholder).toContain('another Codex app or CLI');expect(prompt.value).toBe('Keep this draft.');
        form.dispatchEvent(new tab.dom.window.Event('submit',{bubbles:true,cancelable:true}));
        prompt.dispatchEvent(new tab.dom.window.KeyboardEvent('keydown',{key:'Enter',ctrlKey:true,bubbles:true,cancelable:true}));
        send.click();await flushUi();
        expect(tab.calls.some(call=>['thread/resume','turn/start','turn/steer','turn/interrupt','thread/queue/add','thread/queue/start'].includes(call.method))).toBe(false);
        tab.api.notify('item/agentMessage/delta',{threadId:'external-thread',turnId:'history-1',itemId:'answer-1',delta:' Live output remains visible.'});
        expect(tab.document.querySelector('#conversation').textContent).toContain('Live output remains visible.');
        status='completed';await tab.api.syncActiveThread();expect(prompt.disabled).toBe(true);
        locked=null;await tab.api.syncActiveThread();expect(prompt.disabled).toBe(true);
        tab.dom.window.__codexWebuiI18n.setPreference('zh-CN');expect(prompt.placeholder).toContain('其他 Codex 应用或 CLI');
        locked=false;await tab.api.syncActiveThread();
        expect(prompt.disabled).toBe(false);expect(send.disabled).toBe(false);expect(form.hasAttribute('inert')).toBe(false);expect(prompt.value).toBe('Keep this draft.');
        form.dispatchEvent(new tab.dom.window.Event('submit',{bubbles:true,cancelable:true}));await flushUi();
        expect(tab.calls.filter(call=>['thread/resume','turn/start'].includes(call.method)).map(call=>call.method)).toEqual(['thread/resume','turn/start']);
      }finally{tab.dom.window.close()}
    },30000);

    test(`${transport} checks ownership before enabling a newly opened chat and ignores a late lock after starting a new chat`,async()=>{
      let release!:(value:any)=>void;
      const tab=await createTab(transport,'previous-thread',payload=>{
        if(payload.method==='thread/read')return new Promise(resolve=>{release=result=>resolve(rpcReply(payload,result))});
        return historyRpcResult(payload);
      });
      try{
        const opening=tab.api.openThread('pending-thread'),prompt=tab.document.querySelector('#prompt');
        expect(prompt.disabled).toBe(true);expect(prompt.placeholder).toContain('Checking');
        tab.api.startNewTask();expect(prompt.disabled).toBe(false);
        release({thread:{id:'pending-thread'},inputStatus:{threadId:'pending-thread',locked:true}});await opening;
        expect(tab.api.state.active).toBeNull();expect(prompt.disabled).toBe(false);expect(tab.document.querySelector('#composer').classList.contains('is-locked')).toBe(false);
      }finally{tab.dom.window.close()}
    },30000);

    test(`${transport} never starts restored queued input while an idle CLI owns the conversation`,async()=>{
      const tab=await createTab(transport,'queued-external',payload=>{
        const inputStatus={threadId:'queued-external',locked:true};
        if(payload.method==='thread/read')return rpcReply(payload,{thread:{id:'queued-external',cwd:'/tmp/shared-project'},inputStatus});
        if(payload.method==='thread/turns/list')return rpcReply(payload,{data:[historyTurn(1)],nextCursor:null,inputStatus});
        if(payload.method==='thread/queue/list')return rpcReply(payload,{data:[{id:'queued-entry',clientUserMessageId:'queued-client',input:[{type:'text',text:'Keep this queued input.'}]}],nextCursor:null});
        return historyRpcResult(payload);
      });
      try{
        await tab.api.openThread('queued-external');await flushUi();
        expect(tab.document.querySelector('#prompt').disabled).toBe(true);
        expect(tab.document.querySelector('#conversation').textContent).toContain('Keep this queued input.');
        expect(tab.calls.some(call=>['thread/queue/start','thread/resume','turn/start'].includes(call.method))).toBe(false);
      }finally{tab.dom.window.close()}
    },30000);
  }
});

describe('live side-agent status',()=>{
  for(const transport of ['ws','sse']){
    test(`${transport} reports idle independently of spawn history and keeps newer notifications over older polls`,async()=>{
      let release:any,delay=false,fail=false;
      const tab=await createTab(transport,'parent',payload=>{
        if(payload.method==='host/thread/activity'){
          expect(payload.params.resolveUnlisted).toBe(true);
          if(fail)return {type:'rpc/error',id:payload.id,error:'Disconnected'};
          const result={data:[{id:'child-idle',activity:'idle'},{id:'child-busy',activity:'running'}]};
          return delay?new Promise(resolve=>{release=()=>resolve(rpcReply(payload,result))}):rpcReply(payload,result);
        }
        return historyRpcResult(payload);
      },{profile:'bifrost'});
      try{
        const item={id:'spawn',type:'collabAgentToolCall',tool:'spawnAgent',status:'completed',receiverThreadIds:['child-idle'],agentsStates:{'child-idle':{status:'running'}}};
        tab.api.syncTurnSnapshot({id:'parent-turn',status:'inProgress',items:[item,{id:'child-event',type:'subAgentActivity',agentThreadId:'child-busy',kind:'interacted'}]});
        const status=(id:string)=>tab.document.querySelector(`.side-task-card[data-thread-id="${id}"] .side-task-status`).textContent;
        expect(status('child-idle')).toBe('unknown');
        await tab.api.syncSideTaskActivities(true);expect(status('child-idle')).toBe('idle');expect(status('child-busy')).toBe('running');
        const originalCard=tab.document.querySelector('.side-task-card[data-thread-id="child-idle"]');
        tab.api.syncTurnSnapshot({id:'parent-turn',status:'inProgress',items:[{...item,id:'old-spawn-copy'}]});expect(status('child-idle')).toBe('idle');
        expect(tab.document.querySelector('.side-task-card[data-thread-id="child-idle"]')).toBe(originalCard);
        const link=tab.document.querySelector('.side-task-card[data-thread-id="child-idle"]');expect(link.tagName).toBe('A');
        expect(new URL(link.href).searchParams.get('thread')).toBe('child-idle');expect(new URL(link.href).searchParams.get('profile')).toBe('bifrost');
        const calls=tab.calls.length;await link.onclick(new tab.dom.window.MouseEvent('click',{button:0,ctrlKey:true}));expect(tab.calls).toHaveLength(calls);expect(tab.api.state.active.id).toBe('parent');
        delay=true;const pending=tab.api.syncSideTaskActivities(true);await flushUi();
        tab.api.notify('thread/status/changed',{threadId:'child-idle',status:{type:'active',activeFlags:[]}});expect(status('child-idle')).toBe('running');
        release();await pending;expect(status('child-idle')).toBe('running');
        tab.api.notify('turn/completed',{threadId:'child-busy',turn:{id:'child-turn',status:'completed',items:[]}});expect(status('child-busy')).toBe('idle');
        delay=false;fail=true;await tab.api.syncSideTaskActivities(true);expect(status('child-idle')).toBe('unknown');
      }finally{tab.dom.window.close()}
    },30000);

    test(`${transport} discards an old parent's side-agent poll after switching conversations`,async()=>{
      let release:any;
      const tab=await createTab(transport,'old-parent',payload=>payload.method==='host/thread/activity'?new Promise(resolve=>{release=()=>resolve(rpcReply(payload,{data:[{id:'child',activity:'idle'}]}))}):historyRpcResult(payload));
      try{
        const item={id:'child-event',type:'subAgentActivity',agentThreadId:'child',kind:'created'};
        tab.api.syncTurnSnapshot({id:'old-turn',status:'inProgress',items:[item]});const pending=tab.api.syncSideTaskActivities(true);await flushUi();
        tab.api.startNewTask();tab.api.state.active={id:'new-parent',cwd:'/tmp',turns:[]};tab.api.syncTurnSnapshot({id:'new-turn',status:'inProgress',items:[item]});
        release();await pending;
        expect(tab.document.querySelector('.side-task-status').textContent).toBe('unknown');expect(tab.api.state.active.id).toBe('new-parent');
      }finally{tab.dom.window.close()}
    },30000);
  }
});

describe('conversation model settings',()=>{
  const models=[
    {model:'gpt-model-a',displayName:'Model A',isDefault:true,defaultReasoningEffort:'medium',supportedReasoningEfforts:['low','medium','xhigh'].map(reasoningEffort=>({reasoningEffort}))},
    {model:'gpt-model-b',displayName:'Model B',defaultReasoningEffort:'medium',supportedReasoningEfforts:['low','medium','xhigh'].map(reasoningEffort=>({reasoningEffort}))},
  ];
  const thread=(id:string)=>({id,name:id,cwd:'/tmp/shared-project',model:'gpt-model-a',reasoningEffort:id==='original'?'xhigh':'low',canAcceptDirectInput:true});
  const rpc=(payload:any)=>{
    if(payload.method==='model/list')return rpcReply(payload,{data:models});
    if(payload.method==='thread/list')return rpcReply(payload,{data:['original','other'].map(thread)});
    if(payload.method==='thread/read')return rpcReply(payload,{thread:thread(payload.params.threadId)});
    return historyRpcResult(payload);
  };
  function chooseModel(tab:any,model:string){tab.document.querySelector('#modelButton').click();tab.document.querySelector('#modelSubmenuButton').click();tab.document.querySelector(`[data-model="${model}"]`).click()}
  function chooseEffort(tab:any,effort:string){tab.document.querySelector('#modelButton').click();tab.document.querySelector(`[data-value="${effort}"]`).click()}

  for(const transport of ['ws','sse'])for(const profile of [undefined,'bifrost'])test(`${transport} model and effort follow the conversation in ${profile||'subscriptions'}`,async()=>{
    const key=profile?'codex-webui-model:profile:bifrost':'codex-webui-model';
    const tab=await createTab(transport,'unused',rpc,{profile,restoreThread:true,storage:{[key]:'gpt-model-b'}});
    try{
      await tab.api.loadInitial();await tab.api.openThread('original');
      expect(tab.api.state.selectedModel).toBe('gpt-model-a');expect(tab.document.querySelector('#effortSelect').value).toBe('xhigh');
      tab.api.startNewTask();chooseModel(tab,'gpt-model-b');chooseEffort(tab,'low');
      await tab.api.openThread('original');
      expect(tab.api.state.selectedModel).toBe('gpt-model-a');expect(tab.document.querySelector('#effortSelect').value).toBe('xhigh');
      await tab.api.openThread('other');expect(tab.document.querySelector('#effortSelect').value).toBe('low');
      chooseModel(tab,'gpt-model-b');
      await tab.api.openThread('original');expect(tab.api.modelRequestPolicy(true)).toMatchObject({model:'gpt-model-a',effort:'xhigh'});
      await tab.api.openThread('other');expect(tab.api.modelRequestPolicy(true)).toMatchObject({model:'gpt-model-b',effort:'low'});
      tab.api.startNewTask();expect(tab.api.state.selectedModel).toBe('gpt-model-b');expect(tab.document.querySelector('#effortSelect').value).toBe('low');
      expect(tab.dom.window.localStorage.getItem(key)).toBe('gpt-model-b');
      expect(tab.calls.some(call=>['turn/start','thread/resume','thread/settings/update'].includes(call.method))).toBe(false);
    }finally{tab.dom.window.close()}
  },30000);

  test('refresh restores an unsent per-conversation choice without changing other conversations',async()=>{
    const first=await createTab('ws','unused',rpc,{profile:'bifrost',restoreThread:true});
    let storage:Record<string,string>;
    try{await first.api.loadInitial();await first.api.openThread('other');chooseModel(first,'gpt-model-b');chooseEffort(first,'xhigh');storage=Object.fromEntries(Object.entries(first.dom.window.localStorage))}
    finally{first.dom.window.close()}
    const refreshed=await createTab('ws','unused',rpc,{profile:'bifrost',restoreThread:true,thread:'other',storage});
    try{
      await refreshed.api.loadInitial();expect(refreshed.api.modelRequestPolicy(true)).toMatchObject({model:'gpt-model-b',effort:'xhigh'});
      await refreshed.api.openThread('original');expect(refreshed.api.modelRequestPolicy(true)).toMatchObject({model:'gpt-model-a',effort:'xhigh'});
    }finally{refreshed.dom.window.close()}
  },30000);

  test('new-chat model and effort survive thread creation and are passed to the first turn',async()=>{
    const tab=await createTab('ws','unused',payload=>{
      if(payload.method==='thread/start')return rpcReply(payload,{thread:{...thread('created'),model:'gpt-model-b'},model:'gpt-model-b',reasoningEffort:'medium'});
      if(payload.method==='turn/start')return rpcReply(payload,{turn:{id:'first-turn',status:'inProgress',items:[]}});
      return rpc(payload);
    },{profile:'bifrost',restoreThread:true});
    try{
      await tab.api.loadInitial();chooseModel(tab,'gpt-model-b');chooseEffort(tab,'low');
      tab.document.querySelector('#prompt').value='Mocked first turn';tab.document.querySelector('#composer').dispatchEvent(new tab.dom.window.Event('submit',{bubbles:true,cancelable:true}));await flushUi();
      expect(tab.calls.find(call=>call.method==='thread/start').params.model).toBe('gpt-model-b');
      expect(tab.calls.find(call=>call.method==='turn/start').params).toMatchObject({threadId:'created',model:'gpt-model-b',effort:'low'});
      await tab.api.openThread('original');expect(tab.api.state.selectedModel).toBe('gpt-model-a');
    }finally{tab.dom.window.close()}
  },30000);

  test('resume does not overwrite pending picks and later native model changes are reflected',async()=>{
    const tab=await createTab('ws','unused',payload=>{
      if(payload.method==='thread/read')return rpcReply(payload,{thread:{...thread('original'),canAcceptDirectInput:false}});
      if(payload.method==='thread/resume')return rpcReply(payload,{thread:thread('original'),model:'gpt-model-a',reasoningEffort:'xhigh'});
      if(payload.method==='turn/start')return rpcReply(payload,{turn:{id:'resumed-turn',status:'inProgress',items:[]}});
      return rpc(payload);
    },{profile:'bifrost',restoreThread:true});
    try{
      await tab.api.loadInitial();await tab.api.openThread('original');chooseModel(tab,'gpt-model-b');chooseEffort(tab,'low');
      tab.document.querySelector('#prompt').value='Mocked resume';tab.document.querySelector('#composer').dispatchEvent(new tab.dom.window.Event('submit',{bubbles:true,cancelable:true}));await flushUi();
      expect(tab.calls.find(call=>call.method==='turn/start').params).toMatchObject({model:'gpt-model-b',effort:'low'});
      tab.emit({type:'codex/notification',payload:{method:'thread/settings/updated',params:{threadId:'original',threadSettings:{model:'gpt-model-a',effort:'xhigh'}}}});
      expect(tab.api.state.selectedModel).toBe('gpt-model-a');expect(tab.document.querySelector('#effortSelect').value).toBe('xhigh');
    }finally{tab.dom.window.close()}
  },30000);

  test('a historical model missing from the catalog is shown rather than replaced by a global choice',async()=>{
    const tab=await createTab('ws','unused',payload=>payload.method==='thread/read'?rpcReply(payload,{thread:{...thread('original'),model:'retired/model'}}):rpc(payload),{profile:'bifrost',restoreThread:true});
    try{
      await tab.api.loadInitial();await tab.api.openThread('original');
      expect(tab.document.querySelector('#modelLabel').textContent).toBe('retired/model');
      expect(tab.api.modelRequestPolicy(true)).toMatchObject({model:'retired/model',effort:'xhigh'});
    }finally{tab.dom.window.close()}
  },30000);

  test('storage changes synchronize only the current conversation and retain native reasoning levels',async()=>{
    const tab=await createTab('ws','unused',payload=>payload.method==='thread/read'?rpcReply(payload,{thread:{...thread('original'),reasoningEffort:'max'}}):rpc(payload),{profile:'bifrost',restoreThread:true});
    try{
      await tab.api.loadInitial();await tab.api.openThread('original');
      expect(tab.document.querySelector('#effortSelect').value).toBe('max');expect(tab.api.modelRequestPolicy(true).effort).toBe('max');
      const {window}=tab.dom;
      for(const id of ['other','original']){
        const key=`codex-webui-thread-model-settings:${id}:profile:bifrost`;
        window.localStorage.setItem(key,JSON.stringify({model:'gpt-model-b',effort:'low'}));
        window.dispatchEvent(new window.StorageEvent('storage',{key}));
        expect(tab.api.state.selectedModel).toBe(id==='other'?'gpt-model-a':'gpt-model-b');
      }
      expect(tab.api.modelRequestPolicy(true)).toMatchObject({model:'gpt-model-b',effort:'low'});
    }finally{tab.dom.window.close()}
  },30000);
});

describe('model speed control',()=>{
  const key='codex-webui-speed';
  const fastModel={model:'gpt-6.1-sol',displayName:'GPT-6.1-Sol',isDefault:true,defaultReasoningEffort:'high',supportedReasoningEfforts:[{reasoningEffort:'high'}],serviceTiers:[{id:'priority',name:'Fast',description:'Faster output'}]};
  for(const transport of ['ws','sse'])for(const profile of [undefined,'bifrost'])test(`${transport} selects native Fast and Standard without changing reasoning for ${profile||'subscriptions'}`,async()=>{
    const tab=await createTab(transport,'speed-thread',payload=>{
      if(payload.method==='model/list')return rpcReply(payload,{data:[fastModel]});
      if(payload.method==='turn/start')return rpcReply(payload,{turn:{id:'speed-turn',status:'inProgress',items:[]}});
      return historyRpcResult(payload);
    },{profile});
    try{
      await tab.api.loadInitial();await flushUi();
      expect(tab.api.modelRequestPolicy(true)).not.toHaveProperty('serviceTier');
      const effort=tab.document.querySelector('#effortSelect').value,model=tab.api.state.selectedModel,calls=tab.calls.length;
      tab.document.querySelector('#modelButton').click();tab.document.querySelector('[data-speed="fast"]').click();
      expect(tab.calls).toHaveLength(calls);expect(tab.api.state.selectedModel).toBe(model);expect(tab.document.querySelector('#effortSelect').value).toBe(effort);
      expect(tab.api.modelRequestPolicy(true).serviceTier).toBe('fast');expect(tab.document.querySelector('#effortLabel').textContent).toContain('Fast');
      tab.api.state.active.canAcceptDirectInput=true;tab.document.querySelector('#prompt').value='Offline speed fixture.';
      tab.document.querySelector('#composer').dispatchEvent(new tab.dom.window.Event('submit',{bubbles:true,cancelable:true}));await flushUi();
      expect(tab.calls.find(call=>call.method==='turn/start').params).toMatchObject({serviceTier:'fast'});
      const sentCalls=tab.calls.length;
      tab.document.querySelector('#modelButton').click();tab.document.querySelector('[data-speed="standard"]').click();
      expect(tab.api.modelRequestPolicy(true).serviceTier).toBeNull();expect(tab.document.querySelector('#effortLabel').textContent).not.toContain('Fast');expect(tab.calls).toHaveLength(sentCalls);
      tab.document.querySelector('#modelButton').click();tab.document.querySelector('[data-speed="default"]').click();
      expect(tab.api.modelRequestPolicy(true)).not.toHaveProperty('serviceTier');
      expect(tab.dom.window.localStorage.getItem(profile?`${key}:profile:${profile}`:key)).toBeNull();
      expect(tab.calls.some(call=>call.method==='turn/interrupt')).toBe(false);
    }finally{tab.dom.window.close()}
  },30000);

  test('remembers speed per profile and clears Fast for unsupported models and disabled features',async()=>{
    let enabled=true;
    const tab=await createTab('ws','profile-speed',payload=>payload.method==='model/list'?rpcReply(payload,{data:[fastModel,{model:'ZUI/deepseek-v4.1-flash',displayName:'DeepSeek',supportedReasoningEfforts:[]}],fastModeEnabled:enabled}):historyRpcResult(payload),{profile:'bifrost',storage:{[key]:'standard',[`${key}:profile:bifrost`]:'fast'}});
    try{
      await tab.api.loadInitial();await flushUi();expect(tab.api.modelRequestPolicy(true).serviceTier).toBe('fast');
      tab.document.querySelector('#modelButton').click();tab.document.querySelector('#modelSubmenuButton').click();tab.document.querySelector('[data-model="ZUI/deepseek-v4.1-flash"]').click();
      expect(tab.api.modelRequestPolicy(true).serviceTier).toBeNull();tab.document.querySelector('#modelButton').click();expect(tab.document.querySelector('[data-model-menu-speed]')).toBeNull();
      expect(tab.dom.window.localStorage.getItem(key)).toBe('standard');expect(tab.dom.window.localStorage.getItem(`${key}:profile:bifrost`)).toBe('fast');
      tab.document.querySelector('#modelSubmenuButton').click();tab.document.querySelector('[data-model="gpt-6.1-sol"]').click();expect(tab.api.modelRequestPolicy(true).serviceTier).toBe('fast');
      enabled=false;await tab.api.loadInitial();await flushUi();expect(tab.api.modelRequestPolicy(true).serviceTier).toBeNull();
      tab.document.querySelector('#modelButton').click();expect(tab.document.querySelector('[data-model-menu-speed]')).toBeNull();
      tab.api.state.fastModeEnabled=true;tab.api.state.config.speedControl=false;tab.api.renderModels();
      expect(tab.api.modelRequestPolicy(true)).not.toHaveProperty('serviceTier');expect(tab.document.querySelector('[data-model-menu-speed]')).toBeNull();
    }finally{tab.dom.window.close()}
  },30000);
});

describe('conversation links',()=>{
  test('retains remembered conversation restoration when the URL has no conversation',async()=>{
    const tab=await createTab('ws','unused',historyRpcResult,{restoreThread:true,storage:{'codex-webui-active-thread':'remembered-thread'}});
    try{
      await tab.api.loadInitial();await flushUi();
      expect(tab.api.state.active.id).toBe('remembered-thread');
      expect(new URL(tab.dom.window.location.href).searchParams.get('thread')).toBe('remembered-thread');
    }finally{tab.dom.window.close()}
  },30000);

  for(const transport of ['ws','sse'])for(const profile of [undefined,'bifrost']){
    test(`${transport} supports native new-tab actions for ${profile||'the default profile'} without switching the source tab`,async()=>{
      const tab=await createTab(transport,'source',payload=>{
        if(payload.method==='thread/list')return rpcReply(payload,{data:['source','target'].map(id=>({id,name:id,cwd:'/tmp/shared-project'})),nextCursor:null});
        return historyRpcResult(payload);
      },{profile});
      try{
        await tab.api.openThread('source');await tab.api.loadInitial();await flushUi();
        const link=tab.document.querySelector('.thread-item[data-id="target"] .thread-open'),url=new URL(link.href);
        expect(link.tagName).toBe('A');expect(url.searchParams.get('thread')).toBe('target');expect(url.searchParams.get('profile')).toBe(profile||null);
        const calls=tab.calls.length;
        for(const options of [{ctrlKey:true},{metaKey:true},{shiftKey:true},{altKey:true},{button:1}]){
          const type='button' in options?'auxclick':'click';let prevented:boolean|undefined;
          // Suppress only JSDOM's unimplemented navigation, after observing
          // whether the application's link handler left the action native.
          tab.document.addEventListener(type,event=>{prevented=event.defaultPrevented;event.preventDefault()},{once:true});
          link.dispatchEvent(new tab.dom.window.MouseEvent(type,{bubbles:true,cancelable:true,...options}));
          expect(prevented).toBe(false);
          expect(tab.api.state.active.id).toBe('source');
          expect(new URL(tab.dom.window.location.href).searchParams.get('thread')).toBe('source');
        }
        expect(tab.calls).toHaveLength(calls);
        tab.document.querySelector('.thread-item[data-id="target"] .thread-more').click();
        expect(tab.document.querySelector('#threadActionMenu').hidden).toBe(false);expect(tab.api.state.active.id).toBe('source');
        link.click();await flushUi();
        expect(tab.api.state.active.id).toBe('target');
        expect(new URL(tab.dom.window.location.href).searchParams.get('thread')).toBe('target');
        expect(tab.calls.some(call=>['turn/start','turn/steer','turn/interrupt','thread/queue/start'].includes(call.method))).toBe(false);
      }finally{tab.dom.window.close()}
    },30000);

    test(`${transport} opens the linked conversation instead of another tab's remembered selection for ${profile||'the default profile'}`,async()=>{
      const key=profile?`codex-webui-active-thread:profile:${profile}`:'codex-webui-active-thread';
      const tab=await createTab(transport,'unused',historyRpcResult,{profile,thread:'linked-thread',restoreThread:true,storage:{[key]:'other-tab-thread'}});
      try{
        await tab.api.loadInitial();await flushUi();
        expect(tab.api.state.active.id).toBe('linked-thread');
        expect(tab.document.title).toBe('Paged chat · Codex WebUI');
        expect(tab.calls.find(call=>call.method==='thread/read').params.threadId).toBe('linked-thread');
        expect(tab.calls.some(call=>call.method==='thread/read'&&call.params.threadId==='other-tab-thread')).toBe(false);
        await tab.api.openThread('switched-thread');
        expect(tab.document.title).toBe('Paged chat · Codex WebUI');
        expect(new URL(tab.dom.window.location.href).searchParams.get('thread')).toBe('switched-thread');
        // Reconnection/refresh must prefer this tab's URL even if a different
        // tab has since changed the shared localStorage preference.
        tab.dom.window.localStorage.setItem(key,'other-tab-thread');tab.api.state.active=null;
        await tab.api.loadInitial();await flushUi();
        expect(tab.api.state.active.id).toBe('switched-thread');
        tab.api.startNewTask();
        const url=new URL(tab.dom.window.location.href);
        expect(url.searchParams.has('thread')).toBe(false);expect(url.searchParams.get('profile')).toBe(profile||null);
        expect(tab.document.title).toBe('Codex WebUI');
      }finally{tab.dom.window.close()}
    },30000);
  }

  test('settings navigation retains the conversation URL and profile',async()=>{
    const tab=await createTab('ws','source',historyRpcResult,{profile:'bifrost'});
    try{
      await tab.api.openThread('source');
      const dialog=tab.document.querySelector('#settingsDialog');
      dialog.show=()=>{dialog.open=true};dialog.close=()=>{dialog.open=false};
      tab.document.querySelector('#settingsContent').scrollTo=()=>{};
      tab.api.openSettings('general-settings');
      let url=new URL(tab.dom.window.location.href);
      expect(url.pathname).toBe('/settings/general-settings');expect(url.searchParams.get('thread')).toBe('source');expect(url.searchParams.get('profile')).toBe('bifrost');
      tab.dom.window.history.replaceState(null,'',url.href);tab.api.closeSettings();url=new URL(tab.dom.window.location.href);
      expect(url.pathname).toBe('/');expect(url.searchParams.get('thread')).toBe('source');expect(url.searchParams.get('profile')).toBe('bifrost');
    }finally{tab.dom.window.close()}
  },30000);
});

test('composer resizing preserves paused output following and keeps following at the bottom',async()=>{
  let resize=()=>{};
  class Observer{constructor(callback:()=>void){resize=callback}observe(){}disconnect(){}}
  const tab=await createTab('ws','composer-layout',undefined,{resizeObserver:Observer});
  try{
    const root=tab.document.querySelector('#conversation'),dock=tab.document.querySelector('.composer-dock');
    let height=120;
    dock.getBoundingClientRect=()=>({height});
    Object.defineProperties(root,{scrollHeight:{get:()=>2400},clientHeight:{get:()=>600},offsetWidth:{get:()=>800},clientWidth:{get:()=>792}});
    resize();root.dispatchEvent(new tab.dom.window.Event('scroll'));
    expect(tab.api.state.followConversationOutput).toBe(true);
    root.scrollTop=800;root.dispatchEvent(new tab.dom.window.Event('scroll'));
    expect(tab.api.state.followConversationOutput).toBe(false);
    height=190;resize();
    expect(root.scrollTop).toBe(800);expect(tab.api.state.followConversationOutput).toBe(false);
    root.scrollTop=1800;root.dispatchEvent(new tab.dom.window.Event('scroll'));
    expect(tab.api.state.followConversationOutput).toBe(true);
    height=80;resize();root.dispatchEvent(new tab.dom.window.Event('scroll'));
    expect(tab.api.state.followConversationOutput).toBe(true);
    expect(tab.document.querySelector('.conversation-shell').style.getPropertyValue('--composer-height')).toBe('80px');
  }finally{tab.dom.window.close()}
},30000);

describe('remembered approval mode',()=>{
  const storageKey='codex-webui-permission-mode';
  for(const savedMode of [undefined,'codex-profile-default'])test(`profiles use explicit human approval with ${savedMode||'no'} saved mode`,async()=>{
    const tab=await createTab('ws','profile-default',undefined,{profile:'bifrost',storage:savedMode?{[`${storageKey}:profile:bifrost`]:savedMode}:{}});
    try{
      expect(tab.api.state.permissionMode).toBe('default');
      expect(tab.document.querySelector('#modeButton .control-label').textContent).toBe('Ask for approval');
      expect([...tab.document.querySelectorAll('[data-permission-mode]')].map((button:any)=>button.dataset.permissionMode)).toEqual(['default','guardian-approvals','full-access']);
      expect(tab.api.permissionThreadPolicy()).toEqual({approvalModel:null,approvalPolicy:'on-request',approvalsReviewer:'user',sandbox:'workspace-write'});
      expect(tab.api.permissionTurnPolicy('/tmp')).toMatchObject({approvalsReviewer:'user',approvalPolicy:'on-request',sandboxPolicy:{type:'workspaceWrite'}});
    }finally{tab.dom.window.close()}
  },30000);

  for(const transport of ['ws','sse'])for(const mode of ['default','guardian-approvals'])test(`${transport} restores ${mode} across refresh after delayed account loading`,async()=>{
    const first=await createTab(transport,'remember-mode',undefined,{approvalModelRouting:false});
    let storage:Record<string,string>;
    try{
      first.api.renderAccount({type:'chatgpt'});first.api.setPermissionMode(mode);
      storage=Object.fromEntries(Object.entries(first.dom.window.localStorage));
      expect(storage[storageKey]).toBe(mode);
    }finally{first.dom.window.close()}
    let releaseAccount!:(value:Response)=>void;
    const account=new Promise<Response>(resolve=>{releaseAccount=resolve});
    const second=await createTab(transport,'remember-mode',undefined,{storage,account:()=>account,approvalModelRouting:false});
    try{
      await second.api.loadInitial();await flushUi();
      expect(second.dom.window.localStorage.getItem(storageKey)).toBe(mode);
      releaseAccount(Response.json({type:'chatgpt'}));await flushUi();
      expect(second.api.state.account).toMatchObject({type:'chatgpt'});
      expect(second.api.state.permissionMode).toBe(mode);
      expect(second.api.selectedPermission().approvalsReviewer).toBe(mode==='guardian-approvals'?'auto_review':'user');
      expect(second.document.querySelector(`[data-permission-mode="${mode}"]`).getAttribute('aria-checked')).toBe('true');
    }finally{releaseAccount(Response.json({type:'chatgpt'}));await flushUi();second.dom.window.close()}
  },30000);

  test('an explicit new choice wins over the saved mode while account loading is pending',async()=>{
    let releaseAccount!:(value:Response)=>void;
    const account=new Promise<Response>(resolve=>{releaseAccount=resolve});
    const tab=await createTab('sse','new-choice',undefined,{storage:{[storageKey]:'guardian-approvals'},account:()=>account,approvalModelRouting:false});
    try{
      await tab.api.loadInitial();tab.api.setPermissionMode('default');
      releaseAccount(Response.json({type:'chatgpt'}));await flushUi();
      expect(tab.api.state.permissionMode).toBe('default');expect(tab.api.permissionTurnPolicy('/tmp').approvalsReviewer).toBe('user');
      expect(tab.dom.window.localStorage.getItem(storageKey)).toBe('default');
    }finally{releaseAccount(Response.json({type:'chatgpt'}));await flushUi();tab.dom.window.close()}
  },30000);

  test('account lookup failures preserve the preference and retry restores it',async()=>{
    let available=false;
    const tab=await createTab('ws','account-retry',undefined,{storage:{[storageKey]:'guardian-approvals'},account:async()=>{if(!available)throw new TypeError('Offline');return Response.json({type:'chatgpt'})},approvalModelRouting:false});
    try{
      await tab.api.loadInitial();await flushUi();
      expect(tab.api.state.permissionMode).toBe('default');expect(tab.dom.window.localStorage.getItem(storageKey)).toBe('guardian-approvals');
      available=true;await tab.api.loadInitial(true);await flushUi();
      expect(tab.api.state.permissionMode).toBe('guardian-approvals');expect(tab.api.permissionThreadPolicy().approvalsReviewer).toBe('auto_review');
    }finally{tab.dom.window.close()}
  },30000);

  test('API accounts restore the saved mode without opt-in and keep human review until a model is selected',async()=>{
    const tab=await createTab('ws','api-mode',undefined,{storage:{[storageKey]:'guardian-approvals'}});
    try{
      tab.api.renderAccount({type:'apiKey'});
      expect(tab.api.state.permissionMode).toBe('guardian-approvals');expect(tab.api.permissionThreadPolicy().approvalsReviewer).toBe('user');
      expect(tab.document.querySelector('[data-permission-mode="guardian-approvals"]').getAttribute('aria-checked')).toBe('true');
      expect(tab.document.querySelector('#approvalModelPicker').hidden).toBe(false);
      expect(tab.document.querySelector('#settingsAutoReviewRow').hidden).toBe(true);
      expect(tab.document.querySelector('#settingsAutoReviewToggle').checked).toBe(true);
      expect(tab.dom.window.localStorage.getItem(storageKey)).toBe('guardian-approvals');
    }finally{tab.dom.window.close()}
  },30000);

  test('custom permission profiles restore after loading and blocked profiles still fall back',async()=>{
    const mode='profile:team-safe',tab=await createTab('ws','custom-permissions',undefined,{storage:{[storageKey]:mode}});
    try{
      expect(tab.dom.window.localStorage.getItem(storageKey)).toBe(mode);
      tab.api.setPermissionProfiles([{id:'team-safe'}]);expect(tab.api.state.permissionMode).toBe(mode);
      expect(tab.api.permissionTurnPolicy('/tmp').permissions).toBe('team-safe');
      tab.api.setPermissionProfiles([{id:'team-safe',allowed:false}]);expect(tab.api.state.permissionMode).toBe('default');
      expect(tab.dom.window.localStorage.getItem(storageKey)).toBe(mode);
    }finally{tab.dom.window.close()}
  },30000);

  test('Codex profiles remember their own selection independently',async()=>{
    const key=`${storageKey}:profile:test-profile`;
    const tab=await createTab('sse','profile-mode',undefined,{profile:'test-profile',storage:{[storageKey]:'guardian-approvals',[key]:'default'},approvalModelRouting:false});
    try{
      tab.api.renderAccount({type:'chatgpt'});expect(tab.api.state.permissionMode).toBe('default');
      tab.api.setPermissionMode('guardian-approvals');expect(tab.dom.window.localStorage.getItem(key)).toBe('guardian-approvals');
      tab.api.setPermissionMode('default');expect(tab.dom.window.localStorage.getItem(key)).toBe('default');
      expect(tab.dom.window.localStorage.getItem(storageKey)).toBe('guardian-approvals');
    }finally{tab.dom.window.close()}
  },30000);

  test('explicitly hiding full access keeps it deselected after enabling the option again',async()=>{
    const tab=await createTab('ws','hide-full-access');
    try{
      tab.api.setPermissionMode('full-access');tab.api.setPermissionVisibility('fullAccess',false);
      expect(tab.api.state.permissionMode).toBe('default');
      tab.api.setPermissionVisibility('fullAccess',true);expect(tab.api.state.permissionMode).toBe('default');
      expect(tab.dom.window.localStorage.getItem(storageKey)).toBe('default');
    }finally{tab.dom.window.close()}
  },30000);
});

describe('relay auto-review',()=>{
  const visibilityKey='codex-webui-permission-auto-review',modeKey='codex-webui-permission-mode';
  for(const transport of ['ws','sse'])for(const profile of [undefined,'relay'])test(`${transport} offers and restores auto-review without opt-in for ${profile||'default configuration'}`,async()=>{
    const key=(name:string)=>profile?`${name}:profile:${profile}`:name;
    const first=await createTab(transport,'relay-review',undefined,{profile});
    let storage:Record<string,string>;
    try{
      first.api.renderAccount({type:profile?'unknown':'apiKey'});
      const previousCalls=first.calls.length;
      expect(first.api.state.permissionMode).toBe('default');
      expect(first.document.querySelector('[data-permission-mode="guardian-approvals"]')).not.toBeNull();
      expect(first.document.querySelector('#approvalModelPicker').hidden).toBe(true);
      expect(first.document.querySelector('#settingsAutoReviewRow').hidden).toBe(true);
      first.document.querySelector('[data-permission-mode="guardian-approvals"]').click();
      expect(first.api.permissionThreadPolicy()).toEqual({approvalModel:null,approvalPolicy:'on-request',approvalsReviewer:'user',sandbox:'workspace-write'});
      expect(first.document.querySelector('#approvalModelPicker').hidden).toBe(false);
      first.api.chooseApprovalModel('relay-a/codex-auto-review');
      expect(first.api.permissionThreadPolicy()).toEqual({approvalModel:'relay-a/codex-auto-review',approvalPolicy:'on-request',approvalsReviewer:'auto_review',sandbox:'workspace-write'});
      expect(first.api.permissionTurnPolicy('/tmp').sandboxPolicy.type).toBe('workspaceWrite');
      expect(first.api.permissionTurnPolicy('/tmp').approvalsReviewer).toBe('auto_review');
      expect(first.api.permissionTurnPolicy('/tmp').approvalPolicy).toBe('on-request');
      expect(first.calls).toHaveLength(previousCalls);
      storage=Object.fromEntries(Object.entries(first.dom.window.localStorage));
      expect(storage[key(visibilityKey)]).toBeUndefined();expect(storage[key(modeKey)]).toBe('guardian-approvals');
    }finally{first.dom.window.close()}
    let releaseAccount!:(value:Response)=>void;
    const account=new Promise<Response>(resolve=>{releaseAccount=resolve});
    const second=await createTab(transport,'relay-review',undefined,{profile,storage,account:()=>account});
    try{
      await second.api.loadInitial();await flushUi();
      expect(second.api.state.permissionMode).toBe('guardian-approvals');
      releaseAccount(Response.json({type:'apiKey'}));await flushUi();
      expect(second.api.state.permissionMode).toBe('guardian-approvals');
      expect(second.document.querySelector('#settingsAutoReviewRow').hidden).toBe(true);
      expect(second.document.querySelector('#settingsAutoReviewToggle').checked).toBe(true);
      expect(second.document.querySelector('[data-permission-mode="guardian-approvals"]').getAttribute('aria-checked')).toBe('true');
      expect(second.api.permissionTurnPolicy('/tmp').approvalsReviewer).toBe('auto_review');
    }finally{releaseAccount(Response.json({type:'apiKey'}));await flushUi();second.dom.window.close()}
  },30000);

  test('legacy provider opt-in stays within its profile when routing is unavailable',async()=>{
    const storage={[visibilityKey]:'true',[`${visibilityKey}:profile:relay-a`]:'true',[`${modeKey}:profile:relay-a`]:'guardian-approvals'};
    const tab=await createTab('ws','other-relay',undefined,{profile:'relay-b',storage,approvalModelRouting:false});
    try{
      tab.api.renderAccount({type:'apiKey'});
      expect(tab.document.querySelector('#settingsAutoReviewToggle').checked).toBe(false);
      expect(tab.document.querySelector('[data-permission-mode="guardian-approvals"]')).toBeNull();
      expect(tab.api.state.permissionMode).toBe('default');
      tab.api.setPermissionVisibility('autoReview',true);
      expect(tab.dom.window.localStorage.getItem(`${visibilityKey}:profile:relay-b`)).toBe('true');
      expect(tab.dom.window.localStorage.getItem(`${modeKey}:profile:relay-a`)).toBe('guardian-approvals');
    }finally{tab.dom.window.close()}
  },30000);

  test('disabling legacy auto-review deselects it and enabling it again does not select it',async()=>{
    const profile='relay',key=`${visibilityKey}:profile:${profile}`,selectedKey=`${modeKey}:profile:${profile}`;
    const tab=await createTab('sse','disable-review',undefined,{profile,storage:{[key]:'true',[selectedKey]:'guardian-approvals'},approvalModelRouting:false});
    try{
      tab.api.renderAccount({type:'apiKey'});expect(tab.api.state.permissionMode).toBe('guardian-approvals');
      tab.api.setPermissionVisibility('autoReview',false);
      expect(tab.api.state.permissionMode).toBe('default');
      expect(tab.document.querySelector('[data-permission-mode="guardian-approvals"]')).toBeNull();
      expect(tab.dom.window.localStorage.getItem(key)).toBe('false');
      expect(tab.dom.window.localStorage.getItem(selectedKey)).toBe('default');
      tab.api.setPermissionVisibility('autoReview',true);
      expect(tab.document.querySelector('[data-permission-mode="guardian-approvals"]')).not.toBeNull();
      expect(tab.api.state.permissionMode).toBe('default');
      expect(tab.api.permissionThreadPolicy()).toEqual({approvalModel:null,approvalPolicy:'on-request',approvalsReviewer:'user',sandbox:'workspace-write'});
    }finally{tab.dom.window.close()}
  },30000);

  test('subscription accounts retain the built-in option without provider opt-in',async()=>{
    const tab=await createTab('ws','subscription-review',undefined,{storage:{[visibilityKey]:'false'},approvalModelRouting:false});
    try{
      tab.api.renderAccount({type:'chatgpt'});
      expect(tab.document.querySelector('#settingsAutoReviewRow').hidden).toBe(true);
      expect(tab.document.querySelector('[data-permission-mode="guardian-approvals"]')).not.toBeNull();
      tab.api.setPermissionMode('guardian-approvals');
      expect(tab.api.permissionThreadPolicy().approvalsReviewer).toBe('auto_review');
    }finally{tab.dom.window.close()}
  },30000);
});

describe('approval model picker',()=>{
  const visibilityKey='codex-webui-permission-auto-review',modelKey='codex-webui-approval-model';
  for(const transport of ['ws','sse'])for(const identity of ['unknown','shared subscription','unavailable'])test(`${transport} keeps relay approval models visible with ${identity} account identity`,async()=>{
    const key=(name:string)=>`${name}:profile:bifrost`,route='relay-a/codex-auto-review';
    const accountResponse=()=>identity==='unavailable'?Response.json({error:'Localhost only'},{status:403}):Response.json({type:identity==='unknown'?'unknown':'chatgpt'});
    let releaseAccount!:(value:Response)=>void;
    const account=new Promise<Response>(resolve=>{releaseAccount=resolve});
    const tab=await createTab(transport,'relay-picker',undefined,{profile:'bifrost',storage:{[key(visibilityKey)]:'false',[key('codex-webui-permission-mode')]:'guardian-approvals'},account:()=>account});
    let storage:Record<string,string>;
    try{
      await tab.api.loadInitial();await flushUi();
      expect(tab.document.querySelector('#approvalModelPicker').hidden).toBe(false);
      expect(tab.api.permissionTurnPolicy('/tmp')).toMatchObject({approvalModel:null,approvalsReviewer:'user'});
      releaseAccount(accountResponse());await flushUi();
      expect(tab.document.querySelector('#approvalModelPicker').hidden).toBe(false);
      expect(tab.api.permissionTurnPolicy('/tmp')).toMatchObject({approvalModel:null,approvalsReviewer:'user'});
      const calls=tab.calls.length;
      tab.api.chooseApprovalModel(route);
      expect(tab.api.permissionThreadPolicy()).toMatchObject({approvalModel:route,approvalsReviewer:'auto_review'});
      expect(tab.api.permissionTurnPolicy('/tmp')).toMatchObject({approvalModel:route,approvalsReviewer:'auto_review'});
      expect(tab.calls).toHaveLength(calls);
      storage=Object.fromEntries(Object.entries(tab.dom.window.localStorage));
    }finally{releaseAccount(accountResponse());await flushUi();tab.dom.window.close()}
    const refreshed=await createTab(transport,'relay-picker',undefined,{profile:'bifrost',storage,account:async()=>accountResponse()});
    try{
      await refreshed.api.loadInitial();await flushUi();
      expect(refreshed.document.querySelector('#approvalModelPicker').hidden).toBe(false);
      expect(refreshed.document.querySelector('#approvalModelLabel').textContent).toBe(route);
      expect(refreshed.api.permissionTurnPolicy('/tmp')).toMatchObject({approvalModel:route,approvalsReviewer:'auto_review'});
    }finally{refreshed.dom.window.close()}
  },30000);

  test('shows beside the main model only for API auto-review and clears back to human review',async()=>{
    const tab=await createTab('ws','picker',undefined,{storage:{[visibilityKey]:'true'}});
    try{
      tab.api.renderAccount({type:'apiKey'});
      expect(tab.document.querySelector('#approvalModelPicker').hidden).toBe(true);
      tab.api.setPermissionMode('guardian-approvals');
      expect(tab.document.querySelector('#modelPicker').nextElementSibling.id).toBe('approvalModelPicker');
      expect(tab.document.querySelector('#approvalModelPicker').hidden).toBe(false);
      expect(tab.document.querySelector('#approvalModelLabel').textContent).toBe('None');
      expect(tab.api.permissionTurnPolicy('/tmp').approvalsReviewer).toBe('user');
      const previousModel=tab.api.state.selectedModel,calls=tab.calls.length;
      tab.document.querySelector('#approvalModelButton').click();
      const search=tab.document.querySelector('#approvalModelSearch');
      search.value='relay-a/codex-auto-review';search.dispatchEvent(new tab.dom.window.KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));
      expect(tab.api.permissionTurnPolicy('/tmp')).toMatchObject({approvalModel:'relay-a/codex-auto-review',approvalsReviewer:'auto_review'});
      expect(tab.api.state.selectedModel).toBe(previousModel);expect(tab.calls).toHaveLength(calls);
      tab.document.querySelector('#approvalModelButton').click();
      tab.document.querySelector('[data-approval-model=""]').click();
      expect(tab.api.permissionTurnPolicy('/tmp')).toMatchObject({approvalModel:null,approvalsReviewer:'user'});
      expect(tab.dom.window.localStorage.getItem(modelKey)).toBeNull();
      tab.api.setPermissionMode('full-access');expect(tab.document.querySelector('#approvalModelPicker').hidden).toBe(true);
    }finally{tab.dom.window.close()}
  },30000);

  test('subscription auto-review ignores saved API model choices and hides the picker',async()=>{
    const tab=await createTab('sse','subscription-picker',undefined,{storage:{[modelKey]:'relay-a/reviewer'},approvalModelRouting:false});
    try{
      tab.api.renderAccount({type:'chatgpt'});tab.api.setPermissionMode('guardian-approvals');
      expect(tab.document.querySelector('#approvalModelPicker').hidden).toBe(true);
      expect(tab.api.permissionTurnPolicy('/tmp').approvalsReviewer).toBe('auto_review');
      expect(tab.api.permissionTurnPolicy('/tmp')).not.toHaveProperty('approvalModel');
    }finally{tab.dom.window.close()}
  },30000);

  test('scopes remembered model routes to the profile and does not render route text as HTML',async()=>{
    const key=`${modelKey}:profile:relay-a`,route='<img src=x onerror=alert(1)>/review';
    const storage={[visibilityKey+':profile:relay-a']:'true',[key]:route,[modelKey]:'other/review'};
    const tab=await createTab('ws','profile-picker',undefined,{profile:'relay-a',storage});
    try{
      tab.api.renderAccount({type:'apiKey'});tab.api.setPermissionMode('guardian-approvals');
      expect(tab.document.querySelector('#approvalModelLabel').textContent).toBe(route);
      tab.document.querySelector('#approvalModelButton').click();
      expect(tab.document.querySelector('#approvalModelMenu img')).toBeNull();
      tab.api.chooseApprovalModel('new/review');expect(tab.dom.window.localStorage.getItem(key)).toBe('new/review');
      expect(tab.dom.window.localStorage.getItem(modelKey)).toBe('other/review');
      tab.api.state.config.approvalModelRouting=false;tab.api.renderAccount({type:'apiKey'});
      expect(tab.document.querySelector('#approvalModelButton').disabled).toBe(true);
      expect(tab.api.permissionTurnPolicy('/tmp').approvalsReviewer).toBe('user');
    }finally{tab.dom.window.close()}
  },30000);
});

describe('interrupted inputs missing from native history',()=>{
  for(const transport of ['ws','sse'])for(const includeTurn of [true,false])test(`${transport} preserves input when native history ${includeTurn?'includes':'omits'} the aborted turn and restores without sending or reverting`,async()=>{
    const threadId='interrupted-input',turnId='interrupted-turn',text='Keep this input when interrupted before native history saves it.';
    const nativeTurn={id:turnId,status:'interrupted',items:[]};
    const handleRpc=(payload:any)=>{
      if(payload.method==='thread/list')return rpcReply(payload,{data:[{id:threadId,cwd:'/tmp/shared-project',name:'Recovery fixture'}]});
      if(payload.method==='thread/turns/list')return rpcReply(payload,{data:includeTurn?[nativeTurn]:[],nextCursor:null});
      if(payload.method==='turn/start')return rpcReply(payload,{turn:{id:turnId,status:'inProgress',items:[]}});
      return historyRpcResult(payload);
    };
    const original=await createTab(transport,threadId,handleRpc,{profile:'bifrost'});
    let refreshed:any;
    const saved=(tab:any)=>Object.fromEntries(Array.from({length:tab.dom.window.localStorage.length},(_,index)=>{
      const key=tab.dom.window.localStorage.key(index);return [key,tab.dom.window.localStorage.getItem(key)];
    }));
    try{
      original.api.state.active.canAcceptDirectInput=true;
      original.document.querySelector('#prompt').value=text;
      original.document.querySelector('#composer').dispatchEvent(new original.dom.window.Event('submit',{bubbles:true,cancelable:true}));await flushUi();
      original.emit({type:'codex/notification',payload:{method:'turn/completed',params:{threadId,turn:nativeTurn}}});
      expect(original.document.querySelector('[aria-label="Restore to input"]').disabled).toBe(false);
      const storage=saved(original),keys=Object.keys(storage).filter(key=>key.startsWith('codex-webui-unconfirmed-input:'));
      expect(keys).toHaveLength(1);
      refreshed=await createTab(transport,threadId,handleRpc,{profile:'bifrost',thread:threadId,restoreThread:true,storage});
      await refreshed.api.loadInitial();await flushUi();
      const bubbles=refreshed.document.querySelectorAll('.user-message');
      expect(bubbles).toHaveLength(1);expect(bubbles[0].textContent).toBe(text);
      expect(refreshed.document.querySelector('.user-message-recovery').textContent).toBe('Unconfirmed local copy');
      if(includeTurn)expect(refreshed.document.querySelector('[data-worked-for-divider]').hidden).toBe(false);
      else expect(refreshed.document.querySelector('.native-turn-timeline')).toBeNull();
      const before=refreshed.calls.length;
      const prompt=refreshed.document.querySelector('#prompt'),restore=refreshed.document.querySelector('[aria-label="Restore to input"]');
      prompt.value='Existing draft';restore.click();expect(prompt.value).toBe('Existing draft');
      prompt.value='';restore.click();expect(prompt.value).toBe(text);expect(refreshed.calls).toHaveLength(before);
      expect(refreshed.dom.window.localStorage.getItem(keys[0])).not.toBeNull(); // Another refresh is still safe.
      refreshed.document.querySelector('[aria-label="Discard local copy"]').click();
      expect(refreshed.document.querySelectorAll('.user-message')).toHaveLength(0);
      expect(refreshed.dom.window.localStorage.getItem(keys[0])).toBeNull();expect(prompt.value).toBe(text);
      expect(refreshed.calls.some(call=>['turn/start','turn/steer','turn/interrupt','thread/revert','thread/queue/start'].includes(call.method))).toBe(false);
    }finally{original.dom.window.close();refreshed?.dom.window.close()}
  },30000);

  test('late native confirmation replaces recovery controls with the normal edit button and clears storage',async()=>{
    const tab=await createTab('ws','confirmed-input',payload=>payload.method==='turn/start'?rpcReply(payload,{turn:{id:'confirmed-turn',status:'inProgress',items:[]}}):historyRpcResult(payload),{profile:'bifrost'});
    try{
      tab.api.state.active.canAcceptDirectInput=true;
      tab.document.querySelector('#prompt').value='A delayed native input confirmation.';
      tab.document.querySelector('#composer').dispatchEvent(new tab.dom.window.Event('submit',{bubbles:true,cancelable:true}));await flushUi();
      const clientId=tab.calls.find(call=>call.method==='turn/start').params.clientUserMessageId;
      tab.api.syncTurnSnapshot({id:'confirmed-turn',status:'interrupted',items:[]});
      expect(tab.document.querySelector('[aria-label="Restore to input"]')).not.toBeNull();
      tab.api.syncTurnSnapshot({id:'confirmed-turn',status:'interrupted',items:[{id:'confirmed-user',clientId,type:'userMessage',content:[{type:'text',text:'A delayed native input confirmation.'}]}]});
      expect(tab.document.querySelectorAll('.user-message')).toHaveLength(1);
      expect(tab.document.querySelector('[aria-label="Restore to input"]')).toBeNull();expect(tab.document.querySelector('.user-message-recovery')).toBeNull();
      expect(tab.document.querySelector('.user-turn [aria-label="Edit"]').disabled).toBe(false);
      expect(Object.keys(tab.dom.window.localStorage).some(key=>key.startsWith('codex-webui-unconfirmed-input:'))).toBe(false);
    }finally{tab.dom.window.close()}
  },30000);
});

describe('project files panel',()=>{
  for(const transport of ['ws','sse'])test(`${transport} opens files from the active project and follows conversation switches without changing the project`,async()=>{
    const reads:URL[]=[];
    const tab=await createTab(transport,'files-thread',undefined,{files:url=>{reads.push(url);return Response.json({entries:[{name:'README.md',path:'README.md',kind:'file'}]})}});
    try{
      const id=tab.api.state.active.id,cwd=tab.api.state.active.cwd;
      tab.document.querySelector('[data-side-panel-action="files"]').click();await flushUi();
      expect(tab.document.querySelector('#filesPanel').hidden).toBe(false);expect(tab.document.querySelector('#utilityPanelContent').hidden).toBe(true);
      expect(tab.document.querySelector('#filesPanel').textContent).toContain('README.md');expect(reads[0].searchParams.get('cwd')).toBe(cwd);
      expect(tab.api.state.active.id).toBe(id);expect(tab.document.querySelector('#folderDialog').open).toBe(false);
      tab.api.state.active={id:'other-files-thread',cwd:'/tmp/other-project',turns:[]};tab.api.renderHeader();await flushUi();
      expect(reads.at(-1).searchParams.get('cwd')).toBe('/tmp/other-project');expect(tab.document.querySelector('.files-location').textContent).toContain('/tmp/other-project');
      const count=reads.length;tab.document.querySelector('#utilityTab').click();await flushUi();expect(reads).toHaveLength(count);
      expect(tab.calls.some(call=>['thread/start','thread/resume','turn/start','turn/interrupt'].includes(call.method))).toBe(false);
    }finally{tab.dom.window.close()}
  },30000);
});

describe('context usage observation',()=>{
  const usage=(totalTokens=32000)=>({last:{totalTokens,inputTokens:totalTokens-2000,cachedInputTokens:20000,outputTokens:2000,reasoningOutputTokens:800},total:{totalTokens:9000000},modelContextWindow:128000});
  for(const transport of ['ws','sse'])test(`${transport} exposes live context and marks pre-compaction statistics without using cumulative totals`,async()=>{
    const tab=await createTab(transport,'context-thread',undefined,{profile:'bifrost'});
    const notify=(method:string,params:any)=>tab.api.notify(method,{threadId:'context-thread',turnId:'context-turn',...params});
    try{
      const root=tab.document.querySelector('#contextUsage');expect(root.querySelector('button').textContent).toContain('— / —');
      notify('thread/tokenUsage/updated',{tokenUsage:usage()});
      expect(root.querySelector('button').textContent).toContain('32k / 128k · 25%');
      root.querySelector('button').click();expect(root.querySelector('[role="dialog"]').hidden).toBe(false);
      expect(root.querySelector('dl').textContent).toContain('32,000');expect(root.querySelector('dl').textContent).not.toContain('9,000,000');
      notify('item/completed',{item:{id:'compact',type:'contextCompaction'}});
      expect(root.querySelector('.context-usage-pending').hidden).toBe(false);
      expect(root.querySelector('[role="dialog"]>strong').textContent).toBe('Last report before compaction');
      notify('thread/tokenUsage/updated',{tokenUsage:usage(8000)});
      expect(root.querySelector('button').textContent).toContain('8k / 128k · 6%');expect(root.querySelector('.context-usage-pending').hidden).toBe(true);
      notify('thread/tokenUsage/updated',{threadId:'other-context',tokenUsage:usage(100000)});
      expect(root.querySelector('button').textContent).toContain('8k / 128k');expect(tab.calls).toHaveLength(0);
    }finally{tab.dom.window.close()}
  },30000);

  for(const transport of ['ws','sse'])test(`${transport} restores context on a fresh page through the existing history request`,async()=>{
    const tab=await createTab(transport,'restored-context',payload=>{
      if(payload.method==='thread/turns/list')return rpcReply(payload,{data:[{id:'context-turn',status:'completed',items:[]}],nextCursor:null,contextUsage:{tokenUsage:usage(),updatedAt:'2026-11-30T12:00:00Z',awaitingUsageAfterCompaction:false}});
      return historyRpcResult(payload);
    },{profile:'bifrost',thread:'restored-context',restoreThread:true});
    try{
      await tab.api.loadInitial();await flushUi();
      expect(tab.document.querySelector('#contextUsage button').textContent).toContain('32k / 128k · 25%');
      expect(tab.calls.filter(call=>call.method==='thread/turns/list')).toHaveLength(1);
      expect(tab.calls.some(call=>call.method==='host/thread/live')).toBe(false);
      expect(tab.calls.some(call=>['turn/start','thread/resume'].includes(call.method))).toBe(false);
    }finally{tab.dom.window.close()}
  },30000);

  test('a history response older than a live update cannot replace it, and context switches clear the display',async()=>{
    let release:any;
    const gate=new Promise(resolve=>release=resolve);
    const tab=await createTab('ws','context-race',async payload=>payload.method==='thread/turns/list'?(await gate,rpcReply(payload,{data:[{id:'context-turn',status:'completed',items:[]}],nextCursor:null,contextUsage:{tokenUsage:usage(),updatedAt:'2099-01-01T00:00:00Z'}})):historyRpcResult(payload));
    try{
      const loading=tab.api.openThread('context-race');await flushUi();
      tab.api.notify('thread/tokenUsage/updated',{threadId:'context-race',turnId:'context-turn',tokenUsage:usage(64000)});
      release();await loading;await flushUi();
      expect(tab.document.querySelector('#contextUsage button').textContent).toContain('64k / 128k · 50%');
      tab.api.startNewTask();expect(tab.document.querySelector('#contextUsage button').textContent).toContain('— / —');
    }finally{release();tab.dom.window.close()}
  },30000);

  test('reopening a conversation can refresh a cached report across store generations',async()=>{
    const tab=await createTab('ws','cached-context',payload=>payload.method==='thread/turns/list'?rpcReply(payload,{data:[{id:'loaded-turn',status:'completed',items:[]}],contextUsage:{tokenUsage:usage(64000),updatedAt:'2099-01-01T00:00:00Z'}}):historyRpcResult(payload));
    try{
      tab.api.notify('thread/tokenUsage/updated',{threadId:'cached-context',turnId:'loaded-turn',tokenUsage:usage()});
      expect(tab.document.querySelector('#contextUsage button').textContent).toContain('32k / 128k');
      await tab.api.openThread('cached-context');await flushUi();
      expect(tab.document.querySelector('#contextUsage button').textContent).toContain('64k / 128k');
    }finally{tab.dom.window.close()}
  },30000);

  test('editing invalidates old branch statistics until a fresh model report arrives',async()=>{
    const threadId='edited-context',tab=await createTab('ws',threadId,payload=>{
      if(payload.method==='thread/revert')return rpcReply(payload,{thread:{id:threadId,cwd:'/tmp/shared-project',canAcceptDirectInput:true},turnsBackwardsCursor:null});
      if(payload.method==='turn/start')return rpcReply(payload,{turn:{id:'replacement-turn',status:'inProgress',items:[]}});
      if(payload.method==='thread/turns/list')return rpcReply(payload,{data:[],contextUsage:{tokenUsage:usage(),updatedAt:'2000-01-01T00:00:00Z'}});
      return historyRpcResult(payload);
    });
    try{
      tab.api.state.active.canAcceptDirectInput=true;
      tab.api.syncTurnSnapshot({id:'edited-turn',status:'completed',items:[{id:'edited-user',type:'userMessage',content:[{type:'text',text:'Original input'}]}]});
      tab.api.notify('thread/tokenUsage/updated',{threadId,turnId:'edited-turn',tokenUsage:usage()});
      tab.document.querySelector('.user-turn [aria-label="Edit"]').click();
      tab.document.querySelector('.user-message-editor textarea').value='Replacement input';
      tab.document.querySelector('.user-message-editor').dispatchEvent(new tab.dom.window.Event('submit',{bubbles:true,cancelable:true}));await flushUi();
      expect(tab.document.querySelector('#contextUsage button').textContent).toContain('— / —');
      tab.api.notify('thread/tokenUsage/updated',{threadId,turnId:'replacement-turn',tokenUsage:usage(16000)});
      expect(tab.document.querySelector('#contextUsage button').textContent).toContain('16k / 128k');
    }finally{tab.dom.window.close()}
  },30000);
});

describe('assistant completion controls',()=>{
  for(const transport of ['ws','sse'])test(`${transport} always shows elapsed time and keeps each turn's completion time and model`,async()=>{
    const tab=await createTab(transport,'turn-metadata');
    try{
      tab.api.state.active.model='model-one';
      tab.api.notify('turn/started',{threadId:'turn-metadata',turn:{id:'one',status:'inProgress',items:[]}});
      tab.api.notify('turn/completed',{threadId:'turn-metadata',turn:{id:'one',status:'completed',durationMs:4000,completedAt:new Date(2025,0,2,3,4).getTime()/1000,items:[]}});
      const summary=tab.document.querySelector('[data-turn-id="one"] [data-worked-for-divider]');
      expect(summary.hidden).toBe(false);expect(summary.textContent).toContain('Worked for 4s');
      expect(summary.querySelector('time').textContent).toBe('2025/1/2 03:04');
      expect(summary.querySelector('[data-turn-model]').textContent).toBe('model-one');
      tab.api.state.active.model='model-two';
      tab.api.syncTurnSnapshot({id:'two',status:'completed',durationMs:0,model:'model-two',items:[]});
      expect(summary.querySelector('[data-turn-model]').textContent).toBe('model-one');
      expect(tab.document.querySelector('[data-turn-id="two"] [data-worked-for-divider]').textContent).toContain('Worked for 0s');
      tab.api.syncTurnSnapshot({id:'unknown',status:'interrupted',items:[]});
      expect(tab.document.querySelector('[data-turn-id="unknown"] [data-worked-for-divider]').textContent).toContain('Worked for unknown duration');
      tab.dom.window.__codexWebuiI18n.setPreference('zh-CN');await flushUi();
      expect(summary.textContent).toContain('处理耗时 4s');
      expect(summary.querySelector('time').textContent).toBe('2025年1月2日 03:04');
      expect(summary.querySelector('[data-turn-model]').textContent).toBe('model-one');
    }finally{tab.dom.window.close()}
  },30000);
  for(const transport of ['ws','sse'])for(const phase of [undefined,'final_answer'])test(`${transport} keeps a completed ${phase||'phase-less'} message provisional until the turn completes`,async()=>{
    const threadId='provisional-thread',turnId='provisional-turn',tab=await createTab(transport,threadId,undefined,{profile:'bifrost'});
    const notify=(method:string,params:any)=>tab.api.notify(method,{threadId,...params});
    try{
      notify('turn/started',{turn:{id:turnId,status:'inProgress',items:[]}});
      const message={id:'before-tools',type:'agentMessage',text:'The command is still running.',...(phase?{phase}:{})};
      notify('item/completed',{turnId,item:message});
      const before=tab.document.querySelector('[data-item-id="before-tools"]')||tab.api.state.items.get('before-tools');
      expect(tab.document.querySelector('.assistant-message-actions')).toBeNull();
      expect(tab.document.querySelector('[data-local-conversation-final-assistant]')).toBeNull();
      expect(tab.document.querySelector('[data-worked-for-divider]').hidden).toBe(true);
      expect(tab.document.querySelector('#sendButton').dataset.submitMode).toBe('stop');
      // A partial poll temporarily ends at the assistant text; it is still an
      // active turn, including while a later tool event has not arrived yet.
      tab.api.syncTurnSnapshot({id:turnId,status:'inProgress',items:[message]});
      expect(tab.document.querySelector('.assistant-message-actions')).toBeNull();
      notify('item/started',{turnId,item:{id:'command',type:'commandExecution',command:'offline fixture'}});
      expect(tab.document.querySelector('.command-activity.active')).not.toBeNull();
      notify('item/completed',{turnId,item:{id:'command',type:'commandExecution',command:'offline fixture',exitCode:0}});
      notify('item/completed',{turnId,item:{id:'last-response',type:'agentMessage',text:'The actual final answer.'}});
      expect(tab.document.querySelector('.assistant-message-actions')).toBeNull();
      notify('turn/completed',{turn:{id:turnId,status:'completed',items:[]}});
      expect(tab.document.querySelectorAll('.assistant-message-actions')).toHaveLength(1);
      expect(tab.document.querySelector('[data-local-conversation-final-assistant] .message-text').textContent.trim()).toBe('The actual final answer.');
      expect(tab.document.querySelector('[data-worked-for-divider]').hidden).toBe(false);
      expect(tab.api.state.items.get('before-tools')).toBe(before);expect(tab.calls).toHaveLength(0);
    }finally{tab.dom.window.close()}
  },30000);

  for(const status of ['interrupted','failed'])test(`${status} partial output gets completion controls only after its terminal event`,async()=>{
    const tab=await createTab('ws','terminal-controls');
    try{
      const items=[{id:'partial-answer',type:'agentMessage',text:'A partial answer before interruption.'}];
      tab.api.syncTurnSnapshot({id:'partial-turn',status:'inProgress',items});
      expect(tab.document.querySelector('.assistant-message-actions')).toBeNull();
      tab.api.syncTurnSnapshot({id:'partial-turn',status,items:[]});
      expect(tab.document.querySelectorAll('.assistant-message-actions')).toHaveLength(1);
      expect(tab.document.querySelector('[aria-label="Copy"]')).not.toBeNull();
    }finally{tab.dom.window.close()}
  },30000);
});

describe('copy assistant responses',()=>{
  test('copies the selected response Markdown beside Fork while another turn is running',async()=>{
    const tab=await createTab('ws','copy-thread'),copied:string[]=[];
    Object.defineProperty(tab.dom.window.navigator,'clipboard',{value:{writeText:async(text:string)=>{copied.push(text)}}});
    try{
      const markdown='# Result\n\nUse **Markdown** and `code`.\n\n```js\nconst value = 42;\n```';
      const turn={id:'copy-turn',status:'completed',items:[
        {id:'copy-user',type:'userMessage',content:[{type:'text',text:'Private user question.'}]},
        {id:'copy-commentary',type:'agentMessage',phase:'commentary',text:'Intermediate commentary.'},
        {id:'copy-reasoning',type:'reasoning',summary:['Internal reasoning.'],status:'completed'},
        {id:'copy-tool',type:'commandExecution',command:'pwd',aggregatedOutput:'Tool output.',status:'completed'},
        {id:'copy-answer',type:'agentMessage',phase:'final_answer',text:markdown+'\n\n<oai-mem-citation>Internal citation.</oai-mem-citation>'},
      ]};
      tab.api.syncTurnSnapshot(turn);tab.api.syncTurnSnapshot(turn);
      const response=tab.document.querySelector('[data-local-conversation-final-assistant]'),copy=response.querySelector('[aria-label="Copy"]');
      expect([...response.querySelectorAll('.message-action-button')].map((button:any)=>button.title)).toEqual(['Fork','Copy']);
      expect(copy.querySelector('svg')).not.toBeNull();
      expect(tab.document.querySelector('.assistant-commentary .message-actions')).toBeNull();
      tab.api.syncTurnSnapshot({id:'another-turn',status:'inProgress',items:[]});
      expect(response.querySelector('[aria-label="Fork"]').disabled).toBe(true);expect(copy.disabled).toBe(false);
      copy.click();copy.click();tab.api.syncTurnSnapshot({id:'another-turn',status:'inProgress',items:[]});
      expect(copy.getAttribute('aria-busy')).toBe('true');await flushUi();
      expect(copied).toEqual([markdown]);expect(copy.getAttribute('aria-busy')).toBeNull();expect(copy.disabled).toBe(false);
      expect(tab.document.querySelector('#toast').textContent).toBe('Response copied');
      tab.api.notify('item/completed',{threadId:'copy-thread',turnId:'copy-turn',item:{id:'copy-answer',type:'agentMessage',phase:'final_answer',text:'Updated **response**.'}});
      copy.click();await flushUi();expect(copied).toEqual([markdown,'Updated **response**.']);
      expect(response.querySelectorAll('.message-action-button')).toHaveLength(2);expect(tab.calls).toHaveLength(0);
    }finally{tab.dom.window.close()}
  },30000);

  test('copies without the Clipboard API and restores focus and the reader selection',async()=>{
    const tab=await createTab('ws','fallback-copy-thread'),copied:string[]=[];
    try{
      const markdown='Keep **this selection** and the original Markdown.';
      tab.api.syncTurnSnapshot({id:'fallback-copy-turn',status:'completed',items:[{id:'fallback-answer',type:'agentMessage',text:markdown}]});
      const copy=tab.document.querySelector('[aria-label="Copy"]');copy.focus();
      const range=tab.document.createRange();range.selectNodeContents(tab.document.querySelector('.message-text strong'));
      const selection=tab.dom.window.getSelection();selection.removeAllRanges();selection.addRange(range);expect(selection.toString()).toBe('this selection');
      let buffer:any;
      tab.document.execCommand=(command:string)=>{expect(command).toBe('copy');buffer=tab.document.activeElement;copied.push(buffer.value);return true};
      copy.click();await flushUi();
      expect(copied).toEqual([markdown]);expect(buffer.isConnected).toBe(false);expect(tab.document.activeElement).toBe(copy);
      expect(selection.toString()).toBe('this selection');expect(tab.document.querySelector('textarea[aria-hidden="true"]')).toBeNull();
      expect(tab.document.querySelector('#toast').textContent).toBe('Response copied');
    }finally{tab.dom.window.close()}
  },30000);

  test('reports clipboard failures and allows retry without changing the response or composer',async()=>{
    const tab=await createTab('ws','failed-copy-thread');let attempts=0,allowCopy=false;
    Object.defineProperty(tab.dom.window.navigator,'clipboard',{value:{writeText:async()=>{attempts++;throw new Error('Clipboard denied')}}});
    try{
      tab.api.syncTurnSnapshot({id:'failed-copy-turn',status:'completed',items:[{id:'failed-copy-answer',type:'agentMessage',text:'Keep this **response**.'}]});
      const copy=tab.document.querySelector('[aria-label="Copy"]'),prompt=tab.document.querySelector('#prompt');prompt.value='Unsent draft.';
      tab.document.execCommand=()=>allowCopy;
      copy.click();await flushUi();
      expect(tab.document.querySelector('#toast').textContent).toBe('Could not copy this response');expect(copy.disabled).toBe(false);
      expect(prompt.value).toBe('Unsent draft.');expect(tab.document.querySelector('.message-text').textContent).toContain('Keep this response.');
      expect(tab.document.querySelector('textarea[aria-hidden="true"]')).toBeNull();
      allowCopy=true;copy.click();await flushUi();
      expect(attempts).toBe(2);expect(tab.document.querySelector('#toast').textContent).toBe('Response copied');expect(copy.disabled).toBe(false);
      expect(tab.document.querySelector('textarea[aria-hidden="true"]')).toBeNull();
    }finally{tab.dom.window.close()}
  },30000);
});

describe('lightweight resume before sending',()=>{
  for(const transport of ['ws','sse']){
    test(`${transport} resumes without history and preserves loaded turns before starting input`,async()=>{
      let releaseResume!:()=>void;
      const resumeGate=new Promise<void>(resolve=>{releaseResume=resolve});
      const tab=await createTab(transport,'resume-thread',async payload=>{
        if(payload.method==='thread/resume'){
          await resumeGate;
          return {type:'rpc/result',id:payload.id,result:{thread:{id:'resume-thread',name:'Resumed title',cwd:'/tmp/shared-project',canAcceptDirectInput:true,turns:[]}}};
        }
        expect(payload.method).toBe('turn/start');
        return {type:'rpc/result',id:payload.id,result:{turn:{id:'new-turn',status:'inProgress',items:[]}}};
      });
      try{
        const {api,document}=tab;
        api.syncTurnSnapshot({id:'history-turn',status:'completed',items:[{id:'history-message',type:'agentMessage',phase:'final_answer',text:'Previously loaded history.'}]});
        const history=api.state.active.turns,originalMessage=document.querySelector('.message-text');
        api.state.active.canAcceptDirectInput=null;
        document.querySelector('#prompt').value='Continue this conversation.';
        document.querySelector('#composer').dispatchEvent(new tab.dom.window.Event('submit',{bubbles:true,cancelable:true}));
        await flushUi();
        expect(tab.calls.map(call=>call.method)).toEqual(['thread/resume']);
        expect(tab.calls[0].params).toEqual({threadId:'resume-thread',excludeTurns:true});
        // A snapshot arriving while resume is pending must also survive the response.
        api.syncTurnSnapshot({id:'late-history-turn',status:'completed',items:[{id:'late-history-message',type:'agentMessage',phase:'final_answer',text:'History updated during resume.'}]});
        releaseResume();await flushUi();
        expect(tab.calls.map(call=>call.method)).toEqual(['thread/resume','turn/start']);
        expect(tab.calls[1].params.threadId).toBe('resume-thread');
        expect(tab.calls[1].params.input).toEqual([{type:'text',text:'Continue this conversation.'}]);
        expect(api.state.active.turns).toBe(history);
        expect(api.state.active.turns.map((turn:any)=>turn.id)).toEqual(['history-turn','late-history-turn','new-turn']);
        expect(api.state.active.name).toBe('Resumed title');expect(api.state.active.canAcceptDirectInput).toBe(true);
        expect(originalMessage.isConnected).toBe(true);
        expect(document.querySelector('#conversation').textContent).toContain('History updated during resume.');
        expect(document.querySelector('#conversation').textContent).toContain('Continue this conversation.');
      }finally{releaseResume();tab.dom.window.close()}
    },30000);

    test(`${transport} preserves history and input after resume times out without starting a turn`,async()=>{
      const tab=await createTab(transport,'resume-timeout-thread',payload=>({type:'rpc/error',id:payload.id,error:'Codex request timed out: thread/resume',code:'codex_error'}));
      try{
        const {api,document}=tab;
        api.syncTurnSnapshot({id:'history-turn',status:'completed',items:[{id:'history-message',type:'agentMessage',phase:'final_answer',text:'Previously loaded history.'}]});
        const history=api.state.active.turns;
        document.querySelector('#prompt').value='Keep my unsent message.';
        document.querySelector('#composer').dispatchEvent(new tab.dom.window.Event('submit',{bubbles:true,cancelable:true}));
        await flushUi();
        expect(tab.calls.map(call=>call.method)).toEqual(['thread/resume']);
        expect(tab.calls[0].params.excludeTurns).toBe(true);
        expect(api.state.active.turns).toBe(history);
        expect(document.querySelector('#conversation').textContent).toContain('Previously loaded history.');
        expect(document.querySelector('#prompt').value).toBe('Keep my unsent message.');
        expect(document.querySelector('#toast').textContent).toContain('Codex request timed out: thread/resume');
      }finally{tab.dom.window.close()}
    },30000);

    for(const mode of ['queue','steer'])test(`${transport} uses lightweight resume for ${mode} recovery`,async()=>{
      let attempts=0,submission:any;
      const method=mode==='queue'?'thread/queue/start':'turn/steer';
      const tab=await createTab(transport,'recovery-thread',payload=>{
        let result:any={};
        if(payload.method==='thread/resume')result={thread:{id:'recovery-thread',cwd:'/tmp/shared-project',turns:[],canAcceptDirectInput:true}};
        else if(payload.method==='thread/queue/add'){
          submission={id:'submission-1',...payload.params};result={queuedSubmission:submission};
        }else if(payload.method===method){
          if(attempts++===0)return {type:'rpc/error',id:payload.id,error:mode==='queue'?'resume the thread before starting a queued message':'thread recovery-thread not found',code:mode==='queue'?'codex_error':'thread_not_found'};
          result=mode==='queue'?{turn:{id:'next-turn',status:'inProgress',items:[{id:'accepted-user',type:'userMessage',clientId:submission.clientUserMessageId,content:submission.input}]}}:{turnId:'running-turn'};
        }else if(payload.method==='thread/queue/list')result={data:[],nextCursor:null};
        else throw new Error(`Unexpected RPC ${payload.method}`);
        return {type:'rpc/result',id:payload.id,result};
      },{storage:{'codex-webui-speed':'fast'}});
      try{
        const {api,document}=tab;
        api.state.models=[{model:'gpt-6.1-sol',serviceTiers:[{id:'priority',name:'Fast'}]}];api.renderModels();
        api.syncTurnSnapshot({id:'history-turn',status:'completed',items:[{id:'history-message',type:'agentMessage',phase:'final_answer',text:'Previously loaded history.'}]});
        api.syncTurnSnapshot({id:'running-turn',status:'inProgress',items:[]});
        document.querySelector('#prompt').value='Continue through recovery.';
        if(mode==='queue')document.querySelector('#composer').dispatchEvent(new tab.dom.window.Event('submit',{bubbles:true,cancelable:true}));
        else document.querySelector('#prompt').dispatchEvent(new tab.dom.window.KeyboardEvent('keydown',{key:'Enter',ctrlKey:true,bubbles:true,cancelable:true}));
        await flushUi();
        if(mode==='queue'){
          expect(tab.calls.map(call=>call.method)).toEqual(['thread/queue/add']);
          api.notify('turn/completed',{threadId:'recovery-thread',turn:{id:'running-turn',status:'completed',items:[]}});
          await flushUi();
        }
        expect(tab.calls.filter(call=>call.method===method||call.method==='thread/resume').map(call=>call.method)).toEqual([method,'thread/resume',method]);
        expect(tab.calls.find(call=>call.method==='thread/resume').params).toEqual({threadId:'recovery-thread',excludeTurns:true});
        expect(attempts).toBe(2);
        for(const call of tab.calls.filter(call=>call.method===method))expect(call.params.serviceTier).toBe(mode==='queue'?'fast':undefined);
        expect(api.state.active.turns.some((turn:any)=>turn.id==='history-turn')).toBe(true);
        expect(document.querySelector('#conversation').textContent).toContain('Previously loaded history.');
        expect(document.querySelector('#conversation').textContent).toContain('Continue through recovery.');
      }finally{tab.dom.window.close()}
    },30000);
  }
});

function historyTurn(index:number){
  return {id:`history-${index}`,status:'completed',items:[
    {id:`user-${index}`,type:'userMessage',content:[{type:'text',text:`Question ${index}`}]},
    {id:`answer-${index}`,type:'agentMessage',phase:'final_answer',text:`Answer ${index}`},
  ]};
}
function historyPage(start:number,end:number){return Array.from({length:end-start},(_,i)=>historyTurn(start+i)).reverse()}
function rpcReply(payload:any,result:any={}){return {type:'rpc/result',id:payload.id,result}}
function historyRpcResult(payload:any){
  if(payload.method==='thread/read')return rpcReply(payload,{thread:{id:payload.params.threadId,name:'Paged chat',cwd:'/tmp/shared-project',turns:[],canAcceptDirectInput:true}});
  return rpcReply(payload,{data:[],nextCursor:null,active:false});
}
function sendEditedMessage(tab:any,turnId:string,text:string){
  // Seeded conversations represent a loaded runtime unless a test explicitly
  // supplies the unloaded/unknown capability returned after a service restart.
  if(!Object.hasOwn(tab.api.state.active,'canAcceptDirectInput'))tab.api.state.active.canAcceptDirectInput=true;
  const turn=tab.document.querySelector(`.user-turn[data-turn-id="${turnId}"]`);
  turn.querySelector('[aria-label="Edit"]').click();
  const form=turn.querySelector('form');form.querySelector('textarea').value=text;
  form.querySelector('.user-message-edit-submit').click();
  return {turn,form};
}

describe('safe user message editing',()=>{
  for(const transport of ['ws','sse']){
    test(`${transport} keeps a failed edit's exact error beside the draft across background reads`,async()=>{
      let release!:(value:any)=>void;
      const tab=await createTab(transport,'editor-error',payload=>payload.method==='thread/resume'?new Promise(resolve=>{release=result=>resolve({...result,id:payload.id})}):historyRpcResult(payload));
      try{
        tab.api.syncTurnSnapshot(historyTurn(0));tab.api.state.active.canAcceptDirectInput=false;
        const {form}=sendEditedMessage(tab,'history-0','Keep this correction.');await flushUi();
        const status=form.querySelector('[data-edit-status]'),send=form.querySelector('[type="submit"]');
        expect(status.hidden).toBe(false);expect(status.textContent).toBe('Sending edited message…');
        expect(form.getAttribute('aria-busy')).toBe('true');expect(send.disabled).toBe(true);
        release({type:'rpc/error',error:'Synthetic resume failure: recorder unavailable'});await flushUi();
        expect(status.hidden).toBe(false);expect(status.textContent).toBe('Synthetic resume failure: recorder unavailable');
        expect(form.getAttribute('aria-busy')).toBeNull();expect(send.disabled).toBe(false);
        expect(form.querySelector('textarea').value).toBe('Keep this correction.');
        expect(tab.document.querySelector('#conversation').textContent).toContain('Answer 0');
        tab.api.syncTurnSnapshot(historyTurn(0));await flushUi();
        expect(status.hidden).toBe(false);expect(status.textContent).toContain('recorder unavailable');
        tab.dom.window.__codexWebuiI18n.setPreference('zh-CN');
        expect(status.textContent).toContain('recorder unavailable');
        expect(tab.calls.some(call=>['thread/revert','turn/start'].includes(call.method))).toBe(false);
        form.querySelector('textarea').dispatchEvent(new tab.dom.window.Event('input',{bubbles:true}));
        expect(status.hidden).toBe(true);
      }finally{release?.({type:'rpc/error',error:'Test cleanup'});tab.dom.window.close()}
    },30000);

    test(`${transport} explains an ownership change in an open editor and sends after it unlocks`,async()=>{
      let locked=false;
      const tab=await createTab(transport,'editor-owner',payload=>{
        if(payload.method==='thread/turns/list')return rpcReply(payload,{data:[historyTurn(0)],nextCursor:null,inputStatus:{threadId:'editor-owner',locked}});
        if(payload.method==='thread/revert')return rpcReply(payload,{thread:{id:'editor-owner',canAcceptDirectInput:true,turns:[]},inputStatus:{threadId:'editor-owner',locked:false}});
        return historyRpcResult(payload);
      });
      try{
        tab.api.syncTurnSnapshot(historyTurn(0));tab.api.state.active.canAcceptDirectInput=true;
        const bubble=tab.document.querySelector('[data-item-id="user-0"]');bubble.querySelector('[data-edit-message]').click();
        const form=bubble.querySelector('form'),textarea=form.querySelector('textarea'),send=form.querySelector('[type="submit"]');
        textarea.value='Preserve this edited draft.';
        locked=true;await tab.api.conversationController.request('thread/turns/list',{threadId:'editor-owner'});await flushUi();
        expect(send.disabled).toBe(true);
        expect(form.querySelector('[data-edit-status]').textContent).toContain('another Codex app or CLI');
        form.dispatchEvent(new tab.dom.window.Event('submit',{bubbles:true,cancelable:true}));await flushUi();
        expect(textarea.value).toBe('Preserve this edited draft.');expect(textarea.disabled).toBe(false);
        expect(tab.calls.some(call=>['thread/revert','thread/resume','turn/start'].includes(call.method))).toBe(false);
        expect(tab.document.querySelector('#conversation').textContent).toContain('Answer 0');
        locked=false;await tab.api.conversationController.request('thread/turns/list',{threadId:'editor-owner'});await flushUi();
        expect(send.disabled).toBe(false);expect(form.querySelector('[data-edit-status]').hidden).toBe(true);
        send.click();await flushUi();
        expect(tab.calls.filter(call=>call.method==='thread/revert')).toHaveLength(1);
        expect(tab.calls.find(call=>call.method==='turn/start').params.input).toEqual([{type:'text',text:'Preserve this edited draft.'}]);
      }finally{tab.dom.window.close()}
    },30000);

    test(`${transport} explains a newly running turn in an open editor without reverting history`,async()=>{
      const tab=await createTab(transport,'editor-running',historyRpcResult);
      try{
        tab.api.syncTurnSnapshot(historyTurn(0));
        const bubble=tab.document.querySelector('[data-item-id="user-0"]');bubble.querySelector('[data-edit-message]').click();
        const form=bubble.querySelector('form'),textarea=form.querySelector('textarea'),send=form.querySelector('[type="submit"]');
        textarea.value='Keep this draft while the turn runs.';
        tab.api.notify('turn/started',{threadId:'editor-running',turn:{id:'new-running-turn',status:'inProgress',items:[]}});
        expect(send.disabled).toBe(true);
        expect(form.querySelector('[data-edit-status]').textContent).toContain('Cannot edit messages while this conversation is running.');
        form.dispatchEvent(new tab.dom.window.Event('submit',{bubbles:true,cancelable:true}));await flushUi();
        expect(textarea.value).toBe('Keep this draft while the turn runs.');
        expect(tab.calls.some(call=>['thread/revert','thread/resume','turn/start'].includes(call.method))).toBe(false);
        tab.api.notify('turn/completed',{threadId:'editor-running',turn:{id:'new-running-turn',status:'completed',items:[]}});
        expect(send.disabled).toBe(false);expect(form.querySelector('[data-edit-status]').hidden).toBe(true);
      }finally{tab.dom.window.close()}
    },30000);

    test(`${transport} disables editing interjections after completion, failure, interruption and refresh`,async()=>{
      const turn={...historyTurn(0),items:[
        ...historyTurn(0).items,
        {id:'steered-input',type:'userMessage',content:[{type:'text',text:'Correct this interjection'}]},
        {id:'after-steer',type:'agentMessage',text:'Output after steering'},
      ]};
      const tab=await createTab(transport,'safe-edit',payload=>payload.method==='thread/turns/list'?rpcReply(payload,{data:[turn],nextCursor:null}):historyRpcResult(payload));
      try{
        for(const adjacentInputs of [true,false])for(const status of ['interrupted','completed','failed']){
          tab.api.startNewTask();tab.api.state.active={id:'safe-edit',cwd:'/tmp/shared-project',turns:[],canAcceptDirectInput:true};
          const items=adjacentInputs?[turn.items[0],turn.items[2],turn.items[1],turn.items[3]]:turn.items;
          tab.api.syncTurnSnapshot({...turn,status,items});
          const original=tab.document.querySelector('[data-item-id="user-0"] [data-edit-message]');
          const blocked=tab.document.querySelector('[data-item-id="steered-input"] [data-edit-message]');
          expect(original.disabled).toBe(false);expect(blocked.disabled).toBe(true);expect(blocked.title).toContain('opening message');
          // Even a direct invocation of a stale handler must not open an editor.
          blocked.onclick();expect(tab.document.querySelector('.user-message-editor')).toBeNull();
          tab.api.syncTurnSnapshot({...turn,status,items:[]});expect(blocked.disabled).toBe(true);
        }
        await tab.api.openThread('safe-edit');
        expect(tab.document.querySelector('[data-item-id="steered-input"] [data-edit-message]').disabled).toBe(true);
        expect(tab.document.querySelector('#conversation').textContent).toContain('Answer 0');
        expect(tab.calls.some(call=>['thread/revert','thread/resume','turn/start','turn/interrupt'].includes(call.method))).toBe(false);
      }finally{tab.dom.window.close()}
    },30000);

    test(`${transport} rechecks an open editor when older history reveals that its message was an interjection`,async()=>{
      const interjection={id:'steer',type:'userMessage',content:[{type:'text',text:'Initially only this partial input is known'}]};
      const tab=await createTab(transport,'partial-edit',historyRpcResult);
      try{
        tab.api.syncTurnSnapshot({id:'history-0',status:'interrupted',items:[interjection]});
        const bubble=tab.document.querySelector('[data-item-id="steer"]');bubble.querySelector('[data-edit-message]').click();
        const form=bubble.querySelector('form');expect(form).not.toBeNull();form.querySelector('textarea').value='Keep this correction';
        tab.api.conversationStore.dispatch({type:'history',source:'history',coverage:'full',turns:[{...historyTurn(0),status:'interrupted',items:[...historyTurn(0).items,interjection]}]});
        expect(bubble.querySelector('[data-edit-message]').disabled).toBe(true);
        form.dispatchEvent(new tab.dom.window.Event('submit',{bubbles:true,cancelable:true}));await flushUi();
        expect(form.querySelector('textarea').value).toBe('Keep this correction');
        expect(tab.document.querySelector('#toast').textContent).toContain('opening message');
        expect(tab.document.querySelector('#conversation').textContent).toContain('Answer 0');
        expect(tab.calls.some(call=>['thread/revert','thread/resume','turn/start'].includes(call.method))).toBe(false);
      }finally{tab.dom.window.close()}
    },30000);

    test(`${transport} rechecks edit safety after an asynchronous resume before sending any revert`,async()=>{
      let releaseResume!:(value:any)=>void;
      const gate=new Promise<any>(resolve=>{releaseResume=resolve});
      const tab=await createTab(transport,'resuming-edit',payload=>payload.method==='thread/resume'?gate.then(result=>rpcReply(payload,result)):historyRpcResult(payload));
      try{
        const interjection={id:'user-0',type:'userMessage',content:[{type:'text',text:'Partial input'}]};
        tab.api.syncTurnSnapshot({id:'history-0',status:'interrupted',items:[interjection]});tab.api.state.active.canAcceptDirectInput=false;
        const {form}=sendEditedMessage(tab,'history-0','Do not delete earlier work');await flushUi();
        expect(tab.calls.map(call=>call.method)).toEqual(['thread/resume']);
        tab.api.conversationStore.dispatch({type:'history',source:'history',coverage:'full',turns:[{id:'history-0',status:'interrupted',items:[{id:'actual-opening',type:'userMessage',content:[{type:'text',text:'Real opening'}]},{id:'earlier-output',type:'agentMessage',text:'Important previous work'},interjection]}]});
        releaseResume({thread:{id:'resuming-edit',cwd:'/tmp/shared-project',canAcceptDirectInput:true,turns:[]}});await flushUi();
        expect(tab.calls.some(call=>['thread/revert','turn/start'].includes(call.method))).toBe(false);
        expect(form.querySelector('textarea').disabled).toBe(false);expect(form.querySelector('textarea').value).toBe('Do not delete earlier work');
        expect(tab.document.querySelector('#conversation').textContent).toContain('Important previous work');
      }finally{releaseResume?.({thread:{id:'resuming-edit'}});tab.dom.window.close()}
    },30000);
  }
});

describe('sidebar rename editing',()=>{
  function beginRename(tab:any){
    const frames:Array<()=>void>=[];
    tab.dom.window.requestAnimationFrame=(callback:()=>void)=>{frames.push(callback);return frames.length};
    const flushFrames=()=>{for(const frame of frames.splice(0))frame()};
    tab.document.querySelector('.thread-item[data-id="editing"] .thread-more').click();
    tab.document.querySelector('#renameThreadAction').click();flushFrames();
    const input=tab.document.querySelector('.thread-rename-input'),form=input.closest('form');
    return{input,form,flushFrames};
  }
  function typeName(tab:any,input:any,text:string){input.value=text;input.dispatchEvent(new tab.dom.window.InputEvent('input',{bubbles:true,inputType:'insertCompositionText',data:text,isComposing:true}))}

  for(const transport of ['ws','sse'])test(`${transport} list polling preserves the rename input, composition, focus and selection`,async()=>{
    let version=0;
    const tab=await createTab(transport,'editing',payload=>{
      if(payload.method==='thread/list')return rpcReply(payload,{data:[{id:'editing',name:'Original name',cwd:'/tmp/shared-project'},{id:'background',name:`Background ${++version}`,cwd:'/tmp/shared-project',updatedAt:version}]});
      return historyRpcResult(payload);
    });
    try{
      tab.api.state.connected=true;await tab.api.loadInitial();
      const{input,flushFrames}=beginRename(tab);
      expect(tab.document.activeElement).toBe(input);expect(input.selectionEnd).toBe(input.value.length);
      input.dispatchEvent(new tab.dom.window.CompositionEvent('compositionstart',{bubbles:true}));
      typeName(tab,input,'已经输入的名称');input.setSelectionRange(2,4,'backward');
      for(let index=0;index<3;index++){
        await tab.api.refreshThreadList();flushFrames();
        expect(tab.document.querySelector('.thread-rename-input')).toBe(input);
        expect(tab.document.activeElement).toBe(input);expect(input.value).toBe('已经输入的名称');
        expect([input.selectionStart,input.selectionEnd,input.selectionDirection]).toEqual([2,4,'backward']);
      }
      tab.emit({type:'codex/notification',payload:{method:'thread/name/updated',params:{threadId:'editing',threadName:'Automatically generated title'}}});flushFrames();
      expect(tab.document.title).toBe('Automatically generated title · Codex WebUI');
      expect(tab.document.querySelector('.thread-rename-input')).toBe(input);expect(input.value).toBe('已经输入的名称');
      expect([input.selectionStart,input.selectionEnd,input.selectionDirection]).toEqual([2,4,'backward']);
      tab.emit({type:'codex/notification',payload:{method:'thread/name/updated',params:{threadId:'background',threadName:'Background renamed'}}});flushFrames();
      expect(tab.document.querySelector('.thread-rename-input')).toBe(input);expect(input.selectionStart).toBe(2);
      tab.emit({type:'codex/notification',payload:{method:'turn/started',params:{threadId:'background',turn:{id:'running',status:'inProgress',items:[]}}}});
      expect(tab.document.querySelector('.thread-item[data-id="background"] .thread-activity').dataset.activity).toBe('running');
      input.dispatchEvent(new tab.dom.window.CompositionEvent('compositionend',{bubbles:true}));
      input.setRangeText('新',input.selectionStart,input.selectionEnd,'end');
      expect(input.value).toBe('已经新的名称');
      tab.document.querySelector('.thread-rename-cancel').click();flushFrames();
      expect(tab.document.querySelector('.thread-rename-input')).toBeNull();
      expect(tab.document.querySelector('.thread-item[data-id="background"] .thread-name').textContent).toBe('Background renamed');
    }finally{await flushUi();tab.dom.window.close()}
  },30000);

  test('save errors preserve the editor and caret for retry, and deletion exits editing',async()=>{
    let release!:(result:any)=>void;
    const tab=await createTab('ws','editing',payload=>{
      if(payload.method==='thread/list')return rpcReply(payload,{data:[{id:'editing',name:'Original name',cwd:'/tmp/shared-project'}]});
      if(payload.method==='thread/name/set')return new Promise(resolve=>{release=resolve});
      return historyRpcResult(payload);
    });
    try{
      tab.api.state.connected=true;await tab.api.loadInitial();
      const{input,form,flushFrames}=beginRename(tab);
      typeName(tab,input,'New name');input.setSelectionRange(3,3);
      tab.emit({type:'codex/notification',payload:{method:'thread/name/updated',params:{threadId:'editing',threadName:'Automatically generated title'}}});flushFrames();
      expect(input.value).toBe('New name');expect(input.selectionStart).toBe(3);
      form.dispatchEvent(new tab.dom.window.Event('submit',{bubbles:true,cancelable:true}));await flushUi();flushFrames();
      expect(tab.document.querySelector('.thread-rename-input')).toBe(input);expect(input.readOnly).toBe(true);
      release({type:'rpc/error',id:tab.calls.findLast(call=>call.method==='thread/name/set').id,error:'Rename failed'});await flushUi();flushFrames();
      expect(tab.document.querySelector('.thread-rename-input')).toBe(input);expect(input.readOnly).toBe(false);
      expect(tab.document.activeElement).toBe(input);expect([input.selectionStart,input.selectionEnd]).toEqual([3,3]);
      form.dispatchEvent(new tab.dom.window.Event('submit',{bubbles:true,cancelable:true}));await flushUi();
      const saved=tab.calls.findLast(call=>call.method==='thread/name/set');expect(saved.params).toEqual({threadId:'editing',name:'New name'});
      release(rpcReply(saved,{}));await flushUi();flushFrames();
      expect(tab.document.querySelector('.thread-rename-input')).toBeNull();expect(tab.document.querySelector('.thread-name').textContent).toBe('New name');
      expect(tab.document.title).toBe('New name · Codex WebUI');
      beginRename(tab);
      tab.emit({type:'codex/notification',payload:{method:'thread/deleted',params:{threadId:'editing'}}});
      expect(tab.document.querySelector('.thread-rename-input')).toBeNull();expect(tab.document.querySelector('[data-id="editing"]')).toBeNull();
    }finally{await flushUi();tab.dom.window.close()}
  },30000);
});

describe('sidebar session activity',()=>{
  for(const transport of ['ws','sse'])test(`${transport} tracks background sessions and approvals without touching the open conversation`,async()=>{
    const tab=await createTab(transport,'foreground',payload=>{
      if(payload.method==='thread/list')return rpcReply(payload,{data:['foreground','background'].map(id=>({id,name:id,cwd:'/tmp/shared-project',activity:'idle'}))});
      return historyRpcResult(payload);
    },{profile:'bifrost'});
    try{
      tab.api.state.connected=true;await tab.api.loadInitial();
      const marker=()=>tab.document.querySelector('.thread-item[data-id="background"] .thread-activity');
      const link=tab.document.querySelector('.thread-item[data-id="background"] .thread-open');
      expect(marker().hidden).toBe(true);
      tab.document.querySelector('.thread-item[data-id="background"] .thread-more').click();
      const initialText=tab.document.querySelector('#conversation').textContent;
      tab.emit({type:'codex/notification',payload:{method:'turn/started',params:{threadId:'background',turn:{id:'background-turn',status:'inProgress',items:[]}}}});
      expect(marker().dataset.activity).toBe('running');
      expect(tab.document.querySelector('#threadActionMenu').hidden).toBe(false);
      expect(tab.document.querySelector('.thread-item[data-id="background"] .thread-open')).toBe(link);
      expect(tab.api.state.active.id).toBe('foreground');expect(tab.document.querySelector('#conversation').textContent).toBe(initialText);
      const heading=tab.document.querySelector('.sidebar-project-row');
      if(heading.getAttribute('aria-expanded')==='true')heading.click();
      expect(heading.querySelector('.sidebar-project-count').textContent).toBe('1');
      const request={id:880,method:'item/commandExecution/requestApproval',params:{threadId:'background',turnId:'background-turn',command:'pwd',availableDecisions:['accept','decline']}};
      tab.emit({type:'codex/request',payload:request});
      expect(marker().dataset.activity).toBe('waitingOnApproval');expect(tab.document.querySelectorAll('.approval-card')).toHaveLength(0);
      tab.emit({type:'codex/notification',payload:{method:'serverRequest/resolved',params:{threadId:'background',requestId:880}}});
      expect(marker().dataset.activity).toBe('running');
      tab.emit({type:'codex/notification',payload:{method:'thread/status/changed',params:{threadId:'background',status:{type:'active',activeFlags:['waitingOnUserInput']}}}});
      expect(marker().dataset.activity).toBe('waitingOnUserInput');
      tab.emit({type:'codex/notification',payload:{method:'turn/completed',params:{threadId:'background',turn:{id:'background-turn',status:'completed',items:[]}}}});
      expect(marker().hidden).toBe(true);expect(heading.querySelector('.sidebar-project-count').hidden).toBe(true);
      expect(tab.calls.some(call=>['turn/start','turn/steer','turn/interrupt','thread/resume'].includes(call.method))).toBe(false);
    }finally{tab.dom.window.close()}
  },30000);

  test('late polling and disconnects cannot bring back a stopped session indicator',async()=>{
    let release!:(value:any)=>void,delayed=false;
    const tab=await createTab('ws','foreground',payload=>{
      if(payload.method==='thread/list'){
        if(delayed)return new Promise(resolve=>{release=resolve});
        return rpcReply(payload,{data:[{id:'background',name:'Background',cwd:'/tmp/shared-project',activity:'running'}]});
      }
      return historyRpcResult(payload);
    });
    try{
      tab.api.state.connected=true;await tab.api.loadInitial();delayed=true;
      const pending=tab.api.refreshThreadList();await flushUi();
      const marker=()=>tab.document.querySelector('.thread-activity');
      tab.emit({type:'codex/notification',payload:{method:'turn/completed',params:{threadId:'background',turn:{id:'done',status:'completed',items:[]}}}});
      const rpcCall=tab.calls.findLast(call=>call.method==='thread/list');
      release(rpcReply(rpcCall,{data:[{id:'background',name:'Background',cwd:'/tmp/shared-project',activity:'running'}]}));await pending;
      expect(marker().hidden).toBe(true);
      const pendingBeforeDisconnect=tab.api.refreshThreadList();await flushUi();
      tab.emit({type:'bridge/status',status:'disconnected'});
      release(rpcReply(tab.calls.findLast(call=>call.method==='thread/list'),{data:[{id:'background',name:'Background',cwd:'/tmp/shared-project',activity:'running'}]}));await pendingBeforeDisconnect;
      expect(marker().dataset.activity).toBe('unknown');expect(marker().title).toContain('disconnected');
      delayed=false;tab.emit({type:'bridge/status',status:'connected'});await flushUi();
      expect(marker().dataset.activity).toBe('running');
    }finally{tab.dom.window.close()}
  },30000);

  test('older loaded pages refresh activity in a small batch without reading their messages',async()=>{
    const tab=await createTab('ws','foreground',payload=>{
      if(payload.method==='thread/list')return rpcReply(payload,{data:[{id:payload.params.cursor?'older':'recent',name:'Chat',cwd:'/tmp/shared-project',activity:'idle'}],nextCursor:payload.params.cursor?null:'older-page'});
      if(payload.method==='host/thread/activity')return rpcReply(payload,{data:[{id:'older',activity:'running'}]});
      return historyRpcResult(payload);
    });
    try{
      tab.api.state.connected=true;await tab.api.loadInitial();
      tab.document.querySelector('.thread-load-more').click();await flushUi();
      await tab.api.refreshThreadList();
      expect(tab.calls.find(call=>call.method==='host/thread/activity').params).toEqual({threadIds:['older']});
      expect(tab.document.querySelector('.thread-item[data-id="older"] .thread-activity').dataset.activity).toBe('running');
      expect(tab.calls.some(call=>['thread/read','thread/turns/list','thread/resume'].includes(call.method))).toBe(false);
    }finally{tab.dom.window.close()}
  },30000);
});

describe('conversation history pagination',()=>{
  for(const transport of ['ws','sse'])test(`${transport} never reverts if switching conversations while the edit backup is committing`,async()=>{
    const factory=new IDBFactory();let refreshed:any;
    const tab=await createTab(transport,'backup-switch',historyRpcResult,{indexedDB:factory});
    try{
      const prototype=tab.dom.window.Storage.prototype,original=prototype.setItem;
      prototype.setItem=function(key:string,value:string){if(key.startsWith('codex-webui-unconfirmed-input:'))throw new tab.dom.window.DOMException('Full','QuotaExceededError');return original.call(this,key,value)};
      tab.api.syncTurnSnapshot(historyTurn(0));sendEditedMessage(tab,'history-0','Keep the old conversation edit.');
      await tab.api.openThread('another-thread');await flushUi();
      expect(tab.api.state.active.id).toBe('another-thread');
      expect(tab.calls.some(call=>['thread/revert','thread/resume','turn/start'].includes(call.method))).toBe(false);
      refreshed=await createTab(transport,'backup-switch',historyRpcResult,{indexedDB:factory});
      await refreshed.api.openThread('backup-switch');await flushUi();
      expect(refreshed.document.querySelector('.pending-user-turn').textContent).toContain('Keep the old conversation edit.');
    }finally{refreshed?.dom.window.close();tab.dom.window.close()}
  },30000);

  for(const transport of ['ws','sse'])test(`${transport} saves a short edit to IndexedDB before reverting when localStorage is full`,async()=>{
    const factory=new IDBFactory();let release:any,refreshed:any;
    const tab=await createTab(transport,'backup-edit',payload=>payload.method==='thread/revert'?new Promise(resolve=>{release=()=>resolve(rpcReply(payload,{thread:{id:'backup-edit',canAcceptDirectInput:true,turns:[]}}))}):historyRpcResult(payload),{indexedDB:factory});
    try{
      const prototype=tab.dom.window.Storage.prototype,original=prototype.setItem;
      prototype.setItem=function(key:string,value:string){if(key.startsWith('codex-webui-unconfirmed-input:'))throw new tab.dom.window.DOMException('Full','QuotaExceededError');return original.call(this,key,value)};
      tab.api.syncTurnSnapshot(historyTurn(0));tab.api.syncTurnSnapshot(historyTurn(1));
      const {form}=sendEditedMessage(tab,'history-1','十几个字的修改。');
      expect(tab.calls.some(call=>call.method==='thread/revert')).toBe(false);
      expect(form.getAttribute('aria-busy')).toBe('true');
      for(let i=0;i<100&&!release;i++){await Bun.sleep(1);await flushUi()}
      expect(typeof release).toBe('function');
      refreshed=await createTab(transport,'backup-edit',historyRpcResult,{indexedDB:factory});
      await refreshed.api.openThread('backup-edit');await flushUi();
      expect(refreshed.document.querySelector('.pending-user-turn').textContent).toContain('十几个字的修改。');
      expect(refreshed.calls.some(call=>['thread/revert','thread/resume','turn/start'].includes(call.method))).toBe(false);
      expect(tab.document.querySelector('#toast').textContent).not.toContain('Could not save');
      release();await flushUi();
      expect(tab.calls.filter(call=>call.method==='turn/start')).toHaveLength(1);
      expect(tab.calls.find(call=>call.method==='turn/start').params.input).toEqual([{type:'text',text:'十几个字的修改。'}]);
    }finally{release?.();refreshed?.dom.window.close();tab.dom.window.close()}
  },30000);

  for(const transport of ['ws','sse'])test(`${transport} keeps history intact and explains blocked storage if both recovery stores fail`,async()=>{
    const denied={open(){throw new DOMException('Denied','SecurityError')}};
    const tab=await createTab(transport,'blocked-edit',historyRpcResult,{indexedDB:denied});
    try{
      const prototype=tab.dom.window.Storage.prototype,original=prototype.setItem;
      prototype.setItem=function(key:string,value:string){if(key.startsWith('codex-webui-unconfirmed-input:'))throw new tab.dom.window.DOMException('Full','QuotaExceededError');return original.call(this,key,value)};
      tab.api.syncTurnSnapshot(historyTurn(0));sendEditedMessage(tab,'history-0','Keep this short correction.');await flushUi();
      expect(tab.calls.some(call=>['thread/revert','thread/resume','turn/start'].includes(call.method))).toBe(false);
      const form=tab.document.querySelector('.user-message-editor');
      expect(form.querySelector('textarea').value).toBe('Keep this short correction.');
      expect(form.querySelector('textarea').disabled).toBe(false);
      expect(form.querySelector('[data-edit-status]').textContent).toContain('Browser storage is blocked');
      expect(tab.document.querySelector('#conversation').textContent).toContain('Answer 0');
    }finally{tab.dom.window.close()}
  },30000);

  for(const transport of ['ws','sse'])test(`${transport} saves an edited prompt before revert and restores it after a page refresh without sending`,async()=>{
    let release:any;
    const tab=await createTab(transport,'saved-edit',payload=>payload.method==='thread/revert'?new Promise(resolve=>{release=()=>resolve({type:'rpc/error',id:payload.id,error:'Cancelled test revert'})}):historyRpcResult(payload));
    let refreshed:any;
    try{
      tab.api.syncTurnSnapshot(historyTurn(0));tab.api.syncTurnSnapshot(historyTurn(1));sendEditedMessage(tab,'history-1','Recover this edited prompt.');await flushUi();
      const storage:any={};for(let i=0;i<tab.dom.window.localStorage.length;i++){const key=tab.dom.window.localStorage.key(i);storage[key]=tab.dom.window.localStorage.getItem(key)}
      const saved=Object.entries(storage).filter(([key])=>key.startsWith('codex-webui-unconfirmed-input:')).map(([,value])=>JSON.parse(value as string));
      expect(saved).toHaveLength(1);expect(saved[0].input).toEqual([{type:'text',text:'Recover this edited prompt.'}]);expect(saved[0].turnId).toBeUndefined();
      refreshed=await createTab(transport,'saved-edit',historyRpcResult,{storage});await refreshed.api.openThread('saved-edit');await flushUi();
      expect(refreshed.document.querySelector('.pending-user-turn').textContent).toContain('Recover this edited prompt.');
      expect(refreshed.calls.some(call=>['thread/revert','turn/start','thread/resume'].includes(call.method))).toBe(false);
      release();await flushUi();
    }finally{release?.();refreshed?.dom.window.close();tab.dom.window.close()}
  },30000);

  for(const transport of ['ws','sse'])test(`${transport} refuses destructive editing when the recovery copy cannot be saved`,async()=>{
    const tab=await createTab(transport,'quota-edit',historyRpcResult);
    try{
      const prototype=tab.dom.window.Storage.prototype,original=prototype.setItem;
      prototype.setItem=function(key:string,value:string){if(key.startsWith('codex-webui-unconfirmed-input:'))throw new Error('Quota exceeded');return original.call(this,key,value)};
      tab.api.syncTurnSnapshot(historyTurn(0));tab.api.syncTurnSnapshot(historyTurn(1));sendEditedMessage(tab,'history-1','Keep this edit.');await flushUi();
      expect(tab.calls.some(call=>['thread/revert','thread/resume','turn/start'].includes(call.method))).toBe(false);
      expect(tab.document.querySelector('#conversation').textContent).toContain('Answer 1');
      expect(tab.document.querySelector('.user-message-editor textarea').value).toBe('Keep this edit.');
      expect(tab.document.querySelector('.user-message-editor textarea').disabled).toBe(false);
      const status=tab.document.querySelector('[data-edit-status]');
      expect(status.hidden).toBe(false);expect(status.textContent).toBe('Could not save a local recovery copy');
      tab.dom.window.__codexWebuiI18n.setPreference('zh-CN');
      expect(status.textContent).toBe('无法保存本地恢复副本');
    }finally{tab.dom.window.close()}
  },30000);

  for(const transport of ['ws','sse'])for(const entry of ['sidebar','url'])test(`${transport} Bifrost opens from ${entry} when browser preference storage is full`,async()=>{
    const threadId='stored-bifrost-chat',cwd='/tmp/shared-project',storageQuota=2048;
    const storage:Record<string,string>={'codex-webui-locale':'en','codex-webui-project:profile:bifrost':cwd};
    const used=Object.entries(storage).reduce((size,[key,value])=>size+key.length+value.length,0);
    storage['quota-filler']='x'.repeat(storageQuota-used-'quota-filler'.length);
    const tab=await createTab(transport,threadId,payload=>{
      if(payload.method==='thread/list')return rpcReply(payload,{data:[{id:threadId,cwd,name:'Bifrost history'}]});
      if(payload.method==='thread/read')return rpcReply(payload,{thread:{id:threadId,cwd,name:'Bifrost history'}});
      if(payload.method==='thread/turns/list')return rpcReply(payload,{data:historyPage(0,2)});
      return historyRpcResult(payload);
    },{profile:'bifrost',restoreThread:true,thread:entry==='url'?threadId:undefined,storageQuota,storage});
    try{
      await tab.api.loadInitial();
      const {window}=tab.dom;
      if(entry==='sidebar'){
        expect(tab.document.querySelector('#emptyState')).not.toBeNull();
        const heading=tab.document.querySelector('.sidebar-project-row'),expanded=heading.getAttribute('aria-expanded');
        heading.click();expect(heading.getAttribute('aria-expanded')).not.toBe(expanded);
        heading.click();expect(heading.getAttribute('aria-expanded')).toBe(expanded);
        tab.document.querySelector('.thread-open').click();await flushUi();
      }
      expect(tab.api.state.history.initialized).toBe(true);
      expect(new URL(window.location.href).searchParams.get('thread')).toBe(threadId);
      expect(tab.document.querySelector('#threadTitle').textContent).toBe('Bifrost history');
      expect(tab.document.querySelector('#emptyState')).toBeNull();
      expect(tab.document.querySelectorAll('.user-turn')).toHaveLength(2);
      expect(window.localStorage.getItem('quota-filler')).toBe(storage['quota-filler']);
      expect(tab.calls.some(call=>['turn/start','turn/steer','turn/interrupt','thread/resume','thread/queue/start'].includes(call.method))).toBe(false);
      tab.api.startNewTask();await tab.api.loadInitial();
      expect(tab.api.state.active).toBeNull();
      expect(new URL(window.location.href).searchParams.has('thread')).toBe(false);
    }finally{tab.dom.window.close()}
  },30000);

  for(const transport of ['ws','sse']){
    test(`${transport} opens fifty newest turns and prepends pages without replacing live output`,async()=>{
      let releaseOlder!:(result:any)=>void;
      const olderGate=new Promise<any>(resolve=>{releaseOlder=resolve});
      const tab=await createTab(transport,'paged-thread',payload=>{
        if(payload.method==='thread/turns/list')return payload.params.cursor?olderGate.then(result=>rpcReply(payload,result)):rpcReply(payload,{data:historyPage(70,120),nextCursor:'older-70'});
        return historyRpcResult(payload);
      });
      try{
        expect(await tab.api.openThread('paged-thread')).toBe(true);await flushUi();
        expect(tab.calls.find(call=>call.method==='thread/read').params).toEqual({threadId:'paged-thread',includeTurns:false});
        expect(tab.calls.find(call=>call.method==='thread/turns/list').params).toEqual({threadId:'paged-thread',limit:50,sortDirection:'desc',itemsView:'full'});
        expect(tab.api.state.active.turns.map((turn:any)=>turn.id)).toEqual(Array.from({length:50},(_,i)=>`history-${70+i}`));
        expect(tab.document.querySelectorAll('.user-turn')).toHaveLength(50);
        const original=tab.document.querySelector('[data-turn-id="history-119"].assistant-turn');
        const root=tab.document.querySelector('#conversation');let scrollTop=180;
        Object.defineProperty(root,'scrollTop',{configurable:true,get:()=>scrollTop,set:value=>{scrollTop=value}});
        root.getBoundingClientRect=()=>({top:0});
        const anchor=tab.document.querySelector('.conversation-turn[data-turn-id="history-70"]');
        anchor.getBoundingClientRect=()=>({top:tab.api.state.active.turns[0].id==='history-20'?1020:20,bottom:60});
        tab.api.state.followConversationOutput=true;
        const more=tab.document.querySelector('.load-older');more.click();more.click();await flushUi();
        expect(tab.calls.filter(call=>call.params?.cursor==='older-70')).toHaveLength(1);
        expect(tab.api.state.followConversationOutput).toBe(false);
        tab.emit({type:'codex/notification',payload:{method:'turn/started',params:{threadId:'paged-thread',turn:{id:'live-turn',status:'inProgress',items:[]}}}});
        tab.emit({type:'codex/notification',payload:{method:'item/agentMessage/delta',params:{threadId:'paged-thread',turnId:'live-turn',itemId:'live-output',delta:'Streaming output while loading history.'}}});
        const live=tab.api.state.items.get('live-output');
        tab.emit({type:'codex/request',payload:{id:501,method:'item/commandExecution/requestApproval',params:{threadId:'paged-thread',turnId:'live-turn',itemId:'live-command',command:'pwd',availableDecisions:['accept','decline']}}});
        const approval=tab.document.querySelector('.approval-card');
        tab.document.querySelector('#prompt').value='Queued while loading.';
        tab.document.querySelector('#composer').dispatchEvent(new tab.dom.window.Event('submit',{bubbles:true,cancelable:true}));await flushUi();
        const pending=tab.document.querySelector('.pending-user-turn');
        // An overlapping cursor anchor must not overwrite newer, already rendered data.
        releaseOlder({data:[{...historyTurn(70),items:[{id:'answer-70',type:'agentMessage',text:'Stale duplicate'}]},...historyPage(20,70)],nextCursor:null});await flushUi();
        expect(tab.api.state.active.turns).toHaveLength(101);
        expect(tab.api.state.active.turns[0].id).toBe('history-20');expect(tab.api.state.active.turns.at(-1).id).toBe('live-turn');
        expect(tab.document.querySelector('.load-older')).toBeNull();
        expect(tab.document.querySelectorAll('.user-turn[data-turn-id="history-70"]')).toHaveLength(1);
        expect(original.isConnected).toBe(true);expect(tab.api.state.items.get('live-output')).toBe(live);
        expect(live.textContent).toContain('Streaming output while loading history.');
        expect(approval.isConnected).toBe(true);expect(pending.isConnected).toBe(true);
        expect(root.lastElementChild.className).toBe('approval-card-host');
        expect(root.lastElementChild.previousElementSibling.className).toBe('pending-message-list');
        expect(root.textContent).not.toContain('Stale duplicate');expect(scrollTop).toBe(1180);
        expect(tab.document.querySelector('#sendButton').dataset.turnId).toBe('live-turn');
      }finally{releaseOlder?.({data:[]});tab.dom.window.close()}
    },30000);

    test(`${transport} keeps first-page errors visible and retries instead of showing only the last turn`,async()=>{
      let attempts=0;
      const tab=await createTab(transport,'failed-history',payload=>{
        if(payload.method==='thread/turns/list'){
          if(attempts++===0)return {type:'rpc/error',id:payload.id,error:'History page timed out'};
          return rpcReply(payload,{data:historyPage(0,3),nextCursor:null});
        }
        return historyRpcResult(payload);
      });
      try{
        expect(await tab.api.openThread('failed-history')).toBe(false);
        const pageCalls=tab.calls.filter(call=>call.method==='thread/turns/list').length;
        await tab.api.syncActiveThread();
        expect(tab.calls.filter(call=>call.method==='thread/turns/list')).toHaveLength(pageCalls);
        tab.api.syncTurnSnapshot(historyTurn(2));
        expect(tab.document.querySelector('.conversation-history-control').textContent).toContain('Could not load conversation history');
        tab.document.querySelector('.load-older').click();await flushUi();
        expect(tab.api.state.active.turns.map((turn:any)=>turn.id)).toEqual(['history-0','history-1','history-2']);
        expect(tab.document.querySelector('.conversation-history-control')).toBeNull();
        expect(tab.calls.filter(call=>call.method==='thread/read')).toHaveLength(1);
        expect(tab.calls.some(call=>call.params?.includeTurns===true)).toBe(false);
      }finally{tab.dom.window.close()}
    },30000);

    test(`${transport} retries older pages with the same cursor and preserves loaded history on error`,async()=>{
      let attempts=0;
      const tab=await createTab(transport,'older-failure',payload=>{
        if(payload.method==='thread/turns/list'){
          if(!payload.params.cursor)return rpcReply(payload,{data:historyPage(50,100),nextCursor:'older-50'});
          if(attempts++===0)return {type:'rpc/error',id:payload.id,error:'Failed to fetch older page'};
          return rpcReply(payload,{data:historyPage(0,50),nextCursor:null});
        }
        return historyRpcResult(payload);
      });
      try{
        await tab.api.openThread('older-failure');const original=tab.document.querySelector('.user-turn');
        tab.document.querySelector('.load-older').click();await flushUi();
        expect(original.isConnected).toBe(true);expect(tab.api.state.active.turns).toHaveLength(50);
        expect(tab.document.querySelector('.conversation-history-control').textContent).toContain('Could not load earlier messages');
        tab.document.querySelector('.load-older').click();await flushUi();
        expect(tab.api.state.active.turns).toHaveLength(100);expect(original.isConnected).toBe(true);
        expect(tab.calls.filter(call=>call.params?.cursor==='older-50')).toHaveLength(2);
      }finally{tab.dom.window.close()}
    },30000);

    test(`${transport} ignores stale initial pages after switching or starting a new chat`,async()=>{
      let releaseOld!:(result:any)=>void;
      const oldGate=new Promise<any>(resolve=>{releaseOld=resolve});
      const tab=await createTab(transport,'old-thread',payload=>{
        if(payload.method==='thread/turns/list')return payload.params.threadId==='old-thread'?oldGate.then(result=>rpcReply(payload,result)):rpcReply(payload,{data:historyPage(100,102),nextCursor:null});
        return historyRpcResult(payload);
      });
      try{
        const oldOpen=tab.api.openThread('old-thread');await flushUi();
        await tab.api.openThread('new-thread');
        releaseOld({data:historyPage(0,2),nextCursor:'old-cursor'});await oldOpen;await flushUi();
        expect(tab.api.state.active.id).toBe('new-thread');expect(tab.api.state.active.turns.map((turn:any)=>turn.id)).toEqual(['history-100','history-101']);
        expect(tab.document.querySelector('#conversation').textContent).not.toContain('Question 0');
        // The same guard must apply while metadata is still pending.
        const reopening=tab.api.openThread('old-thread');tab.api.startNewTask();await reopening;await flushUi();
        expect(tab.api.state.active).toBeNull();expect(tab.document.querySelector('#emptyState')).not.toBeNull();
      }finally{releaseOld?.({data:[]});tab.dom.window.close()}
    },30000);

    test(`${transport} restores the remembered conversation through metadata and a fifty-turn page at startup`,async()=>{
      const tab=await createTab(transport,'startup-thread',payload=>{
        if(payload.method==='thread/list')return rpcReply(payload,{data:[{id:'startup-thread',name:'Startup chat',cwd:'/tmp/shared-project'}],nextCursor:null});
        if(payload.method==='thread/turns/list')return rpcReply(payload,{data:historyPage(70,120),nextCursor:'startup-older'});
        return historyRpcResult(payload);
      });
      try{
        tab.api.startNewTask();tab.dom.window.localStorage.setItem('codex-webui-active-thread','startup-thread');
        await tab.api.loadInitial();await flushUi();
        expect(tab.api.state.active.id).toBe('startup-thread');expect(tab.api.state.active.turns).toHaveLength(50);
        expect(tab.calls.filter(call=>call.method==='thread/read').map(call=>call.params.includeTurns)).toEqual([false]);
        expect(tab.calls.find(call=>call.method==='thread/turns/list').params.limit).toBe(50);
      }finally{tab.dom.window.close()}
    },30000);

    test(`${transport} sends an edited message before retained history finishes and preserves new output`,async()=>{
      let releasePage!:(result:any)=>void;
      const pageGate=new Promise<any>(resolve=>{releasePage=resolve});
      const tab=await createTab(transport,'edit-thread',payload=>{
        if(payload.method==='thread/revert')return rpcReply(payload,{thread:{id:'edit-thread',cwd:'/tmp/shared-project',turns:[],canAcceptDirectInput:true},turnsBackwardsCursor:'retained-prefix'});
        if(payload.method==='thread/turns/list')return pageGate.then(result=>rpcReply(payload,result));
        return historyRpcResult(payload);
      });
      try{
        for(let i=0;i<55;i++)tab.api.syncTurnSnapshot(historyTurn(i));
        sendEditedMessage(tab,'history-53','Replacement question.');await flushUi();
        expect(tab.calls.find(call=>call.method==='thread/revert').params).toEqual({threadId:'edit-thread',beforeTurnId:'history-53',beforeUserMessageId:'user-53'});
        expect(tab.calls.find(call=>call.method==='thread/turns/list').params).toEqual({threadId:'edit-thread',cursor:'retained-prefix',limit:50,sortDirection:'desc',itemsView:'full'});
        expect(tab.calls.find(call=>call.method==='turn/start').params.input).toEqual([{type:'text',text:'Replacement question.'}]);
        expect(tab.document.querySelector('#conversation').textContent).not.toContain('Question 53');
        tab.api.syncTurnSnapshot({id:'replacement-turn',status:'inProgress',items:[{id:'replacement-user',type:'userMessage',content:[{type:'text',text:'Replacement question.'}]},{id:'replacement-answer',type:'agentMessage',phase:'commentary',text:'New output before history loads.'}]});
        const live=tab.api.state.items.get('replacement-answer');
        releasePage({data:historyPage(3,53),nextCursor:'retained-older'});await flushUi();
        expect(tab.api.state.active.turns).toHaveLength(51);expect(tab.api.state.active.turns.at(-1).id).toBe('replacement-turn');
        expect(live.isConnected).toBe(true);expect(tab.api.state.items.get('replacement-answer')).toBe(live);
        expect(tab.document.querySelector('#conversation').textContent).not.toContain('Answer 54');
        expect(tab.document.querySelector('#sendButton').dataset.turnId).toBe('replacement-turn');
        expect(tab.calls.some(call=>call.method==='thread/read'||call.params?.includeTurns===true)).toBe(false);
      }finally{releasePage?.({data:[]});tab.dom.window.close()}
    },30000);

    test(`${transport} still sends replacement input when retained history fails and retries that page independently`,async()=>{
      let attempts=0;
      const tab=await createTab(transport,'edit-page-failure',payload=>{
        if(payload.method==='thread/revert')return rpcReply(payload,{thread:{id:'edit-page-failure',cwd:'/tmp/shared-project',canAcceptDirectInput:true,turns:[]},turnsBackwardsCursor:'edit-prefix'});
        if(payload.method==='thread/turns/list'){
          if(attempts++===0)return {type:'rpc/error',id:payload.id,error:'History page timed out'};
          return rpcReply(payload,{data:[historyTurn(0)],nextCursor:null});
        }
        return historyRpcResult(payload);
      });
      try{
        tab.api.syncTurnSnapshot(historyTurn(0));tab.api.syncTurnSnapshot(historyTurn(1));
        sendEditedMessage(tab,'history-1','Do not lose this edit.');await flushUi();
        expect(tab.calls.filter(call=>call.method==='turn/start')).toHaveLength(1);
        expect(tab.calls.find(call=>call.method==='turn/start').params.input[0].text).toBe('Do not lose this edit.');
        expect(tab.document.querySelector('.conversation-history-control').textContent).toContain('Could not load conversation history');
        tab.document.querySelector('.load-older').click();await flushUi();
        expect(tab.calls.filter(call=>call.method==='thread/turns/list').map(call=>call.params.cursor)).toEqual(['edit-prefix','edit-prefix']);
        expect(tab.calls.filter(call=>call.method==='turn/start')).toHaveLength(1);
        expect(tab.document.querySelector('#conversation').textContent).toContain('Do not lose this edit.');
      }finally{tab.dom.window.close()}
    },30000);

    test(`${transport} preserves edited text and old history when revert or replacement submission fails`,async()=>{
      let failRevert=true;
      const tab=await createTab(transport,'edit-send-failure',payload=>{
        if(payload.method==='thread/revert')return failRevert?{type:'rpc/error',id:payload.id,error:'Revert failed'}:rpcReply(payload,{thread:{id:'edit-send-failure',cwd:'/tmp/shared-project',canAcceptDirectInput:true,turns:[]}});
        if(payload.method==='turn/start')return {type:'rpc/error',id:payload.id,error:'Could not send replacement'};
        return historyRpcResult(payload);
      });
      try{
        tab.api.syncTurnSnapshot(historyTurn(0));tab.api.syncTurnSnapshot(historyTurn(1));
        const {form}=sendEditedMessage(tab,'history-1','Keep my edited draft.');await flushUi();
        expect(form.querySelector('textarea').value).toBe('Keep my edited draft.');expect(form.querySelector('textarea').disabled).toBe(false);
        expect(tab.document.querySelector('#conversation').textContent).toContain('Answer 1');
        expect(tab.calls.some(call=>call.method==='turn/start'||call.method==='thread/turns/list')).toBe(false);
        failRevert=false;form.dispatchEvent(new tab.dom.window.Event('submit',{bubbles:true,cancelable:true}));await flushUi();
        expect(tab.document.querySelector('#prompt').value).toBe('Keep my edited draft.');
        expect(tab.document.querySelector('#toast').textContent).toContain('Could not send replacement');
      }finally{tab.dom.window.close()}
    },30000);
  }
});

describe('user message recovery after switching',()=>{
  for(const transport of ['ws','sse'])test(`${transport} restores history and terminal status when only a user item arrives before the page`,async()=>{
    let releasePage!:(result:any)=>void;
    const gate=new Promise<any>(resolve=>{releasePage=resolve}),turn={...historyTurn(1),durationMs:101593};
    const tab=await createTab(transport,'early-user-thread',payload=>payload.method==='thread/turns/list'?gate.then(result=>rpcReply(payload,result)):historyRpcResult(payload));
    try{
      const opening=tab.api.openThread('early-user-thread');await flushUi();
      tab.api.notify('item/completed',{threadId:'early-user-thread',turnId:turn.id,item:turn.items[0]});
      const bubble=tab.api.state.items.get('user-1');
      releasePage({data:[turn,historyTurn(0)],nextCursor:null});expect(await opening).toBe(true);
      expect(tab.api.state.active.turns[1].status).toBe('completed');
      expect(tab.api.state.items.get('user-1')).toBe(bubble);expect(bubble.isConnected).toBe(true);
      expect(tab.document.querySelector('#conversation').textContent).toContain('Answer 1');
      expect(tab.api.state.turns.get(turn.id).querySelector('[data-worked-for-divider]').hidden).toBe(false);
      expect(tab.document.querySelector('#sendButton').dataset.turnId).toBe('');
      expect([...tab.document.querySelectorAll('#conversation > .conversation-turn > .turn-inputs > .turn, #conversation > .conversation-turn > .turn')].map((node:any)=>`${node.dataset.turnId}:${node.classList.contains('user-turn')?'user':'assistant'}`)).toEqual(['history-0:user','history-0:assistant','history-1:user','history-1:assistant']);
    }finally{releasePage?.({data:[]});tab.dom.window.close()}
  },30000);

  for(const transport of ['ws','sse'])test(`${transport} retains streamed user input through empty item events and unchanged live snapshots`,async()=>{
    const current={...historyTurn(1),status:'inProgress'},prompt=current.items[0];
    const tab=await createTab(transport,'streamed-prompt-thread',payload=>{
      if(payload.method==='thread/turns/list'){
        if(payload.params.limit===50)return rpcReply(payload,{data:[historyTurn(0)],nextCursor:null});
        expect(payload.params.itemsView).toBe('notLoaded');
        return rpcReply(payload,{data:[{id:current.id,status:'inProgress',items:[]}],nextCursor:null});
      }
      if(payload.method==='host/thread/live')return rpcReply(payload,{active:true,turn:{...current,items:current.items.slice(1)}});
      return historyRpcResult(payload);
    });
    try{
      await tab.api.openThread('streamed-prompt-thread');
      tab.api.notify('item/completed',{threadId:'streamed-prompt-thread',turnId:current.id,item:prompt});
      const bubble=tab.api.state.items.get(prompt.id);
      await tab.api.syncActiveThread();await tab.api.syncActiveThread();
      for(const method of ['item/started','item/completed'])for(const content of [[],[{type:'text',text:''}]]){
        tab.api.notify(method,{threadId:'streamed-prompt-thread',turnId:current.id,item:{...prompt,content}});
        expect(bubble.querySelector('.user-message').textContent).toBe('Question 1');
        await tab.api.syncActiveThread();
        expect(bubble.querySelector('.user-message').textContent).toBe('Question 1');
      }
      expect(tab.api.state.active.turns.find((turn:any)=>turn.id===current.id).items.find((item:any)=>item.id===prompt.id).content).toEqual(prompt.content);
      expect(tab.document.querySelectorAll('.user-turn[data-turn-id="history-1"]')).toHaveLength(1);
      expect(tab.api.state.items.get(prompt.id)).toBe(bubble);
      expect(tab.calls.filter(call=>call.method==='thread/turns/list'&&call.params.limit===1).every(call=>call.params.itemsView==='notLoaded')).toBe(true);
    }finally{tab.dom.window.close()}
  },30000);

  for(const transport of ['ws','sse'])test(`${transport} restores a missing cached bubble even when polling data is unchanged`,async()=>{
    const current={...historyTurn(1),status:'inProgress',items:[historyTurn(1).items[0],{id:'live-reasoning',type:'reasoning',summary:['Keep the running reasoning.'],status:'inProgress'}]};
    const tab=await createTab(transport,'missing-bubble-thread',payload=>{
      if(payload.method==='thread/turns/list')return rpcReply(payload,{data:payload.params.limit===50?[current,historyTurn(0)]:[{id:current.id,status:'inProgress',items:[]}],nextCursor:null});
      if(payload.method==='host/thread/live')return rpcReply(payload,{active:true,turn:{...current,items:current.items.slice(1)}});
      return historyRpcResult(payload);
    });
    try{
      await tab.api.openThread('missing-bubble-thread');await tab.api.syncActiveThread();
      const bubble=tab.api.state.items.get('user-1'),reasoning=tab.document.querySelector('[data-item-id="live-reasoning"]');
      for(const missing of ['misplaced','blank','detached','untracked']){
        if(missing==='misplaced')tab.document.querySelector('#conversation').prepend(bubble);
        else if(missing==='blank')bubble.querySelector('.user-message').textContent='';
        else{tab.api.state.items.get('user-1').remove();if(missing==='untracked')tab.api.state.items.delete('user-1')}
        await tab.api.syncActiveThread();
        expect(tab.document.querySelector('.user-turn[data-turn-id="history-1"] .user-message')?.textContent).toBe('Question 1');
        expect(tab.document.querySelectorAll('.user-turn[data-turn-id="history-1"]')).toHaveLength(1);
        if(missing!=='untracked')expect(tab.api.state.items.get('user-1')).toBe(bubble);
        expect(tab.document.querySelector('[data-item-id="live-reasoning"]')).toBe(reasoning);
        expect([...tab.document.querySelectorAll('#conversation > .conversation-turn > .turn-inputs > .turn, #conversation > .conversation-turn > .turn')].map((node:any)=>`${node.dataset.turnId}:${node.classList.contains('user-turn')?'user':'assistant'}`)).toEqual(['history-0:user','history-0:assistant','history-1:user','history-1:assistant']);
      }
      expect(tab.calls.filter(call=>call.method==='thread/turns/list'&&call.params.limit===1).every(call=>call.params.itemsView==='notLoaded')).toBe(true);
    }finally{tab.dom.window.close()}
  },30000);

  for(const transport of ['ws','sse'])test(`${transport} hydrates the prompt of a running turn absent from the opened history page`,async()=>{
    let fullReads=0;
    const previous={...historyTurn(0),durationMs:490000},current={...historyTurn(1),status:'inProgress'};
    const tab=await createTab(transport,'late-turn-thread',payload=>{
      if(payload.method==='thread/turns/list'){
        if(payload.params.limit===50)return rpcReply(payload,{data:[previous],nextCursor:null});
        if(payload.params.itemsView==='notLoaded')return rpcReply(payload,{data:[{id:current.id,status:'inProgress',itemsView:'notLoaded',items:[]}],nextCursor:null});
        fullReads++;return rpcReply(payload,{data:[current],nextCursor:null});
      }
      if(payload.method==='host/thread/live')return rpcReply(payload,{active:true,turn:{...current,items:[{...current.items[1],phase:'commentary',text:'Newer running response.'}]}});
      return historyRpcResult(payload);
    });
    try{
      await tab.api.openThread('late-turn-thread');await tab.api.openThread('other-thread');await tab.api.openThread('late-turn-thread');
      await tab.api.syncActiveThread();await flushUi();
      expect(tab.document.querySelector('.user-turn[data-turn-id="history-1"] .user-message')?.textContent).toBe('Question 1');
      expect(tab.api.state.items.get('answer-1').textContent).toContain('Newer running response.');
      expect(fullReads).toBe(1);
      const bubble=tab.document.querySelector('.user-turn[data-turn-id="history-1"]');
      await tab.api.syncActiveThread();await flushUi();
      expect(fullReads).toBe(1);expect(tab.document.querySelectorAll('.user-turn[data-turn-id="history-1"]')).toHaveLength(1);
      expect(tab.document.querySelector('.user-turn[data-turn-id="history-1"]')).toBe(bubble);
      expect([...tab.document.querySelectorAll('#conversation > .conversation-turn > .turn-inputs > .turn, #conversation > .conversation-turn > .turn')].map((node:any)=>`${node.dataset.turnId}:${node.classList.contains('user-turn')?'user':'assistant'}`)).toEqual(['history-0:user','history-0:assistant','history-1:user','history-1:assistant']);
      expect(tab.calls.filter(call=>call.method==='thread/turns/list'&&call.params.itemsView==='full'&&call.params.limit===1)[0].params).toEqual({threadId:'late-turn-thread',limit:1,sortDirection:'desc',itemsView:'full'});
    }finally{tab.dom.window.close()}
  },30000);

  for(const transport of ['ws','sse'])test(`${transport} restores a native live prompt without rereading full history`,async()=>{
    const current={...historyTurn(1),status:'inProgress'};
    const tab=await createTab(transport,'native-prompt-thread',payload=>{
      if(payload.method==='thread/turns/list'){
        if(payload.params.limit===50)return rpcReply(payload,{data:[historyTurn(0)],nextCursor:null});
        expect(payload.params.itemsView).toBe('notLoaded');return rpcReply(payload,{data:[{id:current.id,status:'inProgress',items:[]}],nextCursor:null});
      }
      if(payload.method==='host/thread/live')return rpcReply(payload,{active:true,turn:current});
      return historyRpcResult(payload);
    });
    try{
      await tab.api.openThread('native-prompt-thread');await tab.api.syncActiveThread();await tab.api.syncActiveThread();
      expect(tab.document.querySelector('.user-turn[data-turn-id="history-1"] .user-message').textContent).toBe('Question 1');
      expect(tab.document.querySelectorAll('.user-turn[data-turn-id="history-1"]')).toHaveLength(1);
      expect(tab.calls.filter(call=>call.method==='thread/turns/list'&&call.params.limit===1).every(call=>call.params.itemsView==='notLoaded')).toBe(true);
    }finally{tab.dom.window.close()}
  },30000);

  for(const transport of ['ws','sse'])test(`${transport} repairs the opening prompt without moving an accepted steering bubble`,async()=>{
    const tab=await createTab(transport,'steering-placement',payload=>rpcReply(payload,{turnId:'running-turn'}));
    try{
      tab.api.syncTurnSnapshot(historyTurn(0));
      const opening={id:'opening-user',type:'userMessage',content:[{type:'text',text:'Opening prompt.'}]};
      const followup={id:'followup-user',type:'userMessage',content:[{type:'text',text:'Another restored input.'}]};
      const before={id:'before-steer',type:'agentMessage',phase:'commentary',text:'Output before steering.'};
      tab.api.syncTurnSnapshot({id:'running-turn',status:'inProgress',items:[opening,followup,before]});
      tab.document.querySelector('#prompt').value='Steering prompt.';
      tab.document.querySelector('#prompt').dispatchEvent(new tab.dom.window.KeyboardEvent('keydown',{key:'Enter',ctrlKey:true,bubbles:true,cancelable:true}));await flushUi();
      const call=tab.calls.find(call=>call.method==='turn/steer');
      tab.api.notify('item/completed',{threadId:'steering-placement',turnId:'running-turn',item:{id:'steer-user',type:'userMessage',clientId:call.params.clientUserMessageId,content:call.params.input}});
      const steering=tab.api.state.items.get('steer-user'),after={id:'after-steer',type:'agentMessage',phase:'commentary',text:'Output after steering.'};
      tab.api.notify('item/completed',{threadId:'steering-placement',turnId:'running-turn',item:after});
      tab.document.querySelector('#conversation').prepend(tab.api.state.items.get(opening.id));
      tab.api.syncTurnSnapshot({id:'running-turn',status:'inProgress',items:[opening,followup,before,after]});
      expect(steering.parentElement.className).toBe('turn-event-stream');
      expect(steering.previousElementSibling).toBe(tab.api.state.items.get(before.id));
      expect(steering.nextElementSibling).toBe(tab.api.state.items.get(after.id));
      expect(tab.api.state.items.get(opening.id).closest('[data-conversation-turn]').previousElementSibling).toBe(tab.api.state.turns.get('history-0').closest('[data-conversation-turn]'));
      expect(tab.api.state.items.get(opening.id).nextElementSibling).toBe(tab.api.state.items.get(followup.id));
      expect(tab.document.querySelectorAll('.user-turn[data-turn-id="running-turn"]')).toHaveLength(3);
    }finally{tab.dom.window.close()}
  },30000);

  for(const transport of ['ws','sse'])test(`${transport} keeps live output on prompt read failures and rejects a different turn's prompt`,async()=>{
    const current={...historyTurn(1),status:'inProgress'};let attempts=0;
    const tab=await createTab(transport,'retry-prompt-thread',payload=>{
      if(payload.method==='thread/turns/list'){
        if(payload.params.limit===50)return rpcReply(payload,{data:[historyTurn(0)],nextCursor:null});
        if(payload.params.itemsView==='notLoaded')return rpcReply(payload,{data:[{id:current.id,status:'inProgress',items:[]}],nextCursor:null});
        if(attempts++===0)return {type:'rpc/error',id:payload.id,error:'Prompt read failed'};
        return rpcReply(payload,{data:[attempts===2?historyTurn(99):current],nextCursor:null});
      }
      if(payload.method==='host/thread/live')return rpcReply(payload,{active:true,turn:{...current,items:[{...current.items[1],text:'Live output must remain visible.'}]}});
      return historyRpcResult(payload);
    });
    try{
      await tab.api.openThread('retry-prompt-thread');await tab.api.syncActiveThread();
      expect(tab.api.state.items.get('answer-1').textContent).toContain('Live output must remain visible.');
      expect(tab.document.querySelector('#sendButton').dataset.turnId).toBe(current.id);
      await tab.api.syncActiveThread();expect(tab.document.querySelector('#conversation').textContent).not.toContain('Question 99');
      await tab.api.syncActiveThread();
      expect(tab.document.querySelector('.user-turn[data-turn-id="history-1"] .user-message').textContent).toBe('Question 1');
      expect(tab.document.querySelectorAll('.user-turn[data-turn-id="history-1"]')).toHaveLength(1);expect(attempts).toBe(3);
    }finally{tab.dom.window.close()}
  },30000);

  for(const transport of ['ws','sse'])for(const source of ['streamed output','partial snapshot','empty prompt snapshot','tool event','reasoning event']){
    test(`${transport} restores the opening bubble when ${source} arrives before history`,async()=>{
      let delayed=false,releasePage!:(result:any)=>void;
      const gate=new Promise<any>(resolve=>{releasePage=resolve});
      const turn={...historyTurn(1),status:'inProgress'};
      const page={data:[turn],nextCursor:null};
      const tab=await createTab(transport,'bubble-thread',payload=>{
        if(payload.method==='thread/turns/list'){
          if(payload.params.threadId!=='bubble-thread')return rpcReply(payload,{data:[],nextCursor:null});
          return delayed?gate.then(result=>rpcReply(payload,result)):rpcReply(payload,page);
        }
        return historyRpcResult(payload);
      });
      try{
        await tab.api.openThread('bubble-thread');expect(tab.document.querySelector('.user-message').textContent).toBe('Question 1');
        await tab.api.openThread('other-thread');delayed=true;
        const reopening=tab.api.openThread('bubble-thread');await flushUi();
        if(source==='streamed output')tab.api.notify('item/agentMessage/delta',{threadId:'bubble-thread',turnId:turn.id,itemId:'answer-1',delta:'Newer live output.'});
        else if(source==='partial snapshot'||source==='empty prompt snapshot')tab.api.syncTurnSnapshot({...turn,items:[...(source==='empty prompt snapshot'?[{...turn.items[0],content:[]}]:[]),{...turn.items[1],text:'Newer live output.'}]});
        else if(source==='reasoning event')tab.api.notify('item/reasoning/summaryTextDelta',{threadId:'bubble-thread',turnId:turn.id,itemId:'live-reasoning',delta:'Newer live output.'});
        else tab.api.notify('item/started',{threadId:'bubble-thread',turnId:turn.id,item:{id:'live-command',type:'commandExecution',command:'pwd',status:'inProgress'}});
        const live=source==='tool event'?tab.document.querySelector('.command-activity'):source==='reasoning event'?tab.document.querySelector('[data-item-id="live-reasoning"]'):tab.api.state.items.get('answer-1');
        expect(live).not.toBeNull();expect(tab.document.querySelector('.user-message')?.textContent||'').toBe('');
        releasePage(page);expect(await reopening).toBe(true);await flushUi();
        expect(tab.document.querySelectorAll('.user-turn')).toHaveLength(1);
        expect(tab.document.querySelector('.user-message').textContent).toBe('Question 1');
        expect(tab.api.state.active.turns[0].items.some((item:any)=>item.id==='user-1')).toBe(true);
        expect(live.isConnected).toBe(true);
        if(source==='reasoning event')expect(live.nextElementSibling.textContent).toContain('Newer live output.');
        else if(source!=='tool event')expect(live.textContent).toContain('Newer live output.');
        expect(tab.document.querySelectorAll('.assistant-turn')).toHaveLength(1);
        expect([...tab.document.querySelectorAll('#conversation > .conversation-turn > .turn-inputs > .turn, #conversation > .conversation-turn > .turn')].map((node:any)=>node.classList.contains('user-turn')?'user':'assistant')).toEqual(['user','assistant']);
        const bubble=tab.document.querySelector('.user-turn');
        // CLI rollout snapshots omit the opening prompt. Preserve the restored
        // input in the turn model as well as its existing DOM node.
        tab.api.syncTurnSnapshot({id:turn.id,status:'inProgress',items:[]});
        expect(tab.api.state.active.turns[0].items.find((item:any)=>item.id==='user-1').content[0].text).toBe('Question 1');
        expect(tab.document.querySelector('.user-turn')).toBe(bubble);expect(tab.document.querySelectorAll('.user-turn')).toHaveLength(1);
        tab.api.notify('item/completed',{threadId:'bubble-thread',turnId:turn.id,item:turn.items[0]});
        expect(tab.document.querySelectorAll('.user-turn')).toHaveLength(1);
      }finally{releasePage?.(page);await flushUi();tab.dom.window.close()}
    },30000);
  }
});

describe('history and editing request races',()=>{
  for(const transport of ['ws','sse']){
    for(const includeCurrent of [false,true])test(`${transport} keeps a submitted prompt beside live output when delayed history ${includeCurrent?'includes':'excludes'} the new turn`,async()=>{
      let releasePage!:(result:any)=>void;
      const gate=new Promise<any>(resolve=>{releasePage=resolve});
      const current={id:'new-turn',status:'inProgress',items:[
        {id:'new-user',type:'userMessage',content:[{type:'text',text:'New question while history loads.'}]},
        {id:'new-reasoning',type:'reasoning',status:'inProgress',summary:['New reasoning must keep its node.']},
      ]};
      const tab=await createTab(transport,'live-history-race',payload=>payload.method==='thread/turns/list'?gate.then(result=>rpcReply(payload,result)):payload.method==='turn/start'?rpcReply(payload,{turn:{id:current.id,status:'inProgress',items:[]}}):historyRpcResult(payload));
      try{
        const opening=tab.api.openThread('live-history-race');await flushUi();
        tab.document.querySelector('#prompt').value='New question while history loads.';
        tab.document.querySelector('#composer').dispatchEvent(new tab.dom.window.Event('submit',{bubbles:true,cancelable:true}));await flushUi();
        const bubble=tab.document.querySelector('[data-optimistic-user]');expect(bubble).not.toBeNull();
        tab.api.notify('turn/started',{threadId:'live-history-race',turn:{id:current.id,status:'inProgress',items:[]}});
        tab.api.notify('item/reasoning/summaryTextDelta',{threadId:'live-history-race',turnId:current.id,itemId:'new-reasoning',delta:'New reasoning must keep its node.'});
        const reasoning=tab.document.querySelector('[data-item-id="new-reasoning"]');
        releasePage({data:[...(includeCurrent?[current]:[]),historyTurn(0)],nextCursor:null});expect(await opening).toBe(true);
        expect(bubble.closest('[data-conversation-turn]').previousElementSibling).toBe(tab.api.state.turns.get('history-0').closest('[data-conversation-turn]'));
        tab.api.syncTurnSnapshot(current);
        expect(tab.api.state.items.get('new-user')).toBe(bubble);expect(bubble.isConnected).toBe(true);
        expect(tab.document.querySelector('[data-item-id="new-reasoning"]')).toBe(reasoning);
        expect([...tab.document.querySelectorAll('#conversation > .conversation-turn > .turn-inputs > .turn, #conversation > .conversation-turn > .turn')].map((node:any)=>`${node.dataset.turnId}:${node.classList.contains('user-turn')?'user':'assistant'}`)).toEqual(['history-0:user','history-0:assistant','new-turn:user','new-turn:assistant']);
      }finally{releasePage?.({data:[]});tab.dom.window.close()}
    },30000);

    test(`${transport} keeps live nodes and chronological order when the first page includes a newer turn`,async()=>{
      let releasePage!:(result:any)=>void;
      const gate=new Promise<any>(resolve=>{releasePage=resolve});
      const tab=await createTab(transport,'initial-race',payload=>payload.method==='thread/turns/list'?gate.then(result=>rpcReply(payload,result)):historyRpcResult(payload));
      try{
        const opening=tab.api.openThread('initial-race');await flushUi();
        tab.api.syncTurnSnapshot(historyTurn(1));
        const liveNode=tab.api.state.items.get('answer-1');
        liveNode.querySelector('.message-text').textContent='Live content must survive.';
        releasePage({data:historyPage(0,3),nextCursor:null});await opening;await flushUi();
        expect(tab.api.state.active.turns.map((turn:any)=>turn.id)).toEqual(['history-0','history-1','history-2']);
        expect([...tab.document.querySelectorAll('.user-turn')].map((node:any)=>node.dataset.turnId)).toEqual(['history-0','history-1','history-2']);
        expect(tab.api.state.items.get('answer-1')).toBe(liveNode);expect(liveNode.textContent).toContain('Live content must survive.');
      }finally{releasePage?.({data:[]});tab.dom.window.close()}
    },30000);

    test(`${transport} discards an older page that returns after editing resets the retained history`,async()=>{
      let releaseOlder!:(result:any)=>void;
      const gate=new Promise<any>(resolve=>{releaseOlder=resolve});
      const tab=await createTab(transport,'edit-older-race',payload=>{
        if(payload.method==='thread/revert')return rpcReply(payload,{thread:{id:'edit-older-race',cwd:'/tmp/shared-project',canAcceptDirectInput:true,turns:[]},turnsBackwardsCursor:'edit-retained'});
        if(payload.method==='thread/turns/list'){
          if(payload.params.cursor==='pre-edit-older')return gate.then(result=>rpcReply(payload,result));
          if(payload.params.cursor==='edit-retained')return rpcReply(payload,{data:[historyTurn(10)],nextCursor:null});
          return rpcReply(payload,{data:historyPage(10,14),nextCursor:'pre-edit-older'});
        }
        return historyRpcResult(payload);
      });
      try{
        await tab.api.openThread('edit-older-race');tab.document.querySelector('.load-older').click();await flushUi();
        sendEditedMessage(tab,'history-11','New branch after edit.');await flushUi();
        expect(tab.api.state.active.turns.map((turn:any)=>turn.id)).toEqual(['history-10']);
        releaseOlder({data:historyPage(0,10),nextCursor:'obsolete'});await flushUi();
        expect(tab.api.state.active.turns.map((turn:any)=>turn.id)).toEqual(['history-10']);
        expect(tab.document.querySelector('#conversation').textContent).not.toContain('Question 0');
        expect(tab.document.querySelector('.load-older')).toBeNull();
        expect([...tab.document.querySelectorAll('#conversation > .conversation-turn > .turn-inputs > .user-turn')].map((node:any)=>node.querySelector('.user-message').textContent)).toEqual(['Question 10','New branch after edit.']);
      }finally{releaseOlder?.({data:[]});tab.dom.window.close()}
    },30000);

    for(const earlyOutput of [false,true])test(`${transport} places retained history before an optimistic replacement${earlyOutput?' with early live output':''} and claims it in order`,async()=>{
      let releasePage!:(result:any)=>void;
      const gate=new Promise<any>(resolve=>{releasePage=resolve});
      const tab=await createTab(transport,'optimistic-edit',payload=>{
        if(payload.method==='turn/start')return rpcReply(payload,{turn:{id:'history-2',status:'inProgress',items:[]}});
        if(payload.method==='thread/revert')return rpcReply(payload,{thread:{id:'optimistic-edit',cwd:'/tmp/shared-project',canAcceptDirectInput:true,turns:[]}});
        if(payload.method==='thread/turns/list')return gate.then(result=>rpcReply(payload,result));
        return historyRpcResult(payload);
      });
      try{
        tab.api.syncTurnSnapshot(historyTurn(0));tab.api.syncTurnSnapshot(historyTurn(1));
        sendEditedMessage(tab,'history-1','Optimistic replacement.');await flushUi();
        const optimistic=tab.document.querySelector('[data-optimistic-user]');expect(optimistic).not.toBeNull();
        const replacement=historyTurn(2);replacement.items[0].content[0].text='Optimistic replacement.';
        if(earlyOutput){
          tab.api.notify('turn/started',{threadId:'optimistic-edit',turn:{id:replacement.id,status:'inProgress',items:[]}});
          tab.api.notify('item/reasoning/summaryTextDelta',{threadId:'optimistic-edit',turnId:replacement.id,itemId:'replacement-reasoning',delta:'Working on the edit.'});
        }
        releasePage({data:[replacement,historyTurn(0)],nextCursor:null});await flushUi();
        expect([...tab.document.querySelectorAll('#conversation > .conversation-turn > .turn-inputs > .turn, #conversation > .conversation-turn > .turn')].map((node:any)=>`${node.dataset.turnId}:${node.classList.contains('user-turn')?'user':'assistant'}`)).toEqual(['history-0:user','history-0:assistant','history-2:user','history-2:assistant']);
        expect(optimistic.isConnected).toBe(true);expect(tab.document.querySelectorAll('.user-turn[data-turn-id="history-2"]')).toHaveLength(1);
      }finally{releasePage?.({data:[]});tab.dom.window.close()}
    },30000);

    test(`${transport} never sends an edit to a different conversation if switching while revert is pending`,async()=>{
      let releaseRevert!:(result:any)=>void;
      const gate=new Promise<any>(resolve=>{releaseRevert=resolve});
      const tab=await createTab(transport,'old-edit-thread',payload=>{
        if(payload.method==='thread/revert')return gate.then(result=>rpcReply(payload,result));
        if(payload.method==='thread/turns/list')return rpcReply(payload,{data:[historyTurn(50)],nextCursor:null});
        return historyRpcResult(payload);
      });
      try{
        tab.api.syncTurnSnapshot(historyTurn(0));sendEditedMessage(tab,'history-0','Old conversation edit.');await flushUi();
        await tab.api.openThread('new-edit-thread');tab.document.querySelector('#prompt').value='Draft for the new conversation.';
        releaseRevert({thread:{id:'old-edit-thread',turns:[],canAcceptDirectInput:true}});await flushUi();
        expect(tab.api.state.active.id).toBe('new-edit-thread');expect(tab.calls.some(call=>call.method==='turn/start')).toBe(false);
        expect(tab.document.querySelector('#prompt').value).toBe('Draft for the new conversation.');
      }finally{releaseRevert?.({});tab.dom.window.close()}
    },30000);
  }
});

function startDanglingCommand(tab:any,threadId:string,turnId='dangling-turn'){
  tab.emit({type:'codex/notification',payload:{method:'turn/started',params:{threadId,turn:{id:turnId,status:'inProgress',items:[]}}}});
  tab.emit({type:'codex/notification',payload:{method:'item/started',params:{threadId,turnId,item:{id:'dangling-command',type:'commandExecution',command:'python3 worker.py',status:'inProgress'}}}});
}

describe('terminal turn reconciliation',()=>{
  for(const transport of ['ws','sse']){
    for(const status of ['completed','interrupted','failed'])test(`${transport} trusts Codex ${status} over a stale running rollout and settles omitted tools`,async()=>{
      const tab=await createTab(transport,'stale-rollout-thread',payload=>{
        if(payload.method==='host/thread/live')return rpcReply(payload,{active:true,turn:{id:'dangling-turn',status:'inProgress',items:[]}});
        if(payload.method==='thread/turns/list')return rpcReply(payload,{data:[{id:'dangling-turn',status,items:[],...(status==='failed'?{error:{message:'Worker exited.'}}:{})}],nextCursor:null});
        return historyRpcResult(payload);
      });
      try{
        startDanglingCommand(tab,'stale-rollout-thread');
        tab.emit({type:'codex/notification',payload:{method:'item/reasoning/summaryTextDelta',params:{threadId:'stale-rollout-thread',turnId:'dangling-turn',itemId:'dangling-reasoning',summaryIndex:0,delta:'Thinking before the worker exited.'}}});
        expect(tab.document.querySelector('.command-activity.active')).not.toBeNull();
        await tab.api.syncActiveThread();await flushUi();
        expect(tab.calls.filter(call=>call.method==='host/thread/live')).toHaveLength(0);
        expect(tab.calls.filter(call=>call.method==='thread/turns/list').map(call=>call.params.itemsView)).toEqual(['notLoaded','full']);
        expect(tab.document.querySelector('#sendButton').dataset.turnId).toBe('');
        const turn=tab.document.querySelector('.assistant-turn[data-turn-id="dangling-turn"]');
        expect(turn.dataset.status).toBe(status);expect(turn.querySelector('[data-worked-for-divider]').hidden).toBe(false);
        expect(turn.querySelectorAll('.activity-item.active')).toHaveLength(0);expect(turn.querySelectorAll('.loading-shimmer')).toHaveLength(0);
        expect(tab.api.state.activityItems.get('dangling-turn').get('dangling-command').status).toBe(status);
        if(status==='failed')expect(turn.querySelector('[data-turn-end-note]').textContent).toContain('Worker exited.');
        if(status==='interrupted')expect(turn.querySelector('.command-activity').textContent).toContain('Stopped');
        await tab.api.syncActiveThread();expect(tab.document.querySelector('#sendButton').dataset.turnId).toBe('');
      }finally{tab.dom.window.close()}
    },30000);

    test(`${transport} still streams a matching active CLI turn with a cached prompt after a lightweight status read`,async()=>{
      const tab=await createTab(transport,'real-active-thread',payload=>{
        if(payload.method==='thread/turns/list')return rpcReply(payload,{data:[{id:'dangling-turn',status:'inProgress',items:[]}],nextCursor:null});
        if(payload.method==='host/thread/live')return rpcReply(payload,{active:true,turn:{id:'dangling-turn',status:'inProgress',items:[{id:'dangling-command',type:'commandExecution',command:'python3 worker.py',status:'inProgress',aggregatedOutput:'Live output.'}]}});
        return historyRpcResult(payload);
      });
      try{
        tab.api.syncTurnSnapshot({id:'dangling-turn',status:'inProgress',items:[{id:'known-prompt',type:'userMessage',content:[{type:'text',text:'Run the worker.'}]}]});
        startDanglingCommand(tab,'real-active-thread');await tab.api.syncActiveThread();
        expect(tab.calls.filter(call=>call.method==='thread/turns/list').map(call=>call.params.itemsView)).toEqual(['notLoaded']);
        expect(tab.calls.filter(call=>call.method==='host/thread/live')).toHaveLength(1);
        expect(tab.document.querySelector('#sendButton').dataset.turnId).toBe('dangling-turn');
        expect(tab.document.querySelector('.command-activity.active')).not.toBeNull();
        expect(tab.api.state.activityItems.get('dangling-turn').get('dangling-command').aggregatedOutput).toBe('Live output.');
      }finally{tab.dom.window.close()}
    },30000);

    test(`${transport} rejects live output from an older turn and falls back to the current Codex snapshot`,async()=>{
      const tab=await createTab(transport,'wrong-live-turn',payload=>{
        if(payload.method==='thread/turns/list')return rpcReply(payload,{data:[{id:'dangling-turn',status:payload.params.itemsView==='notLoaded'?'inProgress':'interrupted',items:[]}],nextCursor:null});
        if(payload.method==='host/thread/live')return rpcReply(payload,{active:true,turn:{id:'older-turn',status:'inProgress',items:[{id:'older-message',type:'agentMessage',text:'Stale output from another turn.'}]}});
        return historyRpcResult(payload);
      });
      try{
        startDanglingCommand(tab,'wrong-live-turn');await tab.api.syncActiveThread();
        expect(tab.document.querySelector('#sendButton').dataset.turnId).toBe('');
        expect(tab.document.querySelector('#conversation').textContent).not.toContain('Stale output from another turn.');
        expect(tab.document.querySelector('.command-activity.active')).toBeNull();
      }finally{tab.dom.window.close()}
    },30000);

    test(`${transport} honors a known terminal status even if full item hydration fails`,async()=>{
      const tab=await createTab(transport,'terminal-read-failure',payload=>{
        if(payload.method==='thread/turns/list')return payload.params.itemsView==='notLoaded'?rpcReply(payload,{data:[{id:'dangling-turn',status:'interrupted',items:[]}]}):{type:'rpc/error',id:payload.id,error:'Could not load turn items'};
        return historyRpcResult(payload);
      });
      try{
        startDanglingCommand(tab,'terminal-read-failure');await tab.api.syncActiveThread();
        expect(tab.document.querySelector('#sendButton').dataset.turnId).toBe('');
        expect(tab.document.querySelector('.command-activity.active')).toBeNull();
        expect(tab.document.querySelector('[data-worked-for-divider]').hidden).toBe(false);
      }finally{tab.dom.window.close()}
    },30000);

    test(`${transport} displays stop errors and lets reconciliation clear an already interrupted turn`,async()=>{
      const tab=await createTab(transport,'stop-failure-thread',payload=>{
        if(payload.method==='turn/interrupt')return {type:'rpc/error',id:payload.id,error:'No turn is currently running'};
        if(payload.method==='thread/turns/list')return rpcReply(payload,{data:[{id:'dangling-turn',status:'interrupted',items:[]}],nextCursor:null});
        return historyRpcResult(payload);
      });
      try{
        startDanglingCommand(tab,'stop-failure-thread');
        tab.document.querySelector('#composer').dispatchEvent(new tab.dom.window.Event('submit',{bubbles:true,cancelable:true}));await flushUi();
        expect(tab.document.querySelector('#toast').textContent).toContain('No turn is currently running');
        expect(tab.calls.find(call=>call.method==='turn/interrupt').params).toEqual({threadId:'stop-failure-thread',turnId:'dangling-turn'});
        expect(tab.calls.some(call=>call.method==='thread/resume'||call.method==='turn/start')).toBe(false);
        await tab.api.syncActiveThread();expect(tab.document.querySelector('#sendButton').dataset.turnId).toBe('');
      }finally{tab.dom.window.close()}
    },30000);
  }
});

describe('editing unloaded conversations and interruption attribution',()=>{
  for(const transport of ['ws','sse']){
    test(`${transport} resumes an unloaded thread without history before reverting and sending an edit`,async()=>{
      let releaseResume!:()=>void;
      const gate=new Promise<void>(resolve=>{releaseResume=resolve});
      const tab=await createTab(transport,'unloaded-edit',async payload=>{
        if(payload.method==='thread/resume'){
          await gate;return rpcReply(payload,{thread:{id:'unloaded-edit',cwd:'/tmp/shared-project',canAcceptDirectInput:true,turns:[]}});
        }
        if(payload.method==='thread/revert')return rpcReply(payload,{thread:{id:'unloaded-edit',cwd:'/tmp/shared-project',canAcceptDirectInput:true,turns:[]},turnsBackwardsCursor:'retained-unloaded'});
        if(payload.method==='thread/turns/list')return rpcReply(payload,{data:[historyTurn(0)],nextCursor:null});
        return historyRpcResult(payload);
      });
      try{
        tab.api.syncTurnSnapshot(historyTurn(0));tab.api.syncTurnSnapshot(historyTurn(1));tab.api.state.active.canAcceptDirectInput=null;
        const original=tab.document.querySelector('.user-turn'),{form}=sendEditedMessage(tab,'history-1','Edit after opening a stored conversation.');await flushUi();
        expect(tab.calls.map(call=>call.method)).toEqual(['thread/resume']);
        expect(tab.calls[0].params).toEqual({threadId:'unloaded-edit',excludeTurns:true});
        expect(original.isConnected).toBe(true);expect(tab.api.state.active.turns).toHaveLength(2);expect(form.querySelector('textarea').disabled).toBe(true);
        releaseResume();await flushUi();
        expect(tab.calls.filter(call=>['thread/resume','thread/revert','turn/start'].includes(call.method)).map(call=>call.method)).toEqual(['thread/resume','thread/revert','turn/start']);
        expect(tab.calls.find(call=>call.method==='thread/revert').params.beforeTurnId).toBe('history-1');
        expect(tab.calls.find(call=>call.method==='turn/start').params.input[0].text).toBe('Edit after opening a stored conversation.');
        expect(tab.calls.some(call=>call.params?.includeTurns===true)).toBe(false);
        expect(tab.document.querySelector('#conversation').textContent).toContain('Question 0');
      }finally{releaseResume?.();tab.dom.window.close()}
    },30000);

    test(`${transport} resumes and retries once when a cached loaded thread disappears after a service restart`,async()=>{
      let attempts=0;
      const tab=await createTab(transport,'restart-edit',payload=>{
        if(payload.method==='thread/revert'){
          if(attempts++===0)return {type:'rpc/error',id:payload.id,error:'thread restart-edit not found',code:'thread_not_found'};
          return rpcReply(payload,{thread:{id:'restart-edit',cwd:'/tmp/shared-project',canAcceptDirectInput:true,turns:[]}});
        }
        if(payload.method==='thread/resume')return rpcReply(payload,{thread:{id:'restart-edit',cwd:'/tmp/shared-project',canAcceptDirectInput:true,turns:[]}});
        return historyRpcResult(payload);
      });
      try{
        tab.api.syncTurnSnapshot(historyTurn(0));tab.api.state.active.canAcceptDirectInput=true;
        sendEditedMessage(tab,'history-0','Recover this loaded runtime.');await flushUi();
        expect(tab.calls.filter(call=>['thread/revert','thread/resume','turn/start'].includes(call.method)).map(call=>call.method)).toEqual(['thread/revert','thread/resume','thread/revert','turn/start']);
        expect(tab.calls.filter(call=>call.method==='thread/resume')).toHaveLength(1);
        expect(tab.calls.find(call=>call.method==='thread/resume').params.excludeTurns).toBe(true);
        expect(tab.calls.find(call=>call.method==='turn/start').params.input[0].text).toBe('Recover this loaded runtime.');
      }finally{tab.dom.window.close()}
    },30000);

    test(`${transport} leaves the edit and existing history intact if lightweight resume fails`,async()=>{
      const tab=await createTab(transport,'failed-edit-resume',payload=>{
        expect(payload.method).toBe('thread/resume');return {type:'rpc/error',id:payload.id,error:'Codex request timed out: thread/resume'};
      });
      try{
        tab.api.syncTurnSnapshot(historyTurn(0));tab.api.state.active.canAcceptDirectInput=null;
        const {form}=sendEditedMessage(tab,'history-0','Keep this edited text.');await flushUi();
        expect(tab.calls.map(call=>call.method)).toEqual(['thread/resume']);
        expect(form.isConnected).toBe(true);expect(form.querySelector('textarea').value).toBe('Keep this edited text.');expect(form.querySelector('textarea').disabled).toBe(false);
        expect(tab.document.querySelector('#conversation').textContent).toContain('Answer 0');
        expect(tab.document.querySelector('#toast').textContent).toContain('thread/resume');
      }finally{tab.dom.window.close()}
    },30000);

    test(`${transport} preserves the draft and stops retrying if revert is still missing after resume`,async()=>{
      const tab=await createTab(transport,'deleted-edit',payload=>{
        if(payload.method==='thread/revert')return {type:'rpc/error',id:payload.id,error:'thread not found',code:'thread_not_found'};
        if(payload.method==='thread/resume')return rpcReply(payload,{thread:{id:'deleted-edit',cwd:'/tmp/shared-project',canAcceptDirectInput:true,turns:[]}});
        return historyRpcResult(payload);
      });
      try{
        tab.api.syncTurnSnapshot(historyTurn(0));tab.api.state.active.canAcceptDirectInput=true;
        const {form}=sendEditedMessage(tab,'history-0','Do not discard a failed edit.');await flushUi();
        expect(tab.calls.filter(call=>call.method==='thread/revert')).toHaveLength(2);
        expect(tab.calls.filter(call=>call.method==='thread/resume')).toHaveLength(1);
        expect(tab.calls.some(call=>call.method==='turn/start')).toBe(false);
        expect(form.querySelector('textarea').value).toBe('Do not discard a failed edit.');expect(form.querySelector('textarea').disabled).toBe(false);
        expect(tab.document.querySelector('#conversation').textContent).toContain('Answer 0');
      }finally{tab.dom.window.close()}
    },30000);

    test(`${transport} never reverts after switching conversations while resume is pending`,async()=>{
      let releaseResume!:()=>void;
      const gate=new Promise<void>(resolve=>{releaseResume=resolve});
      const tab=await createTab(transport,'resuming-edit',async payload=>{
        if(payload.method==='thread/resume'){await gate;return rpcReply(payload,{thread:{id:'resuming-edit',cwd:'/tmp/shared-project',canAcceptDirectInput:true,turns:[]}})}
        if(payload.method==='thread/turns/list')return rpcReply(payload,{data:[historyTurn(10)],nextCursor:null});
        return historyRpcResult(payload);
      });
      try{
        tab.api.syncTurnSnapshot(historyTurn(0));tab.api.state.active.canAcceptDirectInput=null;
        sendEditedMessage(tab,'history-0','Old thread draft.');await flushUi();
        await tab.api.openThread('new-conversation');tab.document.querySelector('#prompt').value='New thread draft.';
        releaseResume();await flushUi();
        expect(tab.api.state.active.id).toBe('new-conversation');expect(tab.calls.some(call=>call.method==='thread/revert'||call.method==='turn/start')).toBe(false);
        expect(tab.document.querySelector('#prompt').value).toBe('New thread draft.');
      }finally{releaseResume?.();tab.dom.window.close()}
    },30000);

    test(`${transport} does not attribute a restored interruption to the user`,async()=>{
      const tab=await createTab(transport,'restored-interruption');
      try{
        tab.api.syncTurnSnapshot({...historyTurn(0),status:'interrupted'});
        const note=tab.document.querySelector('[data-turn-end-note]');
        expect(note.hidden).toBe(false);expect(note.textContent).toBe('Turn interrupted');expect(note.textContent).not.toContain('by user');
        expect(tab.document.querySelector('[data-worked-for-divider]').hidden).toBe(false);
      }finally{tab.dom.window.close()}
    },30000);

    test(`${transport} attributes a confirmed stop to the user, including when completion arrives before the acknowledgment`,async()=>{
      let releaseStop!:()=>void;
      const gate=new Promise<void>(resolve=>{releaseStop=resolve});
      const tab=await createTab(transport,'confirmed-stop',async payload=>{
        if(payload.method==='turn/interrupt')await gate;
        if(payload.method==='thread/turns/list')return rpcReply(payload,{data:[{id:'dangling-turn',status:'interrupted',items:[]}],nextCursor:null});
        return historyRpcResult(payload);
      });
      try{
        startDanglingCommand(tab,'confirmed-stop');
        tab.document.querySelector('#composer').dispatchEvent(new tab.dom.window.Event('submit',{bubbles:true,cancelable:true}));await flushUi();
        tab.emit({type:'codex/notification',payload:{method:'turn/completed',params:{threadId:'confirmed-stop',turn:{id:'dangling-turn',status:'interrupted',items:[]}}}});
        expect(tab.document.querySelector('[data-turn-end-note]').textContent).toBe('Turn interrupted');
        releaseStop();await flushUi();
        expect(tab.document.querySelector('[data-turn-end-note]').textContent).toBe('Turn interrupted by user');
        await tab.api.openThread('confirmed-stop');await flushUi();
        expect(tab.document.querySelector('[data-turn-end-note]').textContent).toBe('Turn interrupted');
      }finally{releaseStop?.();tab.dom.window.close()}
    },30000);
  }
});

function approvalRequest(id=801,threadId='approval-thread',command='echo APPROVAL_RESUMED'){
  return {id,method:'item/commandExecution/requestApproval',params:{threadId,turnId:'approval-turn',itemId:'approval-command',command,availableDecisions:['accept','decline']}};
}
function approvalHistory(){
  return {id:'approval-turn',status:'inProgress',items:[
    {id:'approval-prompt',type:'userMessage',content:[{type:'text',text:'Run the command.'}]},
    {id:'approval-output',type:'agentMessage',phase:'commentary',text:'History before the approval.'},
    {id:'approval-command',type:'commandExecution',command:'echo APPROVAL_RESUMED',status:'inProgress'},
  ]};
}
function emitApproval(tab:any,request:any){tab.emit({type:'codex/request',payload:request})}

describe('load all conversation history',()=>{
  for(const transport of ['ws','sse']){
    test(`${transport} loads every remaining page in order without replacing output or moving the reading position`,async()=>{
      let releaseFirst!:(result:any)=>void,releaseLast!:(result:any)=>void;
      const firstGate=new Promise<any>(resolve=>{releaseFirst=resolve}),lastGate=new Promise<any>(resolve=>{releaseLast=resolve});
      const tab=await createTab(transport,'load-all-thread',payload=>{
        if(payload.method!=='thread/turns/list')return historyRpcResult(payload);
        if(!payload.params.cursor)return rpcReply(payload,{data:historyPage(4,6),nextCursor:'older-4'});
        return (payload.params.cursor==='older-4'?firstGate:lastGate).then(result=>rpcReply(payload,result));
      });
      try{
        await tab.api.openThread('load-all-thread');await flushUi();
        const root=tab.document.querySelector('#conversation'),original=tab.document.querySelector('.assistant-turn[data-turn-id="history-5"]');
        root.scrollTop=180;root.getBoundingClientRect=()=>({top:0});
        const anchor=tab.document.querySelector('.conversation-turn[data-turn-id="history-4"]');
        anchor.getBoundingClientRect=()=>({top:20+(4-Number(tab.api.state.active.turns[0].id.split('-')[1]))*200,bottom:60});
        const all=tab.document.querySelector('.load-all');expect(all.textContent).toBe('Load all');all.click();all.click();await flushUi();
        expect(tab.api.state.followConversationOutput).toBe(false);
        expect(tab.calls.filter(call=>call.method==='thread/turns/list').map(call=>call.params.cursor)).toEqual([undefined,'older-4']);
        expect(root.querySelector('.conversation-history-control').textContent).toContain('2 turns loaded');
        releaseFirst({data:[historyTurn(4),...historyPage(2,4)],nextCursor:'older-2'});await flushUi();
        expect(root.querySelector('.conversation-history-control').textContent).toContain('4 turns loaded');
        expect(tab.calls.filter(call=>call.method==='thread/turns/list').map(call=>call.params.cursor)).toEqual([undefined,'older-4','older-2']);
        expect(original.isConnected).toBe(true);
        releaseLast({data:historyPage(0,2),nextCursor:null});await flushUi();
        expect(tab.api.state.active.turns.map((turn:any)=>turn.id)).toEqual(Array.from({length:6},(_,i)=>`history-${i}`));
        expect(tab.document.querySelectorAll('.user-turn')).toHaveLength(6);expect(original.isConnected).toBe(true);
        expect(root.scrollTop).toBe(980);expect(root.querySelector('.conversation-history-control')).toBeNull();
        expect(tab.document.querySelector('#toast').textContent).toBe('All messages loaded (6 turns)');
        expect(tab.api.state.history.loadingAll).toBe(false);
        expect(tab.calls.filter(call=>call.method==='thread/turns/list').every(call=>call.params.limit===50)).toBe(true);
      }finally{releaseFirst?.({data:[]});releaseLast?.({data:[]});await flushUi();tab.dom.window.close()}
    },30000);

    test(`${transport} can stop after the current page and resume from the remaining cursor`,async()=>{
      let releasePage!:(result:any)=>void;
      const pageGate=new Promise<any>(resolve=>{releasePage=resolve});
      const tab=await createTab(transport,'stop-loading-thread',payload=>{
        if(payload.method!=='thread/turns/list')return historyRpcResult(payload);
        if(!payload.params.cursor)return rpcReply(payload,{data:historyPage(5,6),nextCursor:'older-5'});
        if(payload.params.cursor==='older-5')return pageGate.then(result=>rpcReply(payload,result));
        return rpcReply(payload,{data:historyPage(0,3),nextCursor:null});
      });
      try{
        await tab.api.openThread('stop-loading-thread');tab.document.querySelector('.load-all').click();await flushUi();
        tab.document.querySelector('.stop-loading-history').click();
        expect(tab.document.querySelector('.load-all').disabled).toBe(true);
        releasePage({data:historyPage(3,5),nextCursor:'older-3'});await flushUi();
        expect(tab.api.state.active.turns).toHaveLength(3);expect(tab.api.state.history.loadingAll).toBe(false);
        expect(tab.calls.some(call=>call.params?.cursor==='older-3')).toBe(false);
        expect(tab.document.querySelector('.load-all').disabled).toBe(false);
        tab.document.querySelector('.load-all').click();await flushUi();
        expect(tab.api.state.active.turns).toHaveLength(6);expect(tab.api.state.active.turns[0].id).toBe('history-0');
        expect(tab.calls.filter(call=>call.method==='thread/turns/list').map(call=>call.params.cursor)).toEqual([undefined,'older-5','older-3']);
        expect(tab.document.querySelector('.conversation-history-control')).toBeNull();
      }finally{releasePage?.({data:[]});await flushUi();tab.dom.window.close()}
    },30000);

    test(`${transport} stops on a failed page, keeps loaded content, and retries from the failed cursor`,async()=>{
      let failures=0;
      const tab=await createTab(transport,'all-history-error',payload=>{
        if(payload.method!=='thread/turns/list')return historyRpcResult(payload);
        if(!payload.params.cursor)return rpcReply(payload,{data:historyPage(4,6),nextCursor:'older-4'});
        if(payload.params.cursor==='older-4')return rpcReply(payload,{data:historyPage(2,4),nextCursor:'older-2'});
        if(failures++===0)return {type:'rpc/error',id:payload.id,error:'History request failed'};
        return rpcReply(payload,{data:historyPage(0,2),nextCursor:null});
      });
      try{
        await tab.api.openThread('all-history-error');const original=tab.document.querySelector('.assistant-turn');
        tab.document.querySelector('.load-all').click();await flushUi();
        expect(tab.api.state.active.turns).toHaveLength(4);expect(original.isConnected).toBe(true);
        expect(tab.api.state.history.cursor).toBe('older-2');expect(tab.api.state.history.loadingAll).toBe(false);
        expect(tab.document.querySelector('.conversation-history-control').textContent).toContain('Could not load earlier messages');
        expect(tab.document.querySelector('.load-all').disabled).toBe(false);
        tab.document.querySelector('.load-all').click();await flushUi();
        expect(tab.api.state.active.turns).toHaveLength(6);expect(original.isConnected).toBe(true);
        expect(tab.calls.filter(call=>call.method==='thread/turns/list').map(call=>call.params.cursor)).toEqual([undefined,'older-4','older-2','older-2']);
        expect(tab.document.querySelector('.conversation-history-control')).toBeNull();
      }finally{tab.dom.window.close()}
    },30000);

    for(const destination of ['another conversation','a new chat'])test(`${transport} stops loading after switching to ${destination}`,async()=>{
      let releasePage!:(result:any)=>void;
      const pageGate=new Promise<any>(resolve=>{releasePage=resolve});
      const tab=await createTab(transport,'old-history-thread',payload=>{
        if(payload.method!=='thread/turns/list')return historyRpcResult(payload);
        if(payload.params.threadId!=='old-history-thread')return rpcReply(payload,{data:historyPage(100,101),nextCursor:null});
        if(!payload.params.cursor)return rpcReply(payload,{data:historyPage(4,6),nextCursor:'older-4'});
        return pageGate.then(result=>rpcReply(payload,result));
      });
      try{
        await tab.api.openThread('old-history-thread');tab.document.querySelector('.load-all').click();await flushUi();
        const oldHistory=tab.api.state.history;
        if(destination==='another conversation')await tab.api.openThread('new-history-thread');else tab.api.startNewTask();
        releasePage({data:historyPage(2,4),nextCursor:'older-2'});await flushUi();
        expect(oldHistory.loadingAll).toBe(false);expect(tab.calls.some(call=>call.params?.cursor==='older-2')).toBe(false);
        expect(tab.document.querySelector('#conversation').textContent).not.toContain('Question 2');
        expect(tab.document.querySelector('.stop-loading-history')).toBeNull();
        expect(tab.document.querySelector('#toast').textContent).not.toContain('All messages loaded');
        if(destination==='another conversation')expect(tab.api.state.active.turns.map((turn:any)=>turn.id)).toEqual(['history-100']);
        else expect(tab.api.state.active).toBeNull();
      }finally{releasePage?.({data:[]});await flushUi();tab.dom.window.close()}
    },30000);

    test(`${transport} stops if a history cursor repeats instead of requesting pages forever`,async()=>{
      const tab=await createTab(transport,'repeated-history-cursor',payload=>{
        if(payload.method!=='thread/turns/list')return historyRpcResult(payload);
        return rpcReply(payload,{data:payload.params.cursor?historyPage(2,4):historyPage(4,6),nextCursor:'same-cursor'});
      });
      try{
        await tab.api.openThread('repeated-history-cursor');tab.document.querySelector('.load-all').click();await flushUi();
        expect(tab.calls.filter(call=>call.method==='thread/turns/list')).toHaveLength(2);
        expect(tab.api.state.active.turns).toHaveLength(4);expect(tab.api.state.history.loadingAll).toBe(false);
        expect(tab.document.querySelector('.conversation-history-control').textContent).toContain('Could not load earlier messages');
        expect(tab.document.querySelector('.load-all').disabled).toBe(false);
      }finally{tab.dom.window.close()}
    },30000);
  }
});

describe('cross-profile continuation',()=>{
  for(const transport of ['ws','sse'])test(`${transport} enables copying only idle chats and preserves a draft while offering the completed copy`,async()=>{
    const tab=await createTab(transport,'copy-source',payload=>{
      if(payload.method==='thread/list')return rpcReply(payload,{data:[{id:'copy-source',name:'Copy source',cwd:'/tmp/shared-project',activity:'idle'}]});
      return historyRpcResult(payload);
    });
    try{
      tab.api.state.connected=true;await tab.api.loadInitial();
      const originalFetch=tab.dom.window.fetch,requests:any[]=[];
      tab.dom.window.fetch=async(url:string,options:any)=>{
        if(url.startsWith('/api/profiles'))return Response.json({data:[{profile:null,modelProvider:'openai'},{profile:'relay',modelProvider:'relay'}]});
        if(url.startsWith('/api/thread/copy-profile')){requests.push(JSON.parse(options.body));return Response.json({profile:'relay',thread:{id:'copied-thread'}})}
        return originalFetch(url,options);
      };
      const dialog=tab.document.querySelector('#profileCopyDialog');dialog.showModal=()=>dialog.setAttribute('open','');
      tab.document.querySelector('.thread-item[data-id="copy-source"] .thread-more').click();
      const action=tab.document.querySelector('#copyProfileAction');expect(action.disabled).toBe(false);
      tab.emit({type:'codex/notification',payload:{method:'thread/status/changed',params:{threadId:'copy-source',status:{type:'active',activeFlags:[]}}}});
      expect(action.disabled).toBe(true);
      tab.emit({type:'codex/notification',payload:{method:'thread/status/changed',params:{threadId:'copy-source',status:{type:'idle'}}}});
      expect(action.disabled).toBe(false);action.click();await flushUi();
      const prompt=tab.document.querySelector('#prompt');prompt.value='Preserve this unsent draft';
      dialog.querySelector('form').dispatchEvent(new tab.dom.window.Event('submit',{bubbles:true,cancelable:true}));await flushUi();
      expect(requests).toHaveLength(1);expect(requests[0]).toMatchObject({threadId:'copy-source',targetProfile:'relay'});
      expect(dialog.querySelector('[data-copy-target]').getAttribute('href')).toBe('/?profile=relay&thread=copied-thread');
      expect(prompt.value).toBe('Preserve this unsent draft');expect(tab.api.state.active.id).toBe('copy-source');
    }finally{tab.dom.window.close()}
  },30000);
});

describe('approval recovery after refresh',()=>{
  for(const transport of ['ws','sse']){
    test(`${transport} keeps replayed approvals before startup restores the conversation and submits the original request`,async()=>{
      let releaseStartup!:()=>void,toolWaiting=true;
      const startupGate=new Promise<void>(resolve=>{releaseStartup=resolve});
      const request=approvalRequest(),responses:any[]=[];
      const handleRpc=async(payload:any)=>{
        if(payload.type==='codex/response'){responses.push(payload);toolWaiting=false;return {type:'ack'}}
        if(payload.method==='model/list'){await startupGate;return rpcReply(payload,{data:[]})}
        if(payload.method==='thread/list')return rpcReply(payload,{data:[{id:'approval-thread',name:'Waiting approval',cwd:'/tmp/shared-project'}],nextCursor:null});
        if(payload.method==='thread/turns/list')return rpcReply(payload,{data:[approvalHistory()],nextCursor:null});
        return historyRpcResult(payload);
      };
      const original=await createTab(transport,'approval-thread',handleRpc);
      emitApproval(original,request);expect(original.document.querySelectorAll('.approval-card')).toHaveLength(1);
      await flushUi();original.dom.window.close();
      const tab=await createTab(transport,'approval-thread',handleRpc);
      try{
        tab.api.startNewTask();tab.dom.window.localStorage.setItem('codex-webui-active-thread','approval-thread');
        tab.emit({type:'bridge/status',status:'connected'});
        emitApproval(tab,request);emitApproval(tab,request);await flushUi();
        expect(tab.api.state.active).toBeNull();expect(tab.api.state.pendingServerRequests.size).toBe(1);
        expect(tab.document.querySelectorAll('.approval-card')).toHaveLength(0);expect(toolWaiting).toBe(true);expect(responses).toHaveLength(0);
        releaseStartup();await flushUi();
        expect(tab.api.state.active.id).toBe('approval-thread');expect(tab.document.querySelectorAll('.approval-card')).toHaveLength(1);
        expect(tab.document.querySelector('#conversation').textContent).toContain('History before the approval.');
        expect(tab.document.querySelector('.waiting-approval')).not.toBeNull();
        const form=tab.document.querySelector('.approval-actions');
        form.dispatchEvent(new tab.dom.window.Event('submit',{bubbles:true,cancelable:true}));
        form.dispatchEvent(new tab.dom.window.Event('submit',{bubbles:true,cancelable:true}));await flushUi();
        expect(responses).toHaveLength(1);expect(responses[0].requestId).toBe(request.id);expect(responses[0].result).toEqual({decision:'accept'});
        expect(toolWaiting).toBe(false);expect(tab.api.state.pendingServerRequests.size).toBe(0);expect(tab.document.querySelectorAll('.approval-card')).toHaveLength(0);
      }finally{releaseStartup?.();await flushUi();tab.dom.window.close()}
    },30000);

    test(`${transport} displays an approval while history is loading and preserves its card when the page arrives`,async()=>{
      let releasePage!:(result:any)=>void;
      const pageGate=new Promise<any>(resolve=>{releasePage=resolve});
      const tab=await createTab(transport,'approval-thread',payload=>payload.method==='thread/turns/list'?pageGate.then(result=>rpcReply(payload,result)):historyRpcResult(payload));
      try{
        const opening=tab.api.openThread('approval-thread');await flushUi();
        expect(tab.api.state.history.initialized).toBe(false);
        emitApproval(tab,approvalRequest());
        const card=tab.document.querySelector('.approval-card');expect(card).not.toBeNull();
        // Rendering a card must not create a placeholder turn that hides the
        // actual history when the initial page is finally inserted.
        expect(tab.api.state.turns.size).toBe(0);
        releasePage({data:[approvalHistory()],nextCursor:null});await opening;await flushUi();
        expect(card.isConnected).toBe(true);expect(tab.document.querySelectorAll('.approval-card')).toHaveLength(1);
        expect(tab.document.querySelector('#conversation').textContent).toContain('History before the approval.');
        expect(tab.document.querySelector('.command-activity')).not.toBeNull();expect(tab.document.querySelector('.waiting-approval')).not.toBeNull();
      }finally{releasePage?.({data:[]});tab.dom.window.close()}
    },30000);

    test(`${transport} removes a replayed request resolved by another tab before this conversation is restored`,async()=>{
      const tab=await createTab(transport,'approval-thread',payload=>payload.method==='thread/turns/list'?rpcReply(payload,{data:[approvalHistory()],nextCursor:null}):historyRpcResult(payload));
      try{
        tab.api.startNewTask();emitApproval(tab,approvalRequest());
        expect(tab.api.state.pendingServerRequests.size).toBe(1);
        tab.emit({type:'codex/notification',payload:{method:'serverRequest/resolved',params:{threadId:'approval-thread',requestId:801}}});
        await tab.api.openThread('approval-thread');await flushUi();
        expect(tab.api.state.pendingServerRequests.size).toBe(0);expect(tab.document.querySelectorAll('.approval-card')).toHaveLength(0);
        expect(tab.calls.some(call=>call.type==='codex/response'||call.type==='codex/error')).toBe(false);
      }finally{await flushUi();tab.dom.window.close()}
    },30000);

    test(`${transport} restores only the open conversation's approvals and retains other pending requests when switching`,async()=>{
      const tab=await createTab(transport,'thread-a',historyRpcResult);
      try{
        emitApproval(tab,approvalRequest(801,'thread-a','echo thread-a'));
        emitApproval(tab,approvalRequest(802,'thread-b','echo thread-b'));
        expect(tab.api.state.pendingServerRequests.size).toBe(2);expect(tab.document.querySelector('.approval-card').textContent).toContain('echo thread-a');
        await tab.api.openThread('thread-b');await flushUi();
        expect(tab.document.querySelectorAll('.approval-card')).toHaveLength(1);expect(tab.document.querySelector('.approval-card').textContent).toContain('echo thread-b');
        await tab.api.openThread('thread-a');await flushUi();
        expect(tab.document.querySelectorAll('.approval-card')).toHaveLength(1);expect(tab.document.querySelector('.approval-card').textContent).toContain('echo thread-a');
        tab.emit({type:'codex/notification',payload:{method:'serverRequest/resolved',params:{threadId:'thread-b',requestId:802}}});
        await tab.api.openThread('thread-b');await flushUi();expect(tab.document.querySelectorAll('.approval-card')).toHaveLength(0);
        expect(tab.api.state.pendingServerRequests.size).toBe(1);expect(tab.calls.some(call=>call.type==='codex/response')).toBe(false);
      }finally{tab.dom.window.close()}
    },30000);

    test(`${transport} discards stale approvals on reconnect but keeps requests replayed between connecting and connected`,async()=>{
      const tab=await createTab(transport,'approval-thread',historyRpcResult);
      try{
        tab.emit({type:'bridge/status',status:'connecting'});emitApproval(tab,approvalRequest());
        tab.emit({type:'bridge/status',status:'connected'});await flushUi();
        expect(tab.document.querySelectorAll('.approval-card')).toHaveLength(1);
        if(transport==='ws')tab.api.state.ws.onerror();else tab.api.state.events.onerror();
        tab.emit({type:'bridge/status',status:'connecting'});
        expect(tab.api.state.pendingServerRequests.size).toBe(0);expect(tab.document.querySelectorAll('.approval-card')).toHaveLength(0);
        emitApproval(tab,approvalRequest(802,'approval-thread','echo replayed-new-request'));
        tab.emit({type:'bridge/status',status:'connected'});await flushUi();
        expect(tab.document.querySelectorAll('.approval-card')).toHaveLength(1);expect(tab.document.querySelector('.approval-card').textContent).toContain('echo replayed-new-request');
        expect([...tab.api.state.pendingServerRequests.keys()]).toEqual([802]);
        tab.emit({type:'bridge/status',status:'disconnected'});
        expect(tab.document.querySelectorAll('.approval-card')).toHaveLength(0);expect(tab.api.state.pendingServerRequests.size).toBe(0);
        expect(tab.calls.some(call=>call.type==='codex/response'||call.type==='codex/error')).toBe(false);
      }finally{await flushUi();tab.dom.window.close()}
    },30000);

    test(`${transport} keeps approval actionable even when loading conversation history fails`,async()=>{
      const tab=await createTab(transport,'approval-thread',payload=>{
        if(payload.type==='codex/response')return {type:'ack'};
        if(payload.method==='thread/turns/list')return {type:'rpc/error',id:payload.id,error:'History read failed'};
        return historyRpcResult(payload);
      });
      try{
        tab.api.startNewTask();emitApproval(tab,approvalRequest());await tab.api.openThread('approval-thread');await flushUi();
        expect(tab.document.querySelector('.conversation-history-control').textContent).toContain('Could not load conversation history');
        expect(tab.document.querySelector('.approval-card')).not.toBeNull();
        tab.document.querySelector('.approval-primary').click();await flushUi();
        expect(tab.calls.filter(call=>call.type==='codex/response')).toHaveLength(1);expect(tab.document.querySelectorAll('.approval-card')).toHaveLength(0);
      }finally{await flushUi();tab.dom.window.close()}
    },30000);

    test(`${transport} resolves a late approval without restarting a settled command or automatic scrolling`,async()=>{
      const tab=await createTab(transport,'approval-thread',historyRpcResult);
      try{
        tab.api.syncTurnSnapshot(approvalHistory());emitApproval(tab,approvalRequest());
        tab.api.state.followConversationOutput=false;
        const root=tab.document.querySelector('#conversation');root.scrollTop=180;
        tab.api.syncTurnSnapshot({...approvalHistory(),status:'completed',items:approvalHistory().items.map(item=>({...item,status:'completed'}))});
        tab.emit({type:'codex/notification',payload:{method:'serverRequest/resolved',params:{threadId:'approval-thread',requestId:801}}});
        const row=tab.document.querySelector('.command-activity');
        expect(row.classList.contains('active')).toBe(false);expect(row.querySelector('.loading-shimmer')).toBeNull();
        expect(tab.document.querySelector('.waiting-approval')).toBeNull();expect(tab.document.querySelectorAll('.approval-card')).toHaveLength(0);
        expect(tab.api.state.followConversationOutput).toBe(false);expect(root.scrollTop).toBe(180);
      }finally{tab.dom.window.close()}
    },30000);
  }

  test('SSE preserves the approval and re-enables its buttons after submission fails',async()=>{
    let attempts=0;
    const tab=await createTab('sse','approval-thread',payload=>{
      if(payload.type==='codex/response')return attempts++===0?{type:'rpc/error',error:'Approval delivery failed'}:{type:'ack'};
      return historyRpcResult(payload);
    });
    try{
      emitApproval(tab,approvalRequest());const card=tab.document.querySelector('.approval-card');
      card.querySelector('.approval-primary').click();await flushUi();
      expect(card.isConnected).toBe(true);expect(card.querySelector('.approval-primary').disabled).toBe(false);
      expect(tab.document.querySelector('#toast').textContent).toContain('Approval delivery failed');expect(tab.api.state.pendingServerRequests.size).toBe(1);
      card.querySelector('.approval-primary').click();await flushUi();
      expect(card.isConnected).toBe(false);expect(tab.api.state.pendingServerRequests.size).toBe(0);expect(attempts).toBe(2);
    }finally{tab.dom.window.close()}
  },30000);

  test('SSE ignores an old response acknowledgment after a new connection reuses a request ID',async()=>{
    let releaseReply!:()=>void;
    const gate=new Promise<void>(resolve=>{releaseReply=resolve});
    const tab=await createTab('sse','approval-thread',async payload=>{
      if(payload.type==='codex/response'){await gate;return {type:'ack'}}
      return historyRpcResult(payload);
    });
    try{
      tab.emit({type:'bridge/status',status:'connecting'});emitApproval(tab,approvalRequest());
      tab.document.querySelector('.approval-primary').click();await flushUi();
      tab.api.state.events.onerror();tab.emit({type:'bridge/status',status:'connecting'});
      emitApproval(tab,approvalRequest(801,'approval-thread','echo new-approval-after-restart'));
      const replacement=tab.document.querySelector('.approval-card');releaseReply();await flushUi();
      expect(replacement.isConnected).toBe(true);expect(replacement.textContent).toContain('echo new-approval-after-restart');
      expect(tab.api.state.pendingServerRequests.size).toBe(1);expect(replacement.querySelector('.approval-primary').disabled).toBe(false);
    }finally{releaseReply?.();await flushUi();tab.dom.window.close()}
  },30000);
});
