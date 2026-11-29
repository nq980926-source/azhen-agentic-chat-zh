import { describe, it, expect, vi } from "vitest";
import { CloudSkills } from "../src/skills/cloud-skills";
import { sha256Hex } from "../src/utils/sha256";

const root = ".agentic-plugins/azhen-business-skills/skills";
const doc = "---\nname: 阿斟日记\ndescription: 日记规则\n---\n云端规则";
const ok = (result: unknown) => ({ structuredContent: { status: "success", result } });
describe("business Skill discovery scope", () => {
  it("lists only the existing business directory and never reads outside candidates", async () => {
    const paths = [`${root}/阿斟日记/SKILL.md`, ".azhen-backups/skills/阿斟日记/SKILL.md", ".agentic-plugins/builtins/skills/x/SKILL.md", "临时/副本/SKILL.md", "生活/菜谱/SKILL.md", `${root}-other/x/SKILL.md`];
    const call = vi.fn(async (name: string) => name === "list_files" ? ok({ files: paths, count: paths.length }) : ok({ content: doc, bytes: new TextEncoder().encode(doc).length, sha256: sha256Hex(doc) }));
    const skills = await new CloudSkills(call).discover();
    expect(call).toHaveBeenCalledWith("list_files", { directory: root });
    expect(skills.map(s => s.filePath)).toEqual([paths[0]]);
    expect(call.mock.calls.filter(([name]) => name === "read_file")).toHaveLength(1);
  });
  it("rejects direct reads and refreshes outside the business root before networking", async () => {
    const call = vi.fn(async () => ok({}));
    const source = new CloudSkills(call);
    await expect(source.text("存档/阿斟财务/SKILL.md")).rejects.toThrow();
    await expect(source.refresh({name:"x",description:"x",content:"old",filePath:"临时/x/SKILL.md"})).rejects.toThrow();
    expect(call).not.toHaveBeenCalled();
  });
});
