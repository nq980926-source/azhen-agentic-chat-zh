import { browser, expect } from "@wdio/globals";
import { describe, it } from "mocha";
import type { AgentService } from "../../../src/agent/agent-service";

describe("startup layout separation (isolated Obsidian)",()=>{
 it("opens the real chat view while its initial resources are gated",async()=>{
  await browser.executeObsidian(({app})=>{
   const plugin=(app as unknown as {plugins:{plugins:Record<string,{createAgentService(...args:unknown[]):AgentService}>}}).plugins.plugins['agentic-chat'];
   const original=plugin.createAgentService;let release!:()=>void;const gate=new Promise<void>(r=>{release=r});const trace={opened:false,initializing:false};
   plugin.createAgentService=function(...args){const service=original.apply(this,args);const initialize=service.initialize.bind(service);service.initialize=async()=>{trace.initializing=true;await gate;await initialize()};return service};
   const leaf=app.workspace.getLeaf('tab');const opening=leaf.setViewState({type:'agentic-chat-chat-view',active:true}).then(async()=>{trace.opened=true;await app.workspace.revealLeaf(leaf)});
   (window as unknown as {__startupWitness:unknown}).__startupWitness={trace,cleanup:async()=>{release();await opening;plugin.createAgentService=original;leaf.detach()}};
  });
  try{
   await browser.waitUntil(()=>browser.execute(()=>(window as unknown as {__startupWitness:{trace:{opened:boolean}}}).__startupWitness.trace.opened),{timeout:2000,interval:50,timeoutMsg:'Chat onOpen still blocks on resource initialization'});
   await browser.waitUntil(()=>browser.execute(()=>(window as unknown as {__startupWitness:{trace:{initializing:boolean}}}).__startupWitness.trace.initializing),{timeout:2000,interval:50});
   const exists=await browser.execute(()=>!!document.querySelector('.agentic-chat-input'));expect(exists).toBe(true);
  }finally{
   await browser.execute(async()=>{const w=window as unknown as {__startupWitness?:{cleanup():Promise<void>}};await w.__startupWitness?.cleanup();delete w.__startupWitness;});
  }
 });
});
