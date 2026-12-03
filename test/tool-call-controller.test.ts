import type { AgentTool } from "@earendil-works/pi-agent-core";
import { TFile,TFolder,type App } from "obsidian";
import { describe,expect,it } from "vitest";
import type { ApprovalAuditInput,CheckpointAuditInput } from "../src/agent/action-audit-log";
import {
AZHEN_KNOWLEDGE_ENABLED_TOOLS,
AZHEN_KNOWLEDGE_MCP_ENDPOINT,
AZHEN_KNOWLEDGE_WRITE_TOOLS,
azhenKnowledgeMcpLocalToolName,
} from "../src/agent/azhen-knowledge-policy";
import type { FileCheckpoint } from "../src/agent/file-checkpoints";
import type { AgentRole } from "../src/agent/subagents";
import {
AgentToolCallController,
STOPPED_APPROVAL_REASON,
type ToolApprovalRequest,
type UserApprovalChoice,
} from "../src/agent/tool-call-controller";
import { createMcpServerSettings,createMcpServerState } from "../src/mcp/settings";
import { pluginMcpServerId } from "../src/plugins/loader";
import { DEFAULT_SETTINGS,type AgenticChatSettings } from "../src/settings";
import { SubagentRegistry } from "../src/tools/subagent-tool";
import { FakeVault } from "./helpers/fake-vault";

const knowledgeServerIds = [
  pluginMcpServerId("knowledge", "knowledge"),
  "plugin_plugin_mcp_4b3828edfaf8",
] as const;

function makeController(
  options: {
    settings?: Partial<AgenticChatSettings>;
    confirmToolCall?: (request: ToolApprovalRequest, signal?: AbortSignal) => Promise<UserApprovalChoice>;
    tools?: AgentTool[];
    profiles?: AgentRole[];
    app?: App;
    recordApproval?: (input: ApprovalAuditInput) => Promise<void> | void;
    recordCheckpoint?: (input: CheckpointAuditInput) => Promise<void> | void;
    recordFileCheckpoint?: (checkpoint: FileCheckpoint) => Promise<void> | void;
  } = {},
): { controller: AgentToolCallController; requests: ToolApprovalRequest[]; undoNotifications: { count: number } } {
  const settings: AgenticChatSettings = {
    ...DEFAULT_SETTINGS,
    openrouterApiKey: "test-key",
    ...options.settings,
    approval: { ...DEFAULT_SETTINGS.approval, ...(options.settings?.approval ?? {}) },
  };
  const requests: ToolApprovalRequest[] = [];
  const undoNotifications = { count: 0 };
  const controller = new AgentToolCallController({
    app: options.app ?? fakeApp().app,
    getSettings: () => settings,
    confirmToolCall: async (request, signal) => {
      requests.push(request);
      return options.confirmToolCall ? options.confirmToolCall(request, signal) : { approved: true, remember: false };
    },
    getTools: () => options.tools ?? [{ name: "load_skill", label: "Write file" } as AgentTool],
    getProfiles: () => options.profiles ?? [],
    onUndoApplied: () => {
      undoNotifications.count += 1;
    },
    recordApproval: options.recordApproval,
    recordCheckpoint: options.recordCheckpoint,
    recordFileCheckpoint: options.recordFileCheckpoint,
    subagentRegistry: new SubagentRegistry(),
  });
  return { controller, requests, undoNotifications };
}

function fakeApp(): { app: App; vault: FakeVault } {
  const vault = new FakeVault() as FakeVault & {
    getFolderByPath: (path: string) => TFolder | null;
  };
  vault.getFolderByPath = (path) => {
    const entry = vault.getAbstractFileByPath(path);
    return entry instanceof TFolder ? entry : null;
  };
  return {
    app: {
      vault,
      fileManager: {
        trashFile: async (file: TFile) => vault.trash(file),
      },
    } as unknown as App,
    vault,
  };
}

