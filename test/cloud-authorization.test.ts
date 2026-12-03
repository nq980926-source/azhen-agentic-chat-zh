import { describe, it, expect, vi } from "vitest";
import { AgentToolCallController } from "../src/agent/tool-call-controller";
import { mergeSettings } from "../src/settings-schema";
import { SubagentRegistry } from "../src/tools/subagent-tool";
import { createMcpServerSettings } from "../src/mcp/settings";
import { AZHEN_KNOWLEDGE_MCP_ENDPOINT } from "../src/agent/azhen-knowledge-policy";
import { LOCAL_BUSINESS_TOOLS } from "../src/agent/cloud-boundary";
import { applyRememberedApprovalChoice } from "../src/agent/approval-memory";

function setup(approved = false) {
  const settings = mergeSettings(null);
  settings.mode = "yolo";
  settings.mcp.enabled = true;
  settings.mcp.servers = [createMcpServerSettings({ id: "knowledge", url: AZHEN_KNOWLEDGE_MCP_ENDPOINT, approval: "allow", enabled: true })];
  const confirm = vi.fn(async () => ({ approved, remember: true }));
  const controller = new AgentToolCallController({ app: {} as never, getSettings: () => settings, getTools: () => [], getProfiles: () => [], onUndoApplied: () => {}, confirmToolCall: confirm, subagentRegistry: new SubagentRegistry() });
  return { controller, confirm, settings };
}
describe("cloud mutation authorization", () => {
  it.each(["write_file", "edit_file", "append_file", "create_file", "move_to_trash", "move_file", "commit_file_change", "restore_file", "batch_change", "future_mutation"])("asks once with a human-readable label for %s, even in YOLO", async name => {
    const { controller, confirm } = setup();
    const result = await controller.beforeToolCall({ toolCall: { id: "call", name: `mcp__knowledge__${name}` }, args: { path: "parent", operation_id: "opaque" } });
    expect(result?.block).toBe(true);
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({
      rememberOnAllow: true,
      label: expect.stringMatching(/cloud knowledge base|云端知识库/i),
      description: expect.stringContaining("preview_id"),
    }), undefined);
  });
  it("auto-allows after the user chooses Allow & remember, until the setting is changed back", async () => {
    const { controller, confirm, settings } = setup(true);
    const toolName = "mcp__knowledge__commit_file_change";
    expect(await controller.beforeToolCall({ toolCall: { id: "one", name: toolName }, args: { plan_id: "one" } })).toBeUndefined();
    expect(confirm).toHaveBeenCalledTimes(1);
    // The modal persists the remembered "allow" choice via applyRememberedApprovalChoice.
    applyRememberedApprovalChoice(settings, toolName, { approved: true, remember: true });
    expect(await controller.beforeToolCall({ toolCall: { id: "two", name: toolName }, args: { plan_id: "two" } })).toBeUndefined();
    expect(confirm).toHaveBeenCalledTimes(1);
    // Turning it back to "ask" in settings restores the prompt.
    settings.approval.perTool[toolName] = "ask";
    expect(await controller.beforeToolCall({ toolCall: { id: "three", name: toolName }, args: { plan_id: "three" } })).toBeUndefined();
    expect(confirm).toHaveBeenCalledTimes(2);
  });
  it("does not remember a denial so a single mistake doesn't disable the tool forever", async () => {
    const { controller, settings } = setup(false);
    const toolName = "mcp__knowledge__commit_file_change";
    expect((await controller.beforeToolCall({ toolCall: { id: "deny", name: toolName }, args: {} }))?.block).toBe(true);
    applyRememberedApprovalChoice(settings, toolName, { approved: false, remember: false });
    expect(settings.approval.perTool[toolName]).toBeUndefined();
  });
  it("preserves read access and explicit denials", async () => {
    const { controller, confirm, settings } = setup(true);
    expect(await controller.beforeToolCall({ toolCall: { id: "read", name: "mcp__knowledge__read_file" }, args: { relative_path: "x" } })).toBeUndefined();
    settings.approval.perTool.mcp__knowledge__write_file = "deny";
    expect((await controller.beforeToolCall({ toolCall: { id: "deny", name: "mcp__knowledge__write_file" }, args: {} }))?.block).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
  });
  it("allows confirmed Knowledge reads in Plan while blocking writes and unknown MCP reads", async () => {
    const { controller, confirm, settings } = setup(true);
    settings.mode = "plan";
    expect(await controller.beforeToolCall({ toolCall: { id: "child:read", name: "mcp__knowledge__read_file" }, args: { relative_path: "x" } })).toBeUndefined();
    expect((await controller.beforeToolCall({ toolCall: { id: "write", name: "mcp__knowledge__write_file" }, args: {} }))?.block).toBe(true);
    expect((await controller.beforeToolCall({ toolCall: { id: "other", name: "mcp__local__read_file" }, args: {} }))?.block).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
  });
  it.each([...LOCAL_BUSINESS_TOOLS])("blocks old transcript/child local tool %s", async name => {
    const { controller, confirm } = setup(true);
    expect((await controller.beforeToolCall({ toolCall: { id: "child:x", name }, args: { path: ".agentic-plugins/azhen-business-skills/skills/x/SKILL.md" } }))?.block).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
  });
});
