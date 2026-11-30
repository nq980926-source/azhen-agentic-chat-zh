import {describe,it,expect,vi} from "vitest";
import { ChatView } from "../src/ui/chat-view";
import { AgentSessionActions } from "../src/agent/session-actions";
import { ObsidianSessionManager } from "../src/session/session-manager";
import { SessionActivationCoordinator } from "../src/ui/session-activation-coordinator";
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
 it("holds the startup swap queue until a late history read settles after failure",async()=>{
  let release!:()=>void;const gate=new Promise<void>(r=>{release=r});let settled=false;
  const actions=new AgentSessionActions({sessions:{continueRecent:async()=>{await gate;return {messages:[],info:{}}}} as never,activation:{currentAgent:null,prepareResources:async()=>{throw Error("resource failed")},detachAgent:()=>{},activate:async()=>{}} as never,notifyChange:()=>{}});
  const pending=actions.ensureSessionAgent().catch(error=>{settled=true;return error});await tick();expect(settled).toBe(false);release();expect((await pending).message).toBe("resource failed");
 });

 it("resolves a bare Skill command against the initialized cloud index",async()=>{
  let ready=false,release!:()=>void;const gate=new Promise<void>(r=>{release=r});const service={initialize:async()=>{await gate;ready=true},getSkills:()=>ready?[{name:"diary"}]:[]};const tab={service};const runSkill=vi.fn(async()=>{});
  const view=Object.assign(Object.create(ChatView.prototype),{tabs:[tab],activeTabIndex:0,closed:false,runSkill});
  let finished=false;const pending=view.handleSlashCommand("/diary").then((v:boolean)=>{finished=true;return v});await tick();try{expect(finished).toBe(false);}finally{release();}expect(await pending).toBe(true);expect(runSkill).toHaveBeenCalledWith("diary","","/diary");
 });

 it("does not render or notify after a pending initialization loses its view",async()=>{
  let release!:()=>void;const gate=new Promise<void>(r=>{release=r});let current=true;const renderTranscript=vi.fn(),resetUsageNotifications=vi.fn(),onError=vi.fn();
  const coordinator=new SessionActivationCoordinator({setMuteNotifications:()=>{},resetUsageNotifications,resetUiState:()=>{},messages:()=>[],renderTranscript,syncActiveNote:()=>{},syncTabStrip:()=>{},syncChrome:()=>{},flushQueuedPromptIfReady:()=>{}});
  const pending=coordinator.initializeActiveSession(()=>gate,onError,()=>current);current=false;release();await pending;expect(renderTranscript).not.toHaveBeenCalled();expect(resetUsageNotifications).not.toHaveBeenCalled();expect(onError).not.toHaveBeenCalled();
 });

});