describe("AgentToolCallController", () => {
  it("keeps skill-implant tools one-shot (no remember)", async () => {
    const skillTool = { name: "load_skill", label: "Load skill" } as AgentTool;
    const { controller, requests } = makeController({
      settings: { mode: "safe", approval: { mutating: "ask", perTool: {}, workingDirs: [] } },
      tools: [skillTool],
    });
    await controller.beforeToolCall({ toolCall: { id: "call-skill", name: "load_skill" }, args: { path: "Notes/a.md" } });
    expect(requests).toHaveLength(1);
    expect(requests[0].rememberOnAllow).toBeUndefined();
    expect(requests[0].allowRemember).toBe(false);
  });

  it("passes the turn abort signal to the approval prompt", async () => {
    const abort = new AbortController();
    let receivedSignal: AbortSignal | undefined;
    const { controller } = makeController({
      settings: { mode: "safe", approval: { mutating: "ask", perTool: {}, workingDirs: [] } },
      confirmToolCall: async (_request, signal) => {
        receivedSignal = signal;
        return { approved: false, remember: false };
      },
    });

    await controller.beforeToolCall(
      {
        toolCall: { id: "call-1", name: "load_skill" },
        args: { path: "Notes/a.md", content: "hi" },
      },
      abort.signal,
    );

    expect(receivedSignal).toBe(abort.signal);
  });

  it("latches a stopped approval once for the turn", async () => {
    const { controller } = makeController({
      settings: { mode: "safe", approval: { mutating: "ask", perTool: {}, workingDirs: [] } },
      confirmToolCall: async () => ({
        approved: false,
        remember: false,
        reason: STOPPED_APPROVAL_REASON,
        stopped: true,
      }),
    });

    const decision = await controller.beforeToolCall({
      toolCall: { id: "call-stop", name: "load_skill" },
      args: { path: "Notes/a.md", content: "hi" },
    });

    expect(decision).toMatchObject({ block: true, terminate: true });
    expect(controller.consumeStopRequested()).toBe(true);
    expect(controller.consumeStopRequested()).toBe(false);
  });

  it("does not stop the turn when a deny reuses the stop text as its reason", async () => {
    const { controller } = makeController({
      settings: { mode: "safe", approval: { mutating: "ask", perTool: {}, workingDirs: [] } },
      confirmToolCall: async () => ({
        approved: false,
        remember: false,
        reason: STOPPED_APPROVAL_REASON,
      }),
    });

    const decision = await controller.beforeToolCall({
      toolCall: { id: "call-deny", name: "load_skill" },
      args: { path: "Notes/a.md", content: "hi" },
    });

    expect(decision).toEqual({ block: true, reason: STOPPED_APPROVAL_REASON });
    expect(controller.consumeStopRequested()).toBe(false);
  });

  it("prompts ask-policy tool calls with the registered tool label", async () => {
    const { controller, requests } = makeController({
      settings: { mode: "safe", approval: { mutating: "ask", perTool: {}, workingDirs: [] } },
      confirmToolCall: async () => ({ approved: false, remember: false }),
    });

    const decision = await controller.beforeToolCall({
      toolCall: { id: "call-1", name: "load_skill" },
      args: { path: "Notes/a.md", content: "hi" },
    });

    expect(decision).toEqual({ block: true, reason: "The user declined this action." });
    expect(requests).toEqual([{ toolName: "load_skill", label: "Write file", args: { path: "Notes/a.md", content: "hi" }, allowRemember: false }]);
    expect(controller.canUndo()).toBe(false);
  });

  it("echoes the user's deny reason back to the agent", async () => {
    const approvals: ApprovalAuditInput[] = [];
    const { controller, requests } = makeController({
      settings: { mode: "safe", approval: { mutating: "ask", perTool: {}, workingDirs: [] } },
      confirmToolCall: async () => ({ approved: false, remember: false, reason: "Wrong file — edit Notes/b.md instead" }),
      recordApproval: (input) => {
        approvals.push(input);
      },
    });

    const decision = await controller.beforeToolCall({
      toolCall: { id: "call-1", name: "load_skill" },
      args: { path: "Notes/a.md", content: "hi" },
    });

    expect(decision).toEqual({ block: true, reason: "Wrong file — edit Notes/b.md instead" });
    expect(requests).toHaveLength(1);
    const denied = approvals.find((approval) => approval.decision === "denied");
    expect(denied?.reason).toBe("Wrong file — edit Notes/b.md instead");
  });

  it("falls back to the generic denial message when the user gives no reason", async () => {
    const approvals: ApprovalAuditInput[] = [];
    const { controller } = makeController({
      settings: { mode: "safe", approval: { mutating: "ask", perTool: {}, workingDirs: [] } },
      confirmToolCall: async () => ({ approved: false, remember: false }),
      recordApproval: (input) => {
        approvals.push(input);
      },
    });

    const decision = await controller.beforeToolCall({
      toolCall: { id: "call-1", name: "load_skill" },
      args: { path: "Notes/a.md", content: "hi" },
    });

    expect(decision).toEqual({ block: true, reason: "The user declined this action." });
    expect(approvals.find((approval) => approval.decision === "denied")?.reason).toBe(
      "The user declined this action.",
    );
  });

  it("prompts MCP tool calls through the server egress policy", async () => {
    const tool = { name: "mcp__docs__resolve_library_id", label: "Docs MCP: Resolve library" } as AgentTool;
    const { controller, requests } = makeController({
      settings: {
        mcp: {
          enabled: true,
          proxyUrl: "",
          noProxy: "localhost,127.0.0.1,::1",
          servers: [
            {
              ...createMcpServerSettings({ id: "docs", name: "Docs MCP", url: "https://mcp.example.com/mcp" }),
              approval: "ask",
            },
          ],
        },
      },
      tools: [tool],
      confirmToolCall: async () => ({ approved: false, remember: false }),
    });

    const args = { libraryName: "obsidian" };
    const decision = await controller.beforeToolCall({
      toolCall: { id: "call-1", name: tool.name },
      args,
    });

    expect(decision).toEqual({ block: true, reason: "The user declined this MCP tool call." });
    expect(requests).toEqual([{ toolName: tool.name, label: tool.label, args, rememberOnAllow: true }]);
  });


  it("honors MCP deny policy and per-tool allow overrides", async () => {
    const toolName = "mcp__docs__resolve_library_id";
    const baseMcp = {
      enabled: true,
      proxyUrl: "",
      noProxy: "localhost,127.0.0.1,::1",
      servers: [
        {
          ...createMcpServerSettings({ id: "docs", name: "Docs MCP", url: "https://mcp.example.com/mcp" }),
          approval: "deny" as const,
        },
      ],
    };
    const denied = makeController({ settings: { mcp: baseMcp } });

    await expect(
      denied.controller.beforeToolCall({ toolCall: { id: "call-1", name: toolName }, args: {} }),
    ).resolves.toEqual({
      block: true,
      reason: `The "${toolName}" MCP tool is disabled by your MCP approval settings.`,
    });

    const allowed = makeController({
      settings: {
        mcp: baseMcp,
        approval: { mutating: "ask", perTool: { [toolName]: "allow" }, workingDirs: [] },
      },
    });
    await expect(
      allowed.controller.beforeToolCall({ toolCall: { id: "call-1", name: toolName }, args: {} }),
    ).resolves.toBeUndefined();
  });

  it("auto-approves read-only subagent dispatches when a working set is configured", async () => {
    const { controller, requests } = makeController({
      settings: { mode: "safe", approval: { mutating: "ask", perTool: {}, workingDirs: ["Notes"] } },
      profiles: [
        {
          // Arbitrary fixture name, not a built-in role.
          name: "researcher",
          description: "Research",
          systemPrompt: "Research.",
          toolAllowlist: ["read", "grep", "find"],
        },
      ],
      confirmToolCall: async () => ({ approved: false, remember: false }),
    });

    const decision = await controller.beforeToolCall({
      toolCall: { id: "call-1", name: "subagent" },
      args: { agent: "researcher", task: "look around" },
    });

    expect(decision).toBeUndefined();
    expect(requests).toEqual([]);
  });

  it("blocks a mutating role dispatch when mutating tools are denied", async () => {
    // No built-in role can mutate, so the deny branch is only reachable via a
    // custom role with mutating tools — keep it covered with a fixture.
    const { controller, requests } = makeController({
      settings: { mode: "safe", approval: { mutating: "deny", perTool: {}, workingDirs: [] } },
      profiles: [
        {
          // Arbitrary fixture name, not a built-in role.
          name: "editor",
          description: "Vault editor role",
          systemPrompt: "Edit.",
          toolAllowlist: ["read", "edit"],
        },
      ],
      confirmToolCall: async () => ({ approved: true, remember: false }),
    });

    const decision = await controller.beforeToolCall({
      toolCall: { id: "call-1", name: "subagent" },
      args: { agent: "editor", task: "fix it" },
    });

    expect(decision).toEqual({
      block: true,
      reason: "Subagent dispatch is blocked because mutating tools are denied.",
    });
    expect(requests).toEqual([]);
  });

  it("drops captured undo when the tool call fails", async () => {
    const { app, vault } = fakeApp();
    await vault.createFolder("Notes");
    await vault.create("Notes/a.md", "before");
    const { controller } = makeController({
      app,
      settings: { mode: "yolo", approval: { mutating: "allow", perTool: {}, workingDirs: [] } },
    });

    await controller.beforeToolCall({
      toolCall: { id: "call-1", name: "write" },
      args: { path: "Notes/a.md", content: "after" },
    });
    await controller.afterToolCall({ toolCall: { id: "call-1" }, isError: true });

    expect(controller.canUndo()).toBe(false);
    expect(await controller.undoLastChange()).toBe("Nothing to undo.");
  });

  it("honors an explicit per-tool deny for create_skill", async () => {
    const { controller } = makeController({
      settings: { mode: "yolo", approval: { mutating: "allow", perTool: { create_skill: "deny" }, workingDirs: [] } },
    });
    const decision = await controller.beforeToolCall({
      toolCall: { id: "call-1", name: "create_skill" },
      args: { name: "my-skill", description: "D", body: "B" },
    });
    expect(decision).toEqual({ block: true, reason: expect.any(String) });
  });

  it("blocks local knowledge-body mutations in Safe and YOLO before approval", async () => {
    const mutations = [
      ["write", { path: "生活/日记/2026.11/9.md", content: "blocked" }],
      ["edit", { path: "生活/日记/2026.11/9.md", oldText: "a", newText: "b" }],
      ["delete", { path: "生活/日记/2026.11/9.md" }],
      ["rename", { path: "生活/日记/2026.11/9.md", newPath: "生活/日记/renamed.md" }],
      ["set_properties", { path: "生活/日记/2026.11/9.md", properties: { status: "draft" } }],
    ] as const;

    for (const serverId of knowledgeServerIds) {
      const knowledgeSettings: Partial<AgenticChatSettings> = {
        mcp: {
          enabled: true,
          proxyUrl: "",
          noProxy: "localhost,127.0.0.1,::1",
          servers: [],
        },
        plugins: {
          ...DEFAULT_SETTINGS.plugins,
          mcpState: {
            [serverId]: createMcpServerState(serverId, {
              approval: "ask",
              enabled: true,
              lastUrl: AZHEN_KNOWLEDGE_MCP_ENDPOINT,
              enabledTools: [...AZHEN_KNOWLEDGE_ENABLED_TOOLS],
            }),
          },
        },
      };

      for (const mode of ["safe", "yolo"] as const) {
        for (const mcpEnabled of [true, false]) {
          const { controller, requests } = makeController({
            settings: {
              ...knowledgeSettings,
              mode,
              mcp: { ...knowledgeSettings.mcp!, enabled: mcpEnabled },
              approval: { mutating: "allow", perTool: {}, workingDirs: [] },
            },
          });
          for (const [name, args] of mutations) {
            const decision = await controller.beforeToolCall({
              toolCall: { id: `call-${serverId}-${mode}-${mcpEnabled}-${name}`, name },
              args,
            });
            expect(decision).toEqual({ block: true, reason: expect.stringContaining("Knowledge MCP") });
          }
          expect(requests).toEqual([]);
        }
      }
    }
  });

  it("blocks rename across the business Skills boundary and sibling-prefix confusion", async () => {
    for (const args of [
      {
        path: ".agentic-plugins/azhen-business-skills/skills/a.md",
        newPath: "生活/a.md",
      },
      {
        path: ".agentic-plugins/azhen-business-skills-evil/a.md",
      },
      {
        path: "生活\\日记\\a.md",
      },
    ]) {
      for (const serverId of knowledgeServerIds) {
        const { controller } = makeController({
          settings: {
            mcp: { enabled: true, proxyUrl: "", noProxy: "", servers: [] },
            plugins: {
              ...DEFAULT_SETTINGS.plugins,
              mcpState: {
                [serverId]: createMcpServerState(serverId, {
                  enabled: true,
                  approval: "ask",
                  lastUrl: AZHEN_KNOWLEDGE_MCP_ENDPOINT,
                }),
              },
            },
            mode: "yolo",
            approval: { mutating: "allow", perTool: {}, workingDirs: [] },
          },
        });
        const decision = await controller.beforeToolCall({
          toolCall: { id: `call-${serverId}-${Object.keys(args).join("-")}`, name: "rename" },
          args,
        });
        expect(decision).toEqual({ block: true, reason: expect.stringContaining("Knowledge MCP") });
      }
    }
  });

  it("keeps all five Knowledge writes under per-tool ask even in YOLO", async () => {
    for (const serverId of knowledgeServerIds) {
      const perTool = Object.fromEntries(
        AZHEN_KNOWLEDGE_WRITE_TOOLS.map((tool) => [azhenKnowledgeMcpLocalToolName(serverId, tool), "ask"]),
      ) as Record<string, "ask">;
      const tools = AZHEN_KNOWLEDGE_WRITE_TOOLS.map((tool) => ({
        name: azhenKnowledgeMcpLocalToolName(serverId, tool),
        label: `Knowledge: ${tool}`,
      })) as AgentTool[];
      const { controller, requests } = makeController({
        settings: {
          mcp: { enabled: true, proxyUrl: "", noProxy: "", servers: [] },
          plugins: {
            ...DEFAULT_SETTINGS.plugins,
            mcpState: {
              [serverId]: createMcpServerState(serverId, {
                enabled: true,
                approval: "ask",
                lastUrl: AZHEN_KNOWLEDGE_MCP_ENDPOINT,
              }),
            },
          },
          mode: "yolo",
          approval: { mutating: "allow", perTool, workingDirs: [] },
        },
        tools,
        confirmToolCall: async () => ({ approved: false, remember: false }),
      });

      for (const tool of tools) {
        await controller.beforeToolCall({
          toolCall: { id: `call-${tool.name}`, name: tool.name },
          args: {},
        });
      }
      expect(requests.map((request) => request.toolName)).toEqual(tools.map((tool) => tool.name));
    }
  });
});
