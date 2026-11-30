import { describe, it, expect } from "vitest";
import { AgentService } from "../src/agent/agent-service";
import { mergeSettings } from "../src/settings-schema";
import { createMcpServerSettings } from "../src/mcp/settings";
import { ObsidianSessionManager } from "../src/session/session-manager";
import { MemoryAdapter } from "./helpers/memory-adapter";
import { createReplayStreamController, replayTextTurn } from "../src/agent/replay-stream";
import { sha256Hex } from "../src/utils/sha256";
import type { WebFetcher } from "../src/tools/web-fetch";
import { allowsBusinessTool, isKnowledgeRead } from "../src/agent/cloud-boundary";

function setup() {
  const settings = mergeSettings(null);
  settings.openrouterApiKey = "mock-key";
  settings.mcp.enabled = true;
  settings.mcp.servers = [createMcpServerSettings({ id: "knowledge", url: "https://106.55.92.40/mcp", enabled: true, enabledTools: ["list_files", "read_file"], authType: "none", approval: "allow" })];
  const cloud = { offline: false, body: "INITIAL_RULE" };
  const fetcher: WebFetcher = async request => {
    const req = JSON.parse(request.body ?? "{}");
    if (cloud.offline) throw Error("Mock offline");
    let result: unknown;
    if (req.method === "initialize") result = { protocolVersion: "2025-11-25" };
    else if (req.method?.startsWith("notifications/")) return { status: 202, text: "", headers: {} };
    else if (req.method === "tools/list") result = { tools: ["list_files", "read_file"].map(name => ({ name, inputSchema: { type: "object", properties: {} } })) };
    else if (req.method === "tools/call") {
      const content = `---\nname: diary\ndescription: Cloud diary\n---\n${cloud.body}`;
      result = { structuredContent: { status: "success", result: req.params.name === "list_files" ? { files: [".agentic-plugins/azhen-business-skills/skills/diary/SKILL.md"], count: 1 } : { content, bytes: new TextEncoder().encode(content).length, sha256: sha256Hex(content) } } };
    }
    else throw Error("Unexpected Mock MCP method");
    return { status: 200, text: JSON.stringify({ jsonrpc: "2.0", id: req.id, result }), headers: {} };
  };
  const replay = createReplayStreamController([replayTextTurn("ok"), replayTextTurn("ok")]);
  const adapter = new MemoryAdapter();
  const service = new AgentService({ app: { vault: { on: () => ({}), offref: () => {} }, workspace: {} } as never, getSettings: () => settings, sessionManager: new ObsidianSessionManager(adapter.asDataAdapter(), "sessions", "mock"), confirmToolCall: async () => ({ approved: true, remember: false }), webFetch: fetcher, streamFn: replay.streamFn });
  return { service, settings, cloud, replay };
}

describe("real client/runtime cloud Skill integration (Mock HTTP)", () => {
  it("refreshes the cloud index on a new conversation", async () => {
    const { service, cloud } = setup();
    try {
      await service.initialize();
      expect(service.getSkills()[0].content).toBe("INITIAL_RULE");
      cloud.body = "NEW_SESSION_RULE";
      await service.newSession();
      expect(service.getSkills()[0].content).toBe("NEW_SESSION_RULE");
    } finally { service.dispose(); }
  });
  it("does not send stale slash Skill bodies when cloud becomes unavailable", async () => {
    const { service, cloud, replay } = setup();
    try {
      await service.initialize();
      expect(service.getSkills()).toHaveLength(1);
      cloud.offline = true;
      await service.invokeSkill("diary");
      expect(service.getError()).toContain("云端 Skill");
      expect(replay.calls).toHaveLength(0);
      expect(service.getSkills().every(skill => skill.content === "")).toBe(true);
    } finally { service.dispose(); }
  });
  it("builds a slash invocation from the refreshed cloud body", async () => {
    const { service, cloud, replay } = setup();
    try {
      await service.initialize();
      cloud.body = "FRESH_RULE";
      await service.invokeSkill("diary");
      expect(replay.calls).toHaveLength(1);
      const text = JSON.stringify(service.getMessages().filter(m => m.role === "user"));
      expect(text).toContain("FRESH_RULE");
      expect(text).not.toContain("INITIAL_RULE");
    } finally { service.dispose(); }
  });
  it("continues ordinary chat after cloud failure without local rules", async () => {
    const { service, cloud, replay } = setup();
    try {
      cloud.offline = true;
      await service.sendPrompt("ordinary conversation");
      expect(replay.calls).toHaveLength(1);
      expect(service.getSkills()).toEqual([]);
      expect(replay.calls[0].toolNames).not.toContain("read");
      expect(replay.calls[0].systemPrompt).toContain("云端 Skill 读取失败");
    } finally { service.dispose(); }
  });
  it("honors denied automatic Skill reads", async () => {
    const { service, settings } = setup();
    try {
      settings.approval.perTool.mcp__knowledge__read_file = "deny";
      await service.initialize();
      expect(service.getSkills()).toEqual([]);
    } finally { service.dispose(); }
  });
  it("rejects a current local endpoint despite a stale cloud URL and marker", () => {
    const { settings, service } = setup();
    try {
      settings.plugins.mcpState.knowledge = { lastUrl: "https://106.55.92.40/mcp", azhenKnowledgeWritePolicy: 1 } as never;
      settings.mcp.servers[0].url = "http://localhost:3000/files";
      expect(isKnowledgeRead(settings, "mcp__knowledge__read_file")).toBe(false);
      expect(allowsBusinessTool(settings, "mcp__knowledge__read_file")).toBe(false);
    } finally { service.dispose(); }
  });
  it("does not treat another MCP file/shell tool as Knowledge", () => {
    const { settings, service } = setup();
    try {
      for (const name of ["read_file", "filesystem_read", "execute", "write_file", "read"]) {
        expect(isKnowledgeRead(settings, `mcp__local__${name}`)).toBe(false);
        expect(allowsBusinessTool(settings, `mcp__local__${name}`)).toBe(false);
      }
      expect(allowsBusinessTool(settings, "mcp__charts__render_chart")).toBe(true);
    } finally { service.dispose(); }
  });
});
