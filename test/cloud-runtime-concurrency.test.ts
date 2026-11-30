import { describe,it,expect,vi,beforeEach } from "vitest";
import { mergeSettings } from "../src/settings-schema";
import { ReadMemo } from "../src/vault/read-memo";
const {load}=vi.hoisted(()=>({load:vi.fn()}));
vi.mock("../src/agent/runtime-resources",async original=>({...await original<typeof import("../src/agent/runtime-resources")>(),loadAgentRuntimeResources:load}));
import { AgentRuntimeResourceState } from "../src/agent/runtime-resource-state";
import { EMPTY_AGENT_RUNTIME_RESOURCES as EMPTY } from "../src/agent/runtime-resources";
function fixture(){const settings=mergeSettings(null);const state=new AgentRuntimeResourceState({app:{} as never,getSettings:()=>settings,readMemo:new ReadMemo(),webFetch:async()=>({status:200,headers:{},text:""})});return {state,settings};}
beforeEach(()=>{load.mockReset();});
describe("runtime snapshot concurrency",()=>{
 it("coalesces overlapping reloads",async()=>{
  let release!:(v:typeof EMPTY)=>void;load.mockImplementation(()=>new Promise(r=>{release=r}));const {state}=fixture();
  const a=state.reload(),b=state.reload();expect(a).toBe(b);release({...EMPTY});await a;expect(load).toHaveBeenCalledTimes(1);
 });
 it("does not label a previous configuration snapshot as current",async()=>{
  let release!:(v:typeof EMPTY)=>void;load.mockImplementationOnce(()=>new Promise(r=>{release=r})).mockResolvedValue({...EMPTY});const {state,settings}=fixture();
  const pending=state.reload();settings.mcp.enabled=!settings.mcp.enabled;
  release({...EMPTY,skills:[{name:"old",description:"old",filePath:"old",content:"old"}]});
  await pending;expect(state.getSkills()).toEqual([]);expect(load).toHaveBeenCalledTimes(2);
 });
 it("discards work invalidated by reset",async()=>{
  let release!:(v:typeof EMPTY)=>void;load.mockImplementation(()=>new Promise(r=>{release=r}));const {state}=fixture();
  const pending=state.reload();state.resetKnowledgeContext();release({...EMPTY,skills:[{name:"old",description:"old",filePath:"old",content:"old"}]});
  await pending;expect(state.getSkills()).toEqual([]);
 });
 it("drops an old loaded body when permissions change during refresh",async()=>{
  let release!:()=>void;
  const skill={name:"diary",description:"Diary",filePath:"cloud",content:"old"};
  const cloud={refresh:async()=>{await new Promise<void>(r=>{release=r});skill.content="OLD_ENDPOINT_BODY";}};
  load.mockResolvedValueOnce({...EMPTY,skills:[skill],cloudSkills:cloud}).mockResolvedValue({...EMPTY,skillError:"denied"});
  const {state,settings}=fixture();await state.reload();state.skillLoadRegistry.load("diary");
  const pending=state.refreshForPrompt();settings.approval.perTool.read_skill="deny";release();await pending;
  expect(state.getSkills()).toEqual([]);expect(state.skillLoadRegistry.names()).toEqual([]);
 });

});
