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
  private readonly pending = new Map<string, Promise<string>>();
  constructor(private readonly call: CloudSkillCall, private readonly batchIndex = false) {}
  static fromClient(client: McpHttpClient, batchIndex = false): CloudSkills {
    return new CloudSkills((name, args) => client.callTool(name, args), batchIndex);
  }
  async text(path: string): Promise<string> {
    const safePath = cloudPath(path);
    if (!safePath.startsWith(`${CLOUD_BUSINESS_SKILL_ROOT}/`)) throw Error("Skill 路径不在获准的云端业务目录内。");
    const existing = this.pending.get(safePath);
    if (existing) return existing;
    const request = (async () => {
      const result = payload(await this.call("read_file", { relative_path: safePath }));
      if (typeof result.content !== "string" || result.truncated || result.partial || result.complete === false) throw Error("云端 Skill 正文不完整。");
      if (result.bytes !== new TextEncoder().encode(result.content).length || result.sha256 !== sha256Hex(result.content)) throw Error("云端 Skill 内容校验失败或不完整。");
      return result.content;
    })();
    this.pending.set(safePath, request);
    try { return await request; } finally { this.pending.delete(safePath); }
  }
  async discover(): Promise<Skill[]> {
    // Reuse existing folders: no new cloud layout or writes. Listing is complete
    // or rejected; trash/backups never become active rules.
    const result = payload(await this.call("list_files", { directory: CLOUD_BUSINESS_SKILL_ROOT }));
    if (!Array.isArray(result.files) || result.files.some(p => typeof p !== "string") || result.count !== result.files.length) throw Error("云端 Skill 索引不完整。");
    const paths = (result.files as string[]).filter(p => p.startsWith(`${CLOUD_BUSINESS_SKILL_ROOT}/`) && p.endsWith("/SKILL.md") && !p.split("/").some(s => s === "删除" || [".obsidian", ".git", ".trash", ".backups"].includes(s)));
    const skills: Skill[] = [];
    const index = this.batchIndex ? await this.readIndex(paths) : undefined;
    for (const path of paths) {
      const parsed = parseSkillMarkdown(index?.get(path) ?? await this.text(path), path);
      if (!parsed.skill || skills.some(s => s.name === parsed.skill!.name)) throw Error("云端 Skill 无效或名称重复，请检查云端文件。");
      parsed.skill.source = "knowledge-mcp";
      skills.push(parsed.skill);
    }
    return skills;
  }
  /** Only frontmatter is indexed. A partial body is never treated as a rule. */
  private async readIndex(paths: string[]): Promise<Map<string, string>> {
    const index = new Map<string, string>();
    for (let offset = 0; offset < paths.length; offset += 20) {
      const batch = paths.slice(offset, offset + 20);
      const result = payload(await this.call("read_files", { paths: batch, start_line: 1, end_line: 32 }));
      if (result.complete !== true || result.failed !== 0 || result.succeeded !== batch.length || !Array.isArray(result.files) || result.files.length !== batch.length) throw Error("云端 Skill 索引正文不完整。");
      const seen = new Set<string>();
      for (const raw of result.files) {
        const file = object(raw);
        if (typeof file.path !== "string" || !batch.includes(file.path) || seen.has(file.path) || file.status !== "success" || file.partial || file.truncated || file.start_line !== 1 || typeof file.content !== "string" || typeof file.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(file.sha256)) throw Error("云端 Skill 索引文件无效。");
        seen.add(file.path);
        const frontmatter = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.exec(file.content);
        if (frontmatter) index.set(file.path, frontmatter[0]);
        // Very long frontmatter is read in full on demand below, never guessed.
      }
    }
    return index;
  }
  async refresh(skill: Skill): Promise<void> {
    try {
      const parsed = parseSkillMarkdown(await this.text(skill.filePath), skill.filePath);
      if (!parsed.skill || parsed.skill.name !== skill.name) throw Error("云端 Skill 已变化，请新开对话刷新索引。");
      if (parsed.skill.content.length > 16000) throw Error("Skill 正文超过上下文加载限制，请缩小规则文件后重试。");
      Object.assign(skill, parsed.skill, { source: "knowledge-mcp" });
    } catch (error) {
      skill.content = "";
      throw new Error("云端 Skill 读取失败或结果不完整；本次未使用旧规则。", { cause: error });
    }
  }
  async reference(skill: Skill, path: string): Promise<string> {
    cloudPath(path);
    return this.text(resolveSkillResourcePath(skill, path));
  }
}
