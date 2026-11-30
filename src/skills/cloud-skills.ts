import { sha256Hex } from "../utils/sha256";
import { McpHttpClient, type McpCallToolResult } from "../mcp/client";
import type { Skill } from "./skill-prompt";
import { parseSkillMarkdown } from "./skill-format";
import { resolveSkillResourcePath } from "./skills";

export const CLOUD_BUSINESS_SKILL_ROOT = ".agentic-plugins/azhen-business-skills/skills";

export type CloudSkillCall = (name: string, args: Record<string, unknown>) => Promise<McpCallToolResult>;
type JsonObject = Record<string, unknown>;

function object(value: unknown): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("云端 Skill 返回格式无效。");
  return value as JsonObject;
}

/** Parse raw MCP data, never rendered/truncated tool output or a local artifact. */
function payload(response: McpCallToolResult): JsonObject {
  if (response.isError) throw Error("云端 Skill 读取失败。");
  let raw = response.structuredContent;
  if (!raw) {
    const texts = (response.content ?? []).map(object).filter(v => v.type === "text");
    if (texts.length !== 1 || typeof texts[0].text !== "string") throw Error("云端 Skill 返回内容不完整。");
    raw = JSON.parse(texts[0].text);
  }
  const envelope = object(raw);
  if (envelope.status !== "success" || envelope.partial || envelope.truncated || envelope.next_cursor) throw Error("云端 Skill 查询未完整成功，请重试。");
  const result = object(envelope.result);
  if (result.partial || result.truncated || result.next_cursor || result.complete === false) throw Error("云端 Skill 返回结果不完整。");
  return result;
}

function cloudPath(path: string): string {
  if (!path || path.includes("\\") || path.includes(":") || path.includes("%") || path.startsWith("/") || path.split("/").some(p => !p || p === "." || p === "..")) throw Error("云端 Skill 路径无效。");
  return path;
}

export class CloudSkills {
  constructor(private readonly call: CloudSkillCall) {}
  static fromClient(client: McpHttpClient): CloudSkills {
    return new CloudSkills((name, args) => client.callTool(name, args));
  }
  async text(path: string): Promise<string> {
    const safePath = cloudPath(path);
    if (!safePath.startsWith(`${CLOUD_BUSINESS_SKILL_ROOT}/`)) throw Error("Skill 路径不在获准的云端业务目录内。");
    const result = payload(await this.call("read_file", { relative_path: safePath }));
    if (typeof result.content !== "string" || result.truncated || result.partial || result.complete === false) throw Error("云端 Skill 正文不完整。");
    if (result.bytes !== new TextEncoder().encode(result.content).length || result.sha256 !== sha256Hex(result.content)) throw Error("云端 Skill 内容校验失败或不完整。");
    return result.content;
  }
  async discover(): Promise<Skill[]> {
    // Reuse existing folders: no new cloud layout or writes. Listing is complete
    // or rejected; trash/backups never become active rules.
    const result = payload(await this.call("list_files", { directory: CLOUD_BUSINESS_SKILL_ROOT }));
    if (!Array.isArray(result.files) || result.files.some(p => typeof p !== "string") || result.count !== result.files.length) throw Error("云端 Skill 索引不完整。");
    const paths = (result.files as string[]).filter(p => p.startsWith(`${CLOUD_BUSINESS_SKILL_ROOT}/`) && p.endsWith("/SKILL.md") && !p.split("/").some(s => s === "删除" || [".obsidian", ".git", ".trash", ".backups"].includes(s)));
    const skills: Skill[] = [];
    for (const path of paths) {
      const parsed = parseSkillMarkdown(await this.text(path), path);
      if (!parsed.skill || skills.some(s => s.name === parsed.skill!.name)) throw Error("云端 Skill 无效或名称重复，请检查云端文件。");
      skills.push(parsed.skill);
    }
    return skills;
  }
  async refresh(skill: Skill): Promise<void> {
    try {
      const parsed = parseSkillMarkdown(await this.text(skill.filePath), skill.filePath);
      if (!parsed.skill || parsed.skill.name !== skill.name) throw Error("云端 Skill 已变化，请新开对话刷新索引。");
      if (parsed.skill.content.length > 16000) throw Error("Skill 正文超过上下文加载限制，请缩小规则文件后重试。");
      Object.assign(skill, parsed.skill);
    } catch (error) {
      skill.content = "";
      throw error;
    }
  }
  async reference(skill: Skill, path: string): Promise<string> {
    cloudPath(path);
    return this.text(resolveSkillResourcePath(skill, path));
  }
}
