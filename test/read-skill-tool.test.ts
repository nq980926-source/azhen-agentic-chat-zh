import { describe,expect,it } from "vitest";
import { DEEP_RESEARCH_SKILL,SELF_KNOWLEDGE_SKILL } from "../src/skills/builtin-skills";
import { createReadSkillTool } from "../src/tools/read-skill-tool";

describe("createReadSkillTool", () => {
  const skills = [SELF_KNOWLEDGE_SKILL, DEEP_RESEARCH_SKILL];
  const tool = createReadSkillTool(skills);

  it("throws for an unknown skill name", async () => {
    await expect(tool.execute("call-3", { name: "nonexistent" }, undefined, undefined)).rejects.toThrow(
      "No skill named",
    );
  });
});
