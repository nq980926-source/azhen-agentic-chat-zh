import { describe, it, expect } from "vitest";
import { mergeSettings } from "../src/settings-schema";
import { buildAgentParentTools, EMPTY_AGENT_RUNTIME_RESOURCES } from "../src/agent/runtime-resources";
import { ReadMemo } from "../src/vault/read-memo";

describe("cloud-only boundary", () => {
  it("retires local mode and COS configuration without resetting models", () => {
    const settings = mergeSettings({ knowledgeMode: "local", photos: { enabled: true, token: "do-not-retain" }, openaiCompatibleModel: "keep-model" } as never);
    expect(settings).not.toHaveProperty("knowledgeMode");
    expect(settings).not.toHaveProperty("photos");
    expect(settings.openaiCompatibleModel).toBe("keep-model");
  });
  it("does not register local business reads, writes, imports or memory fallback", () => {
    const { tools } = buildAgentParentTools({ app: { vault: { adapter: {} } } as never, settings: mergeSettings(null), resources: EMPTY_AGENT_RUNTIME_RESOURCES, readMemo: new ReadMemo(), webFetch: async () => { throw Error("offline"); } });
    const names = tools.map(t => t.name);
    for (const name of ["read", "write", "edit", "rename", "delete", "vault_inspect", "import_pdf", "import_document", "create_skill", "remember"]) expect(names).not.toContain(name);
    expect(names).toEqual(expect.arrayContaining(["read_skill", "load_skill", "unload_skill", "read_skill_file"]));
  });
});
