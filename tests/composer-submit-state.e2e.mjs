import { createServer } from 'node:net';
import { chromium } from 'playwright';
import { artifact, launchOptions } from './browser-runtime.mjs';

const root=new URL('..',import.meta.url).pathname;
async function freePort(){return await new Promise((resolve,reject)=>{const probe=createServer();probe.once('error',reject);probe.listen(0,'127.0.0.1',()=>{const address=probe.address();if(!address||typeof address==='string')return reject(new Error('Could not allocate composer test port'));probe.close(error=>error?reject(error):resolve(address.port))})})}
async function waitFor(check,timeout=20_000){const started=Date.now();while(Date.now()-started<timeout){try{if(await check())return}catch{}await Bun.sleep(50)}throw new Error('Timed out waiting for composer test server')}

const port=await freePort(),base=`http://127.0.0.1:${port}`;
const server=Bun.spawn(['bun','run','server.ts'],{cwd:root,env:{...process.env,HOST:'127.0.0.1',PORT:String(port)},stdout:'ignore',stderr:'ignore'});
let browser;
try{
  await waitFor(async()=>(await fetch(`${base}/api/health`)).ok);
  browser=await chromium.launch(launchOptions());
  const context=await browser.newContext({viewport:{width:1018,height:760},colorScheme:'dark'});
  await context.addInitScript(()=>{if(window===window.top)localStorage.setItem('codex-webui-locale','en')});
  const page=await context.newPage(),errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  await page.goto(base,{waitUntil:'networkidle'});
  await page.waitForFunction(()=>globalThis.__codexWebuiDebug?.syncTurnSnapshot);
  await page.evaluate(()=>{
    const api=globalThis.__codexWebuiDebug;
    api.state.active={id:'composer-thread',name:'Composer thread',cwd:api.state.config.defaultCwd,turns:[]};
    api.syncTurnSnapshot({id:'composer-turn',status:'inProgress',itemsView:'full',items:[{id:'opening-response',type:'agentMessage',phase:'final_answer',text:'Initial output.'}]});
    api.notify('turn/started',{threadId:'other-thread',turn:{id:'other-turn',status:'inProgress',itemsView:'full',items:[]}});
    window.__composerRpcCalls=[];
    window.__composerRespondCalls=[];
    window.__composerQueue=[];
    window.__composerOriginalFetch=window.fetch;
    api.state.transport='sse';
    window.fetch=async(resource,options={})=>{
      const url=new URL(typeof resource==='string'?resource:resource.url,location.href);
      if(url.pathname==='/api/rpc'){
        const payload=JSON.parse(options.body||'{}');
        window.__composerRpcCalls.push(payload);
        if(window.__composerConflictMode&&payload.method==='turn/steer')return new Response(JSON.stringify({type:'rpc/error',id:payload.id,error:'thread external-thread not found',code:'thread_not_found'}),{status:200,headers:{'content-type':'application/json'}});
        if(window.__composerConflictMode&&payload.method==='thread/resume')return new Response(JSON.stringify({type:'rpc/error',id:payload.id,error:'thread external-thread already has an active writer',code:'thread_active_writer'}),{status:200,headers:{'content-type':'application/json'}});
        let result={};
        if(payload.method==='thread/queue/add'){
          const queuedSubmission={id:`queued-${window.__composerQueue.length+1}`,input:payload.params.input,clientUserMessageId:payload.params.clientUserMessageId};
          window.__composerQueue.push(queuedSubmission);result={queuedSubmission};
        }else if(payload.method==='thread/queue/list')result={data:[...window.__composerQueue],nextCursor:null};
        else if(payload.method==='thread/queue/start'){
          if(window.__queueNeedsResume&&!window.__queueResumeDone)return new Response(JSON.stringify({type:'rpc/error',id:payload.id,error:'resume the thread before starting a queued message',code:'codex_error'}),{status:200,headers:{'content-type':'application/json'}});
          const index=window.__composerQueue.findIndex(item=>item.id===payload.params.queuedSubmissionId),submission=window.__composerQueue.splice(index,1)[0];
          result={turn:{id:'queued-turn',status:'inProgress',itemsView:'full',items:[{id:'queued-user',type:'userMessage',clientId:submission.clientUserMessageId,content:submission.input}]}};
        }else if(payload.method==='thread/resume'){window.__queueResumeDone=true;result={thread:{id:payload.params.threadId}}}
        else if(payload.method==='turn/steer')result={turnId:payload.params.expectedTurnId};
        else result={turnId:payload.params?.expectedTurnId||payload.params?.turnId||'ok'};
        return new Response(JSON.stringify({type:'rpc/result',id:payload.id,result}),{status:200,headers:{'content-type':'application/json'}});
      }
      if(url.pathname==='/api/codex/respond'){
        window.__composerRespondCalls.push(JSON.parse(options.body||'{}'));
        return new Response(JSON.stringify({type:'ack'}),{status:200,headers:{'content-type':'application/json'}});
      }
      return window.__composerOriginalFetch(resource,options);
    };
  });

  const stop=await page.evaluate(()=>{const button=document.querySelector('#sendButton'),svg=button?.querySelector('svg'),buttonBox=button?.getBoundingClientRect(),svgBox=svg?.getBoundingClientRect();return{mode:button?.dataset.submitMode,title:button?.title,turnId:button?.dataset.turnId,stopped:button?.classList.contains('stop'),square:Boolean(button?.querySelector('rect[fill="currentColor"]')),offsetX:svgBox.left+svgBox.width/2-(buttonBox.left+buttonBox.width/2),offsetY:svgBox.top+svgBox.height/2-(buttonBox.top+buttonBox.height/2)}});
  await page.screenshot({path:artifact('composer-submit-stop.png'),fullPage:false});
  await page.locator('#prompt').fill('Run this after the current response.');
  const queueMode=await page.evaluate(()=>({mode:document.querySelector('#sendButton')?.dataset.submitMode,title:document.querySelector('#sendButton')?.title}));
  await page.click('#sendButton');
  await page.waitForFunction(()=>window.__composerRpcCalls.some(call=>call.method==='thread/queue/add'));
  await page.evaluate(()=>globalThis.__codexWebuiDebug.notify('item/completed',{turnId:'composer-turn',item:{id:'continued-output',type:'agentMessage',phase:'commentary',text:'Output produced while the message waits.'}}));
  const queued=await page.evaluate(()=>{const bubble=[...document.querySelectorAll('.pending-user-turn')].find(node=>node.textContent.includes('Run this after')),list=bubble?.parentElement,style=bubble&&getComputedStyle(bubble.querySelector('.user-message')),continued=[...document.querySelectorAll('.message-text')].find(node=>node.textContent.includes('Output produced while the message waits'));return{input:document.querySelector('#prompt')?.value,call:window.__composerRpcCalls.find(call=>call.method==='thread/queue/add'),dashed:style?.borderTopStyle,background:style?.backgroundColor,listLast:list===document.querySelector('#conversation')?.lastElementChild,continuedBefore:list&&continued?Boolean(continued.compareDocumentPosition(list)&Node.DOCUMENT_POSITION_FOLLOWING):false}});

  await page.locator('#prompt').fill('Insert this immediately.');
  await page.locator('#prompt').press('Control+Enter');
  await page.waitForFunction(()=>window.__composerRpcCalls.some(call=>call.method==='turn/steer'));
  await page.evaluate(()=>globalThis.__codexWebuiDebug.notify('item/completed',{turnId:'composer-turn',item:{id:'after-steer-output',type:'agentMessage',phase:'commentary',text:'Output after the accepted steer.'}}));
  const steered=await page.evaluate(()=>{const bubble=[...document.querySelectorAll('.accepted-user-turn')].find(node=>node.textContent.includes('Insert this immediately')),message=bubble?.querySelector('.user-message'),opening=[...document.querySelectorAll('.message-text')].find(node=>node.textContent.includes('Initial output.')),after=[...document.querySelectorAll('.message-text')].find(node=>node.textContent.includes('Output after the accepted steer')),style=message&&getComputedStyle(message),steerIndex=window.__composerRpcCalls.findIndex(call=>call.method==='turn/steer'),resumeIndex=window.__composerRpcCalls.findIndex(call=>call.method==='thread/resume');return{call:window.__composerRpcCalls[steerIndex],resumedBeforeSteer:resumeIndex>=0&&resumeIndex<steerIndex,solid:style?.borderTopStyle,background:style?.backgroundColor,inStream:bubble?.parentElement?.classList.contains('turn-event-stream'),openingBefore:bubble&&opening?Boolean(opening.compareDocumentPosition(bubble)&Node.DOCUMENT_POSITION_FOLLOWING):false,outputAfter:bubble&&after?Boolean(bubble.compareDocumentPosition(after)&Node.DOCUMENT_POSITION_FOLLOWING):false,queueStillLast:document.querySelector('#conversation')?.lastElementChild?.classList.contains('pending-message-list')}});

  await page.evaluate(()=>{const root=document.querySelector('#conversation'),filler=document.createElement('div'),queue=root.querySelector(':scope > .pending-message-list');filler.style.minHeight='1200px';filler.dataset.approvalScrollFixture='';root.insertBefore(filler,queue);root.scrollTop=root.scrollHeight;root.dispatchEvent(new Event('scroll'))});
  await page.evaluate(()=>globalThis.__codexWebuiDebug.request({id:777,method:'item/commandExecution/requestApproval',params:{threadId:'composer-thread',turnId:'composer-turn',itemId:'approval-item',command:'printf test',cwd:'/tmp',availableDecisions:['accept','decline','acceptForSession']}}));
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  const approvalFollow=await page.evaluate(()=>{const root=document.querySelector('#conversation'),primary=document.querySelector('.approval-primary');return{focused:document.activeElement===primary,following:globalThis.__codexWebuiDebug.state.followConversationOutput,gap:root.scrollHeight-root.scrollTop-root.clientHeight}});
  await page.evaluate(()=>globalThis.__codexWebuiDebug.notify('item/started',{turnId:'composer-turn',item:{id:'command-after-approval',type:'commandExecution',status:'inProgress',command:'printf later'}}));
  await page.evaluate(()=>globalThis.__codexWebuiDebug.notify('item/agentMessage/delta',{turnId:'composer-turn',itemId:'output-after-approval',delta:'Output produced after the approval appeared.'}));
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  const outputAfterApproval=await page.evaluate(()=>{const root=document.querySelector('#conversation');return{following:globalThis.__codexWebuiDebug.state.followConversationOutput,gap:root.scrollHeight-root.scrollTop-root.clientHeight}});
  const approvalPlacement=await page.evaluate(()=>{const root=document.querySelector('#conversation'),host=root.querySelector(':scope > .approval-card-host'),queue=root.querySelector(':scope > .pending-message-list'),command=root.querySelector('[data-item-id="command-after-approval"]'),card=host?.querySelector('[data-codex-approval-surface]');return{hostLast:root.lastElementChild===host,queueBeforeHost:queue?.nextElementSibling===host,cardInHost:card?.parentElement===host,commandBeforeHost:command&&host?Boolean(command.compareDocumentPosition(host)&Node.DOCUMENT_POSITION_FOLLOWING):false}});
  await page.click('.approval-menu-toggle');
  const approvalMenu=await page.evaluate(()=>{const card=document.querySelector('[data-codex-approval-surface]'),toggle=card.querySelector('.approval-menu-toggle'),menu=card.querySelector('.approval-menu'),scoped=card.querySelector('.approval-scoped'),menuBox=menu.getBoundingClientRect(),toggleBox=toggle.getBoundingClientRect(),point=document.elementFromPoint(menuBox.left+menuBox.width/2,menuBox.top+menuBox.height/2);return{visible:!menu.hidden&&menuBox.width>0&&menuBox.height>0,above:menuBox.bottom<=toggleBox.top,overflow:getComputedStyle(card).overflow,clickable:point===scoped||scoped.contains(point)}});
  await page.click('.approval-scoped');
  const approvalResponse=await page.evaluate(()=>window.__composerRespondCalls.at(-1));
  await page.evaluate(()=>globalThis.__codexWebuiDebug.notify('item/agentMessage/delta',{turnId:'composer-turn',itemId:'output-after-approval',delta:' More output after the approval was resolved.'}));
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  const resolvedApprovalFollow=await page.evaluate(()=>{const root=document.querySelector('#conversation');return{following:globalThis.__codexWebuiDebug.state.followConversationOutput,gap:root.scrollHeight-root.scrollTop-root.clientHeight}});

  await page.evaluate(()=>{window.__queueNeedsResume=true;globalThis.__codexWebuiDebug.notify('turn/completed',{threadId:'composer-thread',turn:{id:'composer-turn',status:'completed',itemsView:'full',items:[]}})});
  await page.waitForFunction(()=>window.__composerRpcCalls.filter(call=>call.method==='thread/queue/start').length===2);
  await page.waitForFunction(()=>document.querySelector('#sendButton')?.dataset.turnId==='queued-turn');
  await page.evaluate(()=>globalThis.__codexWebuiDebug.notify('item/completed',{turnId:'queued-turn',item:{id:'queued-response',type:'agentMessage',phase:'commentary',text:'Response to the queued message.'}}));
  const startedQueue=await page.evaluate(()=>{const bubble=[...document.querySelectorAll('.user-turn')].find(node=>node.textContent.includes('Run this after')),timeline=document.querySelector('[data-turn-id="queued-turn"].native-turn-timeline'),response=[...document.querySelectorAll('.message-text')].find(node=>node.textContent.includes('Response to the queued message')),startCalls=window.__composerRpcCalls.filter(call=>call.method==='thread/queue/start'),firstStartIndex=window.__composerRpcCalls.indexOf(startCalls[0]),secondStartIndex=window.__composerRpcCalls.indexOf(startCalls[1]),resumeIndex=window.__composerRpcCalls.findIndex((call,index)=>index>firstStartIndex&&call.method==='thread/resume');return{call:startCalls[1],resumedBetweenStarts:resumeIndex>firstStartIndex&&resumeIndex<secondStartIndex,pending:bubble?.classList.contains('pending-user-turn'),background:bubble&&getComputedStyle(bubble.querySelector('.user-message')).backgroundColor,beforeTimeline:bubble?.nextElementSibling===timeline,responseAfter:bubble&&response?Boolean(bubble.compareDocumentPosition(response)&Node.DOCUMENT_POSITION_FOLLOWING):false,activeTurn:document.querySelector('#sendButton')?.dataset.turnId}});

  await page.click('#sendButton');
  await page.waitForFunction(()=>window.__composerRpcCalls.some(call=>call.method==='turn/interrupt'));
  const interrupt=await page.evaluate(()=>window.__composerRpcCalls.find(call=>call.method==='turn/interrupt'));
  await page.evaluate(()=>{const api=globalThis.__codexWebuiDebug;api.state.active={id:'external-thread',name:'External thread',cwd:api.state.config.defaultCwd,turns:[],canAcceptDirectInput:null};api.syncTurnSnapshot({id:'external-turn',status:'inProgress',itemsView:'full',items:[]});window.__composerConflictMode=true;window.__composerConflictCallStart=window.__composerRpcCalls.length});
  await page.locator('#prompt').fill('Keep this message when the CLI owns the task.');
  await page.locator('#prompt').press('Control+Enter');
  await page.waitForFunction(()=>document.querySelector('#toast')?.classList.contains('show'));
  const conflict=await page.evaluate(()=>({input:document.querySelector('#prompt')?.value,toast:document.querySelector('#toast')?.textContent?.trim(),pending:[...document.querySelectorAll('.pending-user-turn')].some(node=>node.textContent.includes('Keep this message')),calls:window.__composerRpcCalls.slice(window.__composerConflictCallStart).map(call=>call.method),mode:document.querySelector('#sendButton')?.dataset.submitMode}));

  const result={stop,queueMode,queued,steered,approvalFollow,outputAfterApproval,approvalPlacement,approvalMenu,approvalResponse,resolvedApprovalFollow,startedQueue,interrupt,conflict,errors};
  console.log(JSON.stringify(result,null,2));
  const transparent=value=>value==='transparent'||value==='rgba(0, 0, 0, 0)';
  if(errors.length||stop.mode!=='stop'||stop.title!=='Stop'||stop.turnId!=='composer-turn'||!stop.stopped||!stop.square||Math.abs(stop.offsetX)>.01||Math.abs(stop.offsetY)>.01||queueMode.mode!=='queue'||queueMode.title!=='Queue message (Ctrl+Enter to send immediately)'||queued.input!==''||queued.call?.params?.input?.[0]?.text!=='Run this after the current response.'||!queued.call?.params?.clientUserMessageId||queued.dashed!=='dashed'||!transparent(queued.background)||!queued.listLast||!queued.continuedBefore||steered.call?.params?.expectedTurnId!=='composer-turn'||steered.call?.params?.input?.[0]?.text!=='Insert this immediately.'||!steered.call?.params?.clientUserMessageId||steered.resumedBeforeSteer||steered.solid!=='solid'||transparent(steered.background)||!steered.inStream||!steered.openingBefore||!steered.outputAfter||!steered.queueStillLast||!approvalFollow.focused||!approvalFollow.following||approvalFollow.gap>=2||!outputAfterApproval.following||outputAfterApproval.gap>=2||!approvalPlacement.hostLast||!approvalPlacement.queueBeforeHost||!approvalPlacement.cardInHost||!approvalPlacement.commandBeforeHost||!approvalMenu.visible||!approvalMenu.above||approvalMenu.overflow!=='visible'||!approvalMenu.clickable||approvalResponse?.requestId!==777||approvalResponse?.result?.decision!=='acceptForSession'||!resolvedApprovalFollow.following||resolvedApprovalFollow.gap>=2||startedQueue.call?.params?.queuedSubmissionId!=='queued-1'||!startedQueue.resumedBetweenStarts||startedQueue.pending||transparent(startedQueue.background)||!startedQueue.beforeTimeline||!startedQueue.responseAfter||startedQueue.activeTurn!=='queued-turn'||interrupt?.params?.turnId!=='queued-turn'||conflict.input!=='Keep this message when the CLI owns the task.'||conflict.toast!=='This task is currently running in another Codex app or CLI. Close it there, then try again.'||conflict.pending||JSON.stringify(conflict.calls)!==JSON.stringify(['turn/steer','thread/resume'])||conflict.mode!=='queue')process.exitCode=1;
}finally{
  await browser?.close();
  server.kill();
  await server.exited;
}
