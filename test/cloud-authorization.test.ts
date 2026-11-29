import { describe, it, expect, vi } from "vitest";
import { AgentToolCallController } from "../src/agent/tool-call-controller";
import { mergeSettings } from "../src/settings-schema";
import { SubagentRegistry } from "../src/tools/subagent-tool";
import { createMcpServerSettings } from "../src/mcp/settings";
import { AZHEN_KNOWLEDGE_MCP_ENDPOINT } from "../src/agent/azhen-knowledge-policy";
import { LOCAL_BUSINESS_TOOLS } from "../src/agent/cloud-boundary";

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
  it.each(["write_file", "edit_file", "append_file", "create_file", "move_to_trash", "move_file", "commit_file_change", "restore_file", "batch_change", "future_mutation"])("requires fresh explicit authorization for %s even in YOLO", async name => {
    const { controller, confirm, settings } = setup();
    settings.approval.perTool[`mcp__knowledge__${name}`] = "allow";
    const result = await controller.beforeToolCall({ toolCall: { id: "call", name: `mcp__knowledge__${name}` }, args: { path: "parent", operation_id: "opaque" } });
    expect(result?.block).toBe(true);
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ allowRemember: false, label: expect.stringContaining("明确授权") }), undefined);
  });
  it("allows a specifically approved call but prompts again for the next call", async () => {
    const { controller, confirm } = setup(true);
    for (const id of ["one", "two"]) expect(await controller.beforeToolCall({ toolCall: { id, name: "mcp__knowledge__commit_file_change" }, args: { plan_id: id } })).toBeUndefined();
    expect(confirm).toHaveBeenCalledTimes(2);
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
