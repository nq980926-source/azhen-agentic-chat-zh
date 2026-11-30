import { describe, it, expect } from "vitest";
import { AgentService } from "../src/agent/agent-service";
import { mergeSettings } from "../src/settings-schema";
import { createMcpServerSettings } from "../src/mcp/settings";
import { ObsidianSessionManager } from "../src/session/session-manager";
import { MemoryAdapter } from "./helpers/memory-adapter";
import { createReplayStreamController, replayTextTurn } from "../src/agent/replay-stream";
import { sha256Hex } from "../src/utils/sha256";
import { CloudSkills, CLOUD_BUSINESS_SKILL_ROOT as ROOT } from "../src/skills/cloud-skills";
import { createReadSkillTool } from "../src/tools/read-skill-tool";
import { formatSkillsForSystemPrompt } from "../src/skills/skill-prompt";
const doc = "---\nname: diary\ndescription: Diary\n---\ncurrent";
const path = `${ROOT}/diary/SKILL.md`;
const ok = (result: unknown) => ({ structuredContent: { status: "success", result } });
function fixture() {
 const settings = mergeSettings(null); settings.openrouterApiKey = "mock"; settings.mcp.enabled = true;
 settings.mcp.servers = [createMcpServerSettings({ id: "knowledge", url: "https://106.55.92.40/mcp", enabled: true, authType: "none", approval: "allow" })];
 const calls: string[] = [];
 const webFetch = async (r: { body?: string }) => {
  const req = JSON.parse(r.body ?? "{}"); calls.push(req.method === "tools/call" ? req.params.name : req.method);
  let result: unknown;
  if (req.method === "initialize") result = {protocolVersion: "2025-11-25"};
  else if (req.method.startsWith("notifications/")) return {status:202,text:"",headers:{}};
  else if (req.method === "tools/list") result = {tools:["list_files","read_file"].map(name=>({name,inputSchema:{type:"object",properties:{}}}))};
  else result = ok(req.params.name === "list_files" ? {files:[path],count:1} : {content:doc,bytes:new TextEncoder().encode(doc).length,sha256:sha256Hex(doc)});
  return {status:200,text:JSON.stringify({jsonrpc:"2.0",id:req.id,result}),headers:{}};
 };
 const replay = createReplayStreamController([replayTextTurn("ok"),replayTextTurn("ok")]);
 const service = new AgentService({app:{vault:{on:()=>({}),offref:()=>{}},workspace:{}} as never,getSettings:()=>settings,sessionManager:new ObsidianSessionManager(new MemoryAdapter().asDataAdapter(),"sessions","mock"),confirmToolCall:async()=>({approved:true,remember:false}),webFetch,streamFn:replay.streamFn});
 return {service,calls};
}
describe("cloud session performance and source witnesses",()=>{
 it("does not rescan an unchanged conversation on every message; refreshes a new one",async()=>{
  const {service,calls}=fixture();try{
   await service.initialize(); const initial=calls.length;
   await service.sendPrompt("hello"); await service.sendPrompt("again");
   expect(calls.length).toBe(initial);
   await service.newSession(); expect(calls.filter(n=>n==="list_files")).toHaveLength(2);
   expect(calls.filter(n=>n==="initialize")).toHaveLength(2);
  }finally{service.dispose();}
 });
 it("marks model-visible listings and tool responses explicitly as Knowledge MCP",async()=>{
  const source=new CloudSkills(async name=>ok(name==="list_files"?{files:[path],count:1}:{content:doc,bytes:new TextEncoder().encode(doc).length,sha256:sha256Hex(doc)}));
  const skills=await source.discover(); const result=await createReadSkillTool(skills,source).execute("read",{name:"diary"});
  expect(result.details).toMatchObject({source:"knowledge-mcp",relativePath:path});
  expect(result.content).toMatchObject([{text:expect.stringContaining("knowledge-mcp://")}]);
  expect(formatSkillsForSystemPrompt(skills)).toContain("<source>knowledge-mcp</source>");
 });
 it("merges concurrent reads without reusing settled stale responses",async()=>{
  let reads=0;
  const source=new CloudSkills(async()=>{reads++;await new Promise(r=>setTimeout(r,10));return ok({content:doc,bytes:new TextEncoder().encode(doc).length,sha256:sha256Hex(doc)});});
  await Promise.all([source.text(path),source.text(path)]); expect(reads).toBe(1);
  await source.text(path); expect(reads).toBe(2);
 });
});
