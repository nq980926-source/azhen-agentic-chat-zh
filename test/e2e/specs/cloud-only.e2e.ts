import type { AgentService } from "../../../src/agent/agent-service";
import type { AgenticChatSettings } from "../../../src/settings-schema";
import { $, browser, expect } from "@wdio/globals";
import { before, describe, it } from "mocha";
import { openAgenticChatSettings, closeAgenticChatSettings, selectSettingsTab } from "../support/settings-ui";

describe("cloud-only release (isolated Obsidian, Mock MCP)", () => {
  before(async () => {
    await browser.executeObsidianCommand("agentic-chat:open-chat");
    await $(".agentic-chat-view").waitForExist();
  });
  it("shows cloud-only settings and removes local Skill/COS actions", async () => {
    await openAgenticChatSettings();
    await selectSettingsTab("Agent");
    const agentText = await browser.execute(() => document.body.innerText);
    expect(agentText).toContain("仅使用腾讯云 Knowledge MCP");
    expect(agentText).not.toContain("本地 Vault（默认）");
    expect(agentText).not.toContain("保存照片至 COS");
    await selectSettingsTab("资源");
    const resourceText = await browser.execute(() => document.body.innerText);
    expect(resourceText).not.toContain("New skill…");
    expect(resourceText).not.toContain("Repair built-ins");
    await closeAgenticChatSettings();
  });
  it("boots ordinary chat without local Skill fallback or local file tools", async () => {
    const state = await browser.executeObsidian(async ({ app }) => {
      const plugin = (app as unknown as { plugins: { plugins: Record<string, { settings: AgenticChatSettings; photos?: unknown; createAgentService(): AgentService }> } }).plugins.plugins["agentic-chat"];
      const service = plugin.createAgentService();
      const runtime = (service as unknown as { runtimeResources: { buildParentTools(s: AgenticChatSettings): Array<{ name: string }>; current: { skillError?: string } } }).runtimeResources;
      try {
        await service.newSession();
        return { skills: service.getSkills().map(s => s.name), tools: runtime.buildParentTools(plugin.settings).map(t => t.name), photos: !!plugin.photos, activeNote: (app.workspace.getLeavesOfType("agentic-chat-chat-view")[0].view as unknown as { effectiveActiveNote(): string | null }).effectiveActiveNote(), skillError: runtime.current.skillError };
      } finally { service.dispose(); }
    });
    expect(state.skills).toEqual([]);
    expect(state.skillError).toContain("云端 Skill");
    expect(state.tools).not.toContain("read");
    expect(state.tools).not.toContain("write");
    expect(state.tools).not.toContain("vault_inspect");
    expect(state.tools).not.toContain("import_pdf");
    expect(state.tools).not.toContain("create_skill");
    expect(state.tools).toContain("read_skill_file");
    expect(state.photos).toBe(false);
    expect(state.activeNote).toBeNull();
  });
});
