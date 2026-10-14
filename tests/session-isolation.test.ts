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

async function createTab(transport:string,threadId:string){
  const dom=new JSDOM(html,{url:'http://codex-webui.test/',runScripts:'outside-only'});
  const window=dom.window as any,calls:any[]=[];
  let socket:any,events:any;
  const rpcResult=(payload:any)=>{
    calls.push(payload);
    expect(['turn/start','turn/steer','turn/interrupt','thread/resume','thread/queue/start']).not.toContain(payload.method);
    return {type:'rpc/result',id:payload.id,result:{data:[],nextCursor:null,active:false,thread:{id:payload.params.threadId,turns:[]}}};
  };
  class MockWebSocket{
    static CONNECTING=0;static OPEN=1;static CLOSING=2;static CLOSED=3;
    readyState=1;onmessage:any;
    constructor(){if(transport==='sse')throw new Error('Use mocked SSE');socket=this}
    send(raw:string){const result=rpcResult(JSON.parse(raw));queueMicrotask(()=>this.onmessage({data:JSON.stringify(result)}))}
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
    if(url.pathname==='/api/rpc')return Response.json(rpcResult(JSON.parse(options.body)));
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
