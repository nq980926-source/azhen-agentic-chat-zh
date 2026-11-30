import { describe, it, expect } from "vitest";
import { CloudSkills, CLOUD_BUSINESS_SKILL_ROOT as ROOT } from "../src/skills/cloud-skills";
import { sha256Hex } from "../src/utils/sha256";
const path=`${ROOT}/diary/SKILL.md`;
const raw="---\nname: diary\ndescription: Current diary\n---\nFULL_RULE_NOT_INDEXED";
const ok=(result:unknown)=>({structuredContent:{status:"success",result}});
function fixture(change:(row:Record<string,unknown>)=>void=()=>{}) {
 const calls:string[]=[];
 const source=new CloudSkills(async(name,args)=>{
  calls.push(name);
  if(name==="list_files")return ok({files:[path],count:1});
  if(name==="read_file")return ok({content:raw,bytes:new TextEncoder().encode(raw).length,sha256:sha256Hex(raw)});
  expect(args).toEqual({paths:[path],start_line:1,end_line:32});
  const row:Record<string,unknown>={path,status:"success",content:raw,start_line:1,end_line:5,total_lines:5,is_full:true,sha256:sha256Hex(raw)};
  change(row);return ok({files:[row],complete:true,succeeded:1,failed:0});
 },true);
 return {source,calls};
}
describe("cloud lightweight index",()=>{
 it("indexes only frontmatter and loads complete body on demand",async()=>{
  const {source,calls}=fixture();const [skill]=await source.discover();
  expect(skill).toMatchObject({name:"diary",content:"",source:"knowledge-mcp"});
  expect(calls).toEqual(["list_files","read_files"]);
  await source.refresh(skill);expect(skill.content).toBe("FULL_RULE_NOT_INDEXED");
  expect(calls).toEqual(["list_files","read_files","read_file"]);
 });
 it.each([
  (r:Record<string,unknown>)=>{r.path=`${ROOT}-other/diary/SKILL.md`;},
  (r:Record<string,unknown>)=>{r.status="failed";},
  (r:Record<string,unknown>)=>{r.sha256="invalid";},
  (r:Record<string,unknown>)=>{r.start_line=2;},
  (r:Record<string,unknown>)=>{r.partial=true;},
 ])("rejects incomplete or mismatched index rows",async change=>{
  await expect(fixture(change).source.discover()).rejects.toThrow();
 });
 it("reads unusually long frontmatter in full instead of guessing",async()=>{
  const {source,calls}=fixture(r=>{r.content="---\nname: diary";});
  expect((await source.discover())[0].name).toBe("diary");
  expect(calls).toEqual(["list_files","read_files","read_file"]);
 });
 it("does not cache failed pending body requests",async()=>{
  let count=0;const source=new CloudSkills(async()=>{count++;throw Error("offline")});
  await expect(source.text(path)).rejects.toThrow();await expect(source.text(path)).rejects.toThrow();expect(count).toBe(2);
 });
});
