import { describe,expect,it } from "vitest";
import { PluginService } from "../src/plugins/service";
import { mergeSettings } from "../src/settings-schema";
import { FakeApp } from "./helpers/fake-vault";
describe("retired local Skill writers", () => {
  it("rejects materialization, repair, migration and creation without creating folders", async () => {
    const app = new FakeApp();
    const service = new PluginService(app as never, () => mergeSettings(null));
    await expect(service.ensureMySkillsMaterialized()).rejects.toThrow("已停用");
    await expect(service.ensureBuiltinsMaterialized()).rejects.toThrow("已停用");
    await expect(service.repairBuiltins()).rejects.toThrow("已停用");
    await expect(service.materializeLegacySkills(["Skills"])).rejects.toThrow("已停用");
    await expect(service.scaffoldSkill({name:"x",description:"x",body:"x"})).rejects.toThrow("已停用");
    expect(app.vault.getAbstractFileByPath(".agentic-plugins")).toBeNull();
  });
});
