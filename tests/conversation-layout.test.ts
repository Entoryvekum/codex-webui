import {expect,test} from 'bun:test';
import {JSDOM} from 'jsdom';
import {mountConversationLayout} from '../public/conversation/layout.js';

function fixture(observer=true){
  const dom=new JSDOM('<main><section></section><div></div></main>');
  const shell=dom.window.document.querySelector('main')!,scroller=shell.firstElementChild!,composer=shell.lastElementChild!;
  let height=100.2,gutter=8,callback=()=>{},disconnected=false;
  Object.defineProperties(scroller,{offsetWidth:{get:()=>800},clientWidth:{get:()=>800-gutter}});
  composer.getBoundingClientRect=()=>({height} as DOMRect);
  class Observer{constructor(update:()=>void){callback=update}observe(){}disconnect(){disconnected=true}}
  let resizes=0;
  const layout=mountConversationLayout({scroller,composer,ResizeObserver:observer?Observer:null,onResize:()=>resizes++});
  return {dom,shell,scroller,layout,resize(nextHeight:number,nextGutter=gutter){height=nextHeight;gutter=nextGutter;if(!disconnected)callback()},get resizes(){return resizes},get disconnected(){return disconnected}};
}

test('reserves the measured composer height and scrollbar track without repeated updates',()=>{
  const f=fixture();
  try{
    expect(f.shell.style.getPropertyValue('--composer-height')).toBe('101px');
    expect(f.shell.style.getPropertyValue('--conversation-scrollbar-width')).toBe('8px');
    f.layout.update();expect(f.resizes).toBe(1);
    f.resize(190,14);
    expect(f.shell.style.getPropertyValue('--composer-height')).toBe('190px');
    expect(f.shell.style.getPropertyValue('--conversation-scrollbar-width')).toBe('14px');
    expect(f.resizes).toBe(2);
  }finally{f.layout.dispose();f.dom.window.close()}
});

test('keeps the composer clear of overlay scrollbars and handles window resize without an observer',()=>{
  const f=fixture(false);
  try{
    f.resize(180,0);f.dom.window.dispatchEvent(new f.dom.window.Event('resize'));
    expect(f.shell.style.getPropertyValue('--composer-height')).toBe('180px');
    expect(f.shell.style.getPropertyValue('--conversation-scrollbar-width')).toBe('12px');
  }finally{f.layout.dispose();f.dom.window.close()}
});

test('notifies a viewport resize even when the composer height does not change',()=>{
  const f=fixture();
  try{
    Object.defineProperty(f.scroller,'clientHeight',{value:600});f.layout.update();
    expect(f.resizes).toBe(2);
    expect(f.shell.style.getPropertyValue('--composer-height')).toBe('101px');
  }finally{f.layout.dispose();f.dom.window.close()}
});

test('disconnects observation and window resize handling on disposal',()=>{
  const f=fixture();
  try{
    f.layout.dispose();f.resize(200);f.dom.window.dispatchEvent(new f.dom.window.Event('resize'));
    expect(f.disconnected).toBe(true);expect(f.resizes).toBe(1);
    expect(f.shell.style.getPropertyValue('--composer-height')).toBe('101px');
  }finally{f.dom.window.close()}
});
