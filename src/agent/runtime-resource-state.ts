import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { App } from "obsidian";
import { Notice } from "obsidian";
import type { ToolArtifactStoreLike } from "../artifacts/tool-artifact-store";
import {
AzhenMemoryClient,
AzhenMemoryRuntime,
type AzhenMemoryTurnContext,
} from "../integrations/azhen-memory";
import type { AgenticChatSettings } from "../settings";
import { SkillLoadRegistry } from "../skills/skill-load-state";
import type { Skill } from "../skills/skill-prompt";
import type { AskUserHandler } from "../tools/ask-user-tool";
import {
createAzhenFinanceTools,
type AzhenFinanceTurnContext,
} from "../tools/azhen-finance-tools";
import type { SkillScaffolder } from "../tools/skill-tools";
import type { WebFetcher } from "../tools/web-fetch";
import type { ReadMemo } from "../vault/read-memo";
import { presentationOverlay,readPresentationCapabilities } from "./presentation-capabilities";
import {
buildAgentParentTools,
composeCurrentAgentSystemPrompt,
EMPTY_AGENT_RUNTIME_RESOURCES,
loadAgentRuntimeResources,
type AgentRuntimeResources,
} from "./runtime-resources";
import type { AgentRole } from "./subagents";
import {
createToolBudgetState,
DEFAULT_TOOL_BUDGET_SETTINGS,
resetToolBudgetState,
type ToolBudgetSnapshot,
} from "./tool-budget";

export interface BuildParentToolsOptions {
  contextWindow?: number;
}

export interface AgentRuntimeResourceStateOptions {
  app: App;
  getSettings: () => AgenticChatSettings;
  readMemo: ReadMemo;
  webFetch: WebFetcher;
  askUser?: AskUserHandler;
  saveSettings?: () => void | Promise<void>;
  artifactStore?: ToolArtifactStoreLike;
  skillScaffolder?: SkillScaffolder;
  azhenMemoryFetch?: typeof fetch;
  getAzhenMemoryTurnContext?: () => AzhenMemoryTurnContext;
  getAzhenFinanceTurnContext?: () => AzhenFinanceTurnContext;
}

export class AgentRuntimeResourceState {
  private resources: AgentRuntimeResources = EMPTY_AGENT_RUNTIME_RESOURCES;
  private reloadedAt: string | null = null;
  private resourceKey: string | null = null;
  private reloadInFlight?: Promise<AgentRuntimeResources>;
  private generation = 0;
  private readonly toolBudgetState = createToolBudgetState();
  private readonly skillLoads = new SkillLoadRegistry();
  private readonly azhenMemory?: AzhenMemoryRuntime;
  private toolBudgetSnapshot: ToolBudgetSnapshot = {
    enabled: DEFAULT_TOOL_BUDGET_SETTINGS.enabled,
    active: false,
    thresholdPercent: DEFAULT_TOOL_BUDGET_SETTINGS.thresholdPercent,
    triggeredAtToolSchemaPercent: null,
    toolSchemaTokens: null,
    contextWindow: null,
    droppedTools: [],
  };

  constructor(private readonly options: AgentRuntimeResourceStateOptions) {
    if (options.getAzhenMemoryTurnContext) {
      this.azhenMemory = new AzhenMemoryRuntime(
        new AzhenMemoryClient(options.app, { fetch: options.azhenMemoryFetch }),
      );
    }
  }

  get current(): AgentRuntimeResources {
    return this.resources;
  }

  get lastReloadAt(): string | null {
    return this.reloadedAt;
  }

  getSkills(): Skill[] {
    return this.resources.skills;
  }

  get skillLoadRegistry(): SkillLoadRegistry {
    return this.skillLoads;
  }

  getProfiles(): AgentRole[] {
    return this.resources.profiles;
  }

  getToolBudgetSnapshot(): ToolBudgetSnapshot {
    return this.toolBudgetSnapshot;
  }

  isPathIgnored(path: string): boolean {
    return this.resources.ignoreMatcher(path);
  }

  clearSessionState(): void {
    this.skillLoads.clear();
    resetToolBudgetState(this.toolBudgetState);
    const settings = this.options.getSettings();
    this.toolBudgetSnapshot = {
      enabled: settings.toolBudget.enabled,
      active: false,
      thresholdPercent: settings.toolBudget.thresholdPercent,
      triggeredAtToolSchemaPercent: null,
      toolSchemaTokens: null,
      contextWindow: null,
      droppedTools: [],
    };
  }

  resetKnowledgeContext(): void {
    this.generation += 1;
    this.reloadInFlight = undefined;
    this.resourceKey = null;
    this.resources = EMPTY_AGENT_RUNTIME_RESOURCES;
    this.skillLoads.prune(new Set());
    resetToolBudgetState(this.toolBudgetState);
  }

  reload(): Promise<AgentRuntimeResources> {
    if (this.reloadInFlight) return this.reloadInFlight;
    const generation = this.generation;
    const request = this.loadSnapshot(generation);
    this.reloadInFlight = request;
    void request.finally(() => { if (this.reloadInFlight === request) this.reloadInFlight = undefined; }).catch(() => {});
    return request;
  }

