import {describe,it,expect,vi} from "vitest";
import { ChatView } from "../src/ui/chat-view";
import { AgentSessionActions } from "../src/agent/session-actions";
import { ObsidianSessionManager } from "../src/session/session-manager";
import { MemoryAdapter } from "./helpers/memory-adapter";
const tick=()=>new Promise(r=>setTimeout(r,0));
function viewFixture(){
 let layoutReady:(()=>void)|undefined;let release!:()=>void;
 const gate=new Promise<void>(r=>{release=r});const initialize=vi.fn(()=>gate);const leaf={};
 const workspace={layoutReady:false,activeLeaf:leaf,on:vi.fn(()=>({})),onLayoutReady:(cb:()=>void)=>{layoutReady=cb}};
 const view=Object.assign(Object.create(ChatView.prototype),{app:{workspace,vault:{on:()=>({})}},leaf,closed:true,buildLayout:vi.fn(),observeAndroidViewport:vi.fn(),createTab:()=>({service:{initialize}}),registerEvent:vi.fn(),syncChrome:vi.fn(),createSessionActivationCoordinator:()=>({initializeActiveSession:async(fn:()=>Promise<void>)=>fn()})});
 return {view,initialize,release,layout:()=>{workspace.layoutReady=true;layoutReady?.();}};
}
describe("Android startup critical-path witnesses",()=>{
 it("finishes ChatView.onOpen before layout readiness and cloud initialization",async()=>{
  const f=viewFixture();let opened=false;const opening=ChatView.prototype.onOpen.call(f.view).then(()=>{opened=true});await tick();
  try{expect(opened).toBe(true);expect(f.initialize).not.toHaveBeenCalled();f.layout();await tick();expect(f.initialize).toHaveBeenCalledTimes(1);}finally{f.release();await opening;}
 });
 it("does not start cloud work for a view closed before layout readiness",async()=>{
  const f=viewFixture();const opening=ChatView.prototype.onOpen.call(f.view);await tick();f.view.closed=true;f.layout();await tick();
  try{expect(f.initialize).not.toHaveBeenCalled();}finally{f.release();await opening;}
 });
 it("overlaps startup history restoration with cloud resource preparation",async()=>{
  let release!:()=>void;const gate=new Promise<void>(r=>{release=r});const continued=vi.fn(async()=>({messages:[],info:{}}));
  const actions=new AgentSessionActions({sessions:{continueRecent:continued} as never,activation:{currentAgent:null,prepareResources:()=>gate,detachAgent:()=>{},activate:async()=>{}} as never,notifyChange:()=>{}});
  const starting=actions.ensureSessionAgent();await tick();try{expect(continued).toHaveBeenCalledTimes(1);}finally{release();await starting;}
 });
 it("reads internal history with bounded concurrency while preserving all sessions",async()=>{
  const adapter=new MemoryAdapter();const manager=new ObsidianSessionManager(adapter.asDataAdapter(),"sessions","test");
  for(let i=0;i<8;i++)await manager.createSession({provider:"openrouter",modelId:"test",thinkingLevel:"off"});
  const original=adapter.read.bind(adapter);let active=0,max=0;adapter.read=async path=>{active++;max=Math.max(max,active);await tick();try{return await original(path)}finally{active--}};
  expect(await manager.listSessions()).toHaveLength(8);expect(max).toBeGreaterThan(1);expect(max).toBeLessThanOrEqual(4);
 });
});
