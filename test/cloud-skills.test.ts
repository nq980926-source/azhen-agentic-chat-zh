import { describe, it, expect, vi } from "vitest";
import { CloudSkills } from "../src/skills/cloud-skills";
import { createReadSkillTool, createReadSkillFileTool } from "../src/tools/read-skill-tool";
import { createSkillLoadTools } from "../src/tools/skill-tools";
import { SkillLoadRegistry } from "../src/skills/skill-load-state";
import { sha256Hex } from "../src/utils/sha256";

const doc = (body = "Current cloud rule") => `---\nname: diary\ndescription: Diary rules\n---\n${body}`;
const ok = (result: unknown) => ({ structuredContent: { status: "success", result } });
function fixture() {
  const files: Record<string, string> = { ".agentic-plugins/azhen-business-skills/skills/diary/SKILL.md": doc(), ".agentic-plugins/azhen-business-skills/skills/diary/references/style.md": "line1\nline2\nline3" };
  const call = vi.fn(async (name: string, args: Record<string, unknown>) => {
    if (name === "list_files") return ok({ files: Object.keys(files), count: Object.keys(files).length });
    const content = files[args.relative_path as string];
    if (content === undefined) return { isError: true };
    return ok({ content, bytes: new TextEncoder().encode(content).length, sha256: sha256Hex(content) });
  });
  return { files, call, source: new CloudSkills(call) };
}
describe("cloud Skills", () => {
  it("discovers existing cloud folders and preserves parser metadata", async () => {
    const { source } = fixture();
    const skills = await source.discover();
    expect(skills).toMatchObject([{ name: "diary", description: "Diary rules", content: "Current cloud rule", filePath: ".agentic-plugins/azhen-business-skills/skills/diary/SKILL.md" }]);
  });
  it("supports the existing Chinese business Skill names in discovery and tool schemas", async () => {
    const { source, files } = fixture();
    files[".agentic-plugins/azhen-business-skills/skills/diary/SKILL.md"] = doc().replace("name: diary", "name: 阿斟日记");
    const skills = await source.discover();
    const [load, unload] = createSkillLoadTools(skills, new SkillLoadRegistry(), source);
    expect((load.parameters as { properties: { name: { pattern?: string } } }).properties.name.pattern).toBeUndefined();
    const result = await load.execute("load", { name: "阿斟日记" });
    expect(result.details).toMatchObject({ name: "阿斟日记", loaded: true });
    await unload.execute("unload", { name: "阿斟日记" });
  });
  it("refreshes discovery and on-demand body, never reads the vault", async () => {
    const { source, files } = fixture();
    const skills = await source.discover();
    files[skills[0].filePath] = doc("Updated rule");
    const result = await createReadSkillTool(skills, source).execute("read", { name: "diary" });
    expect(result.content).toMatchObject([{ text: expect.stringContaining("Updated rule") }]);
    expect((await source.discover())[0].content).toBe("Updated rule");
  });
  it("reads cloud references with existing line windows", async () => {
    const { source } = fixture();
    const skills = await source.discover();
    const result = await createReadSkillFileTool({} as never, skills, source).execute("ref", { skill: "diary", path: "references/style.md", offset: 2, limit: 1 });
    expect(result.details).toMatchObject({ startLine: 2, endLine: 2 });
    expect(result.content).toMatchObject([{ text: expect.stringContaining("line2") }]);
  });
  it.each(["../outside.md", "/outside.md", "C:/outside.md", "%2e%2e/x", "references/../../x", "references\\x", "https://host/x"])("rejects escaping reference %s before any request", async path => {
    const { source, call } = fixture();
    const [skill] = await source.discover();
    call.mockClear();
    await expect(source.reference(skill, path)).rejects.toThrow();
    expect(call).not.toHaveBeenCalled();
  });
  it("loads/unloads using the registry and discards a failed refresh", async () => {
    const { source, files } = fixture();
    const skills = await source.discover();
    const registry = new SkillLoadRegistry();
    const [load, unload] = createSkillLoadTools(skills, registry, source);
    const loaded = await load.execute("load", { name: "diary" });
    expect(loaded.content).toMatchObject([{ text: expect.stringContaining("Current cloud rule") }]);
    expect(registry.isLoaded("diary")).toBe(true);
    await unload.execute("unload", { name: "diary" });
    expect(registry.isLoaded("diary")).toBe(false);
    await load.execute("load", { name: "diary" });
    delete files[skills[0].filePath];
    await expect(load.execute("fail", { name: "diary" })).rejects.toThrow();
    expect(registry.isLoaded("diary")).toBe(false);
    expect(skills[0].content).toBe("");
  });
  it.each([
    { status: "partial", result: { files: [], count: 0 } },
    { status: "success", next_cursor: "next", result: { files: [], count: 0 } },
    { status: "success", result: { files: ["x/SKILL.md"], count: 2 } },
  ])("rejects incomplete indexes instead of treating them as empty", async response => {
    await expect(new CloudSkills(async () => ({ structuredContent: response })).discover()).rejects.toThrow();
  });
  it("rejects duplicates, malformed docs and unreadable files atomically", async () => {
    const { source, files } = fixture();
    files[".agentic-plugins/azhen-business-skills/skills/other/SKILL.md"] = doc();
    await expect(source.discover()).rejects.toThrow();
    files[".agentic-plugins/azhen-business-skills/skills/other/SKILL.md"] = "no frontmatter";
    await expect(source.discover()).rejects.toThrow();
  });
  it("rejects a local-only skill even if supplied by an old caller", async () => {
    const { source } = fixture();
    const skills = await source.discover();
    await expect(createReadSkillTool(skills).execute("read", { name: "diary" })).rejects.toThrow("没有本地兜底");
    await expect(createReadSkillFileTool({} as never, skills).execute("read", { skill: "diary", path: "references/style.md" })).rejects.toThrow("没有本地兜底");
  });
});