  private configurationKey(): string {
    const { mcp, network, plugins, approval, ignoredGlobs } = this.options.getSettings();
    return JSON.stringify({ mcp, network, plugins, approval, ignoredGlobs });
  }

  private async loadSnapshot(generation: number, attempt = 0): Promise<AgentRuntimeResources> {
    const configurationKey = this.configurationKey();
    const resources = await loadAgentRuntimeResources(
      this.options.app,
      this.options.getSettings(),
      this.options.webFetch,
      this.options.saveSettings,
      this.options.artifactStore,
    );
    // A reset invalidates an older in-flight snapshot as well as settled data.
    if (generation !== this.generation) return this.resources;
    if (configurationKey !== this.configurationKey()) {
      // Never tag an old endpoint/permission snapshot with a new settings key.
      // One retry also handles credentials rotated by the existing MCP client.
      if (attempt === 0) return this.loadSnapshot(generation, 1);
      this.resources = { ...EMPTY_AGENT_RUNTIME_RESOURCES, skillError: "运行配置在加载期间发生变化；本次未加载 Skill，请重试。" };
      this.resourceKey = null;
      this.skillLoads.clear();
      new Notice(this.resources.skillError!, 10000);
      return this.resources;
    }
    this.resources = resources;
    this.resourceKey = configurationKey;
    if (this.resources.skillError) new Notice(this.resources.skillError, 10000);
    // Prune any loaded skill that disappeared (plugin disabled/removed)
    this.skillLoads.prune(new Set(this.resources.skills.map((s) => s.name)));
    this.reloadedAt = new Date().toISOString();
    return this.resources;
  }

  composeSystemPrompt(settings: AgenticChatSettings, activeModelId: string): string {
    return composeCurrentAgentSystemPrompt(
      settings,
      this.resources,
      this.selfAwarenessOverlay(activeModelId),
      this.skillLoads,
      this.azhenMemory?.composeSystemOverlay(),
      presentationOverlay(readPresentationCapabilities(this.options.app)),
    );
  }

  async refreshForPrompt(): Promise<void> {
    const generation = this.generation;
    const configurationKey = this.configurationKey();
    await Promise.all([
      this.refreshSkillsForPrompt(),
      this.azhenMemory?.refreshContext(),
    ]);
    if (generation !== this.generation) return;
    if (configurationKey !== this.configurationKey()) {
      const retryKey = this.configurationKey();
      await this.reload();
      await this.refreshSkillsForPrompt();
      if (generation !== this.generation) return;
      if (retryKey !== this.configurationKey()) {
        this.resetKnowledgeContext();
        this.resources = { ...EMPTY_AGENT_RUNTIME_RESOURCES, skillError: "运行配置在刷新期间发生变化；本次未加载 Skill，请重试。" };
        new Notice(this.resources.skillError!, 10000);
      }
    }
  }

  private async refreshSkillsForPrompt(): Promise<void> {
    if (this.resourceKey !== this.configurationKey() || this.reloadInFlight || this.resources.skillError) await this.reload();
    const cloud = this.resources.cloudSkills;
    if (!cloud) return;
    // Only actively injected rules need per-turn revalidation. Index metadata is
    // scoped to this conversation and always replaced when a new one opens.
    await Promise.all(this.skillLoads.names().map(async name => {
      const skill = this.resources.skills.find(s => s.name === name);
      if (!skill) return;
      try { await cloud.refresh(skill); }
      catch { this.skillLoads.unload(name); new Notice(`云端 Skill ${name} 读取失败，本轮已卸载；没有使用旧规则。`, 10000); }
    }));
  }

  buildParentTools(
    settings: AgenticChatSettings,
    subagentTool?: AgentTool,
    buildOptions: BuildParentToolsOptions = {},
  ): AgentTool[] {
    const result = buildAgentParentTools({
      app: this.options.app,
      settings,
      getSettings: this.options.getSettings,
      resources: this.resources,
      readMemo: this.options.readMemo,
      webFetch: this.options.webFetch,
      artifactStore: this.options.artifactStore,
      askUser: this.options.askUser,
      subagentTool,
      contextWindow: buildOptions.contextWindow,
      toolBudgetState: this.toolBudgetState,
      skillScaffolder: this.options.skillScaffolder,
      skillLoadRegistry: this.skillLoads,
      azhenMemoryTools:
        this.azhenMemory && this.options.getAzhenMemoryTurnContext
          ? this.azhenMemory.createTools(this.options.getAzhenMemoryTurnContext)
          : undefined,
      azhenMemoryEnabled: this.azhenMemory?.isConfigured() ?? false,
      azhenFinanceTools:
        this.options.getAzhenFinanceTurnContext
          ? createAzhenFinanceTools({
              app: this.options.app,
              getSettings: this.options.getSettings,
              getMcpTools: () => this.resources.mcpTools,
              getTurnContext: this.options.getAzhenFinanceTurnContext,
              artifactStore: this.options.artifactStore,
            })
          : undefined,
    });
    this.toolBudgetSnapshot = result.toolBudget;
    return result.tools;
  }

  private selfAwarenessOverlay(activeModelId: string): string {
    return `Identity: you are the "agentic-chat" Obsidian plugin. You are currently using the model "${activeModelId}".`;
  }
}
