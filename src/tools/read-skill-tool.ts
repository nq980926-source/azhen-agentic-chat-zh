import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { App } from "obsidian";
import { Type } from "typebox";
import type { CloudSkills } from "../skills/cloud-skills";
import { cloudSkillDetails,formatSkillInvocation,type Skill } from "../skills/skill-prompt";
import { resolveSkillResourcePath } from "../skills/skills";
import {
formatTextSlice,
resolveLineWindow,
sliceTextByLines,
} from "../vault/truncate";
import { wrapToolOutputTruncated } from "./tool-output-wrapper";

const ReadSkillParameters = Type.Object({
  name: Type.String({
    description: "exact skill name from the available_skills listing",
  }),
});

const ReadSkillFileParameters = Type.Object({
  skill: Type.String({ description: "skill name" }),
  path: Type.String({ description: "relative path in skill folder, e.g. references/api.md" }),
  offset: Type.Optional(Type.Number({ description: "start line, 1-based" })),
  limit: Type.Optional(Type.Number({ description: "max lines" })),
});



/**
 * Create the `read_skill` tool: loads the full content of a named skill on demand.
 * This lets the agent consult skill instructions reactively rather than keeping all
 * skill bodies in the system prompt. Reads current cloud rules only; no local or built-in source.
 */
export function createReadSkillTool(skills: Skill[], cloud?: CloudSkills): AgentTool<typeof ReadSkillParameters, unknown> {
  return {
    name: "read_skill",
    label: "Read skill",
    description: "Read current cloud Skill instructions through Knowledge MCP. No local or built-in source. Returns explicit cloud source metadata.",
    parameters: ReadSkillParameters,
    execute: async (_id, params) => {
      const skill = skills.find((s) => s.name === params.name);
      if (!skill) {
        const available = skills.map((s) => s.name).join(", ") || "(none)";
        throw new Error(`No skill named "${params.name}". Available: ${available}.`);
      }
      if (!cloud) throw Error("云端 Skill 来源不可用；没有本地兜底。");
      await cloud.refresh(skill);
      const body = formatSkillInvocation(skill);
      const frontmatter =
        `---\nname: ${skill.name}\ndescription: ${JSON.stringify(skill.description)}\n---`;
      const copyHint =
        skill.filePath && !skill.filePath.startsWith("(")
          ? `\n\nFrontmatter for exact copy:\n${frontmatter}\nSource file: ${skill.filePath} — cloud source (frontmatter included in the source file).`
          : `\n\nFrontmatter for exact copy:\n${frontmatter}`;
      return {
        content: [{ type: "text", text: `${body}${copyHint}` }],
        details: { name: skill.name, filePath: skill.filePath, ...cloudSkillDetails(skill) },
      };
    },
  };
}

/**
 * Create the `read_skill_file` tool: on-demand loading of skill resources
 * (scripts/references/assets) confined to the skill root. Mirrors the vault
 * `read` guardrails (size, pagination, truncation) but resolves the path
 * relative to the skill directory and enforces confinement. Binary assets
 * return a path hint (Option A) instead of base64.
 */
export function createReadSkillFileTool(app: App, skills: Skill[], cloud?: CloudSkills): AgentTool<typeof ReadSkillFileParameters, unknown> {
  return {
    name: "read_skill_file",
    label: "Read skill file",
    description: "Read a cloud text resource (references/scripts) relative to the Skill root. Local files are unavailable.",
    parameters: ReadSkillFileParameters,
    execute: async (_id, params) => {
      const skill = skills.find((s) => s.name === params.skill);
      if (!skill) {
        const available = skills.map((s) => s.name).join(", ") || "(none)";
        throw new Error(`No skill named "${params.skill}". Available: ${available}.`);
      }
      if (cloud) {
        const path = resolveSkillResourcePath(skill, params.path);
        const result = handleSkillFileContent(path, await cloud.reference(skill, params.path), params, skill.name);
        result.content[0].text = `Source: knowledge-mcp://${path} (cloud, not local Vault)\n\n${result.content[0].text}`;
        Object.assign(result.details, cloudSkillDetails(skill, path));
        return result;
      }
      throw new Error("仅支持云端 Skill 参考文件；没有本地兜底。");
    },
  };
}

function handleSkillFileContent(
  path: string,
  content: string,
  params: { offset?: number; limit?: number },
  skillName?: string,
): { content: { type: "text"; text: string }[]; details: Record<string, unknown> } {
  const window = resolveLineWindow({
    offset: params.offset,
    limit: params.limit,
  });
  const slice = sliceTextByLines(content, window);
  const formatted = formatTextSlice(path, slice);
  return {
    content: [{ type: "text", text: wrapToolOutputTruncated(formatted, "read_skill_file") }],
    details: {
      path,
      ...(skillName ? { skill: skillName } : {}),
      startLine: slice.startLine,
      endLine: slice.endLine,
      totalLines: slice.totalLines,
      truncated: slice.truncated,
    },
  };
}
