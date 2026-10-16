import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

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

async function createTab(transport:string,threadId:string,handleRpc?:(payload:any)=>any){
  const dom=new JSDOM(html,{url:'http://codex-webui.test/',runScripts:'outside-only'});
  const window=dom.window as any,calls:any[]=[];
  let socket:any,events:any;
  const rpcResult=async(payload:any)=>{
    calls.push(payload);
    if(handleRpc)return handleRpc(payload);
    expect(['turn/start','turn/steer','turn/interrupt','thread/resume','thread/queue/start']).not.toContain(payload.method);
    return {type:'rpc/result',id:payload.id,result:{data:[],nextCursor:null,active:false,thread:{id:payload.params.threadId,turns:[]}}};
  };
  class MockWebSocket{
    static CONNECTING=0;static OPEN=1;static CLOSING=2;static CLOSED=3;
    readyState=1;onmessage:any;
    constructor(){if(transport==='sse')throw new Error('Use mocked SSE');socket=this}
    send(raw:string){void rpcResult(JSON.parse(raw)).then(result=>this.onmessage({data:JSON.stringify(result)}))}
    close(){this.readyState=3}
  }
  window.WebSocket=MockWebSocket;
  window.EventSource=class{constructor(){events=this}close(){}};
  window.matchMedia=(media:string)=>({matches:false,media,addEventListener(){},removeEventListener(){}});
  window.CSS={escape:(value:string)=>value.replace(/[^\w-]/g,'_')};
  window.requestAnimationFrame=()=>0;
  // Prevent background polling and toast timers from making network calls.
  window.setTimeout=()=>1;window.clearTimeout=()=>{};
  window.fetch=async(resource:string,options:any={})=>{
    const url=new URL(resource,window.location.href);
    if(url.pathname==='/api/rpc')return Response.json(await rpcResult(JSON.parse(options.body)));
    if(url.pathname==='/api/config')return Response.json({home:'/tmp',defaultCwd:'/tmp/shared-project'});
    return Response.json({});
  };
  window.localStorage.setItem('codex-webui-locale','en');
  window.eval(source);
  for(let i=0;i<5;i++)await Promise.resolve();
  const api=window.__codexWebuiDebug;
  expect(api.state.transport).toBe(transport);
  api.startNewTask();api.state.active={id:threadId,name:threadId,cwd:'/tmp/shared-project',turns:[]};api.renderHeader();
  return {dom,api,calls,document:window.document,emit(message:any){(transport==='ws'?socket:events).onmessage({data:JSON.stringify(message)})}};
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
        expect(api.state.active.turns.map((turn:any)=>turn.id)).toEqual(['history-turn','late-history-turn']);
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
      });
      try{
        const {api,document}=tab;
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
        expect(api.state.active.turns.some((turn:any)=>turn.id==='history-turn')).toBe(true);
        expect(document.querySelector('#conversation').textContent).toContain('Previously loaded history.');
        expect(document.querySelector('#conversation').textContent).toContain('Continue through recovery.');
      }finally{tab.dom.window.close()}
    },30000);
  }
});
