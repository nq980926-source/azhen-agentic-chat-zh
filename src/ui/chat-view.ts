import type { AgentEvent,AgentMessage,ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { ImageContent,Usage } from "@earendil-works/pi-ai";
import {
ItemView,
Notice,
Platform,
setIcon,
TFile,
TFolder,
type WorkspaceLeaf,
} from "obsidian";
import type { AgentService } from "../agent/agent-service";
import { applyRememberedApprovalChoice } from "../agent/approval-memory";
import { formatCompactionSummary,isSummaryMessage } from "../agent/compaction";
import {
formatMcpDiagnosticRows,
formatMcpDiagnosticSummary,
formatRuntimeDiagnosticsRows,
formatToolBudgetDiagnostic,
} from "../agent/diagnostics";
import {
type AgentMode,
enterPlan,
exitPlan,
MODE_ORDER,
MODES,
resolveModeTransition,
validateModeTransition,
} from "../agent/modes";
import { DEFAULT_OUTPUT_STYLE,OUTPUT_STYLE_ORDER,OUTPUT_STYLES,type OutputStyle } from "../agent/output-styles";
import { planTrackerRows } from "../agent/plan-tracker";
import type { ToolApprovalRequest,UserApprovalChoice } from "../agent/tool-call-controller";
import { steeringStatus } from "../agent/turn-control";
import { VIEW_TYPE_AGENT_CHAT } from "../constants";
import { t } from "../i18n";
import { listOpenAICompatibleModels,listOpenRouterModels } from "../llm/models";
import type AgenticChatPlugin from "../main";
import { createFetchFromWebFetcher,createProxiedFetcher } from "../mcp/fetcher";
import type { LoadedPlugin } from "../plugins/loader";
import {
activeEmbeddingModel,
embeddingConfigFromSettings,
OpenAICompatibleEmbeddingProvider,
} from "../retrieval/embeddings";
import { loadVaultRetrievalDocuments } from "../retrieval/relevant-notes";
import {
readSemanticIndexFile,
type SemanticIndexFile,
semanticIndexPath,
} from "../retrieval/semantic-index";
import { EXPORT_FOLDER,exportFileName,hasExportableTurns,sessionToMarkdown } from "../session/export";
import { activeModelId,apiKeyForProvider } from "../settings";
import type { AskUserRequest } from "../tools/ask-user-tool";
import { memoryPathForApp } from "../tools/memory-tools";
import {
ActiveNoteContextCache,
type ActiveNoteState,
autoActiveNotePath,
} from "./active-note";
import {
chatHeightForAndroidViewport,
composerBottomClearance,
isAndroidKeyboardOpen,
mobileInputMaxHeight,
} from "./android-keyboard-layout";
import { ApprovalModal } from "./approval-modal";
import { AssistantBubble } from "./assistant-bubble";
import { attachmentBasePath } from "./attachment-ref";
import {
type AcItem,
type AcQuery,
detectQuery,
FOLDER_PREFIX,
type MentionCandidate,
resolve,
suggest,
} from "./autocomplete";
import { AutocompleteMenu } from "./autocomplete-menu";
import { type ChatTabWorkingState,freshChatTabState } from "./chat-tab-state";
import {
buildModelPillState,
buildTurnUsageChromeParts,
modelProviderLabel,
toolBudgetNotificationKey,
} from "./chrome-state";
import { parseSlashInput,slashInputTailAfterFirst,visibleCommands } from "./commands";
import { ComposerHistory } from "./composer-history";
import { parseInlineInstruction,parseStreamingSteering,preserveComposerKey,stripContextPreamble } from "./composer-input";
import {
type ContextAttachment,
contextAttachmentKey,
contextAttachmentLabel,
createTextContextAttachment,
isTextContextAttachment,
} from "./context-attachments";
import { contextLevel,contextPercent } from "./context-bar";
import {
assemblePrompt,
buildPromptContext,
loadImageAttachments as loadContextImageAttachments,
PromptContextCache,
} from "./context-builder";
import { renderContextChips,renderPendingQueueChip } from "./context-chip-renderer";
import { parseDroppedVaultPath } from "./drag-drop";
import { FolderSuggestModal } from "./folder-suggest";
import { formatDetailedUsage,formatUsage,safeJson } from "./format";
import { isImagePath } from "./image-attachments";
import {
renderActionPanel,
renderErrorPanel,
renderInfoPanel,
renderSummaryPanel,
} from "./info-panel-renderer";
import { type LocalImageAttachment,readLocalImage } from "./local-images";
import { MemoryWorkflowController } from "./memory-workflow-controller";
import {
assistantUsage,
collectToolResults,
lastUserText,
messageText,
thinkingText,
toolCalls,
type ToolResultLite,
toolResultText,
} from "./message-content";
import { ModelSuggestModal } from "./model-suggest-modal";
import { highestUnnotifiedThreshold,Notifier } from "./notifications";
import { openSystemUrl } from "./open-system-link";
import { buildPlanTrackerPanelState } from "./plan-tracker-panel";
import { renderPlanTrackerPanel as renderPlanTrackerPanelDom } from "./plan-tracker-renderer";
import { PromptEditState } from "./prompt-edit-state";
import { isPinnedToBottom } from "./scroll-pinning";
import { SemanticIndexWorkflowController } from "./semantic-index-workflow-controller";
import { SessionActivationCoordinator,type SessionUiResetOptions } from "./session-activation-coordinator";
import { SessionListModal } from "./session-list-modal";
import { SessionWorkflowController } from "./session-workflow-controller";
import { ToolCallGroup } from "./tool-call-group";
import type { ActionRow,WorkflowRenderer } from "./workflow-renderer";
import { WorkingDirectoryWorkflowController } from "./working-directory-workflow-controller";

export { VIEW_TYPE_AGENT_CHAT };
export interface NativeShortcutResult {
  sessionId: string;
  status: "opened" | "submitted" | "not_sent" | "unknown";
  error?: string;
}

/** Context-window fill fractions that trigger a background notification, once each. */
const CONTEXT_THRESHOLDS = [0.75, 0.9] as const;

/** Maximum independent sessions ("tabs") in one chat leaf. */
const MAX_TABS = 3;

/** One open conversation in the leaf: its own agent service + saved UI state. */
interface ChatTab {
  service: AgentService;
  unsubscribe: () => void;
  state: ChatTabWorkingState;
  needsApproval?: boolean;
  pendingApprovalModal?: ApprovalModal;
}

/** Minimal shape of Obsidian's internal (undocumented) drag manager. */
interface ObsidianDragManager {
  draggable?: { file?: unknown; files?: unknown[] } | null;
}

export class ChatView extends ItemView {
  // Open tabs (independent sessions). The fields below mirror the *active* tab's
  // working state; switchToTab saves/loads them against `tabs[activeTabIndex].state`.
  private tabs: ChatTab[] = [];
  private activeTabIndex = 0;
  private tabsEl!: HTMLElement;
  private attachments: ContextAttachment[] = [];
  // Active-note-attached-by-default state: the current active note's path, whether
  // the user dismissed the auto chip (suppressed for the session), and — when in
  // plan mode — the posture to restore on abort or implement.
  private activeNotePath: string | null = null;
  private activeNoteCache = new ActiveNoteContextCache();
  private contextCache = new PromptContextCache();
  private activeNoteSuppressed = false;
  private get modeBeforePlan(): AgentMode | null {
    return this.plugin.modeBeforePlan;
  }
  private set modeBeforePlan(value: AgentMode | null) {
    this.plugin.modeBeforePlan = value;
  }
  private bubble: AssistantBubble | null = null;
  private toolGroup = new ToolCallGroup();
  private readonly notifier = new Notifier(() => this.plugin.settings.notifications.enabled);
  private notifiedContext = new Set<number>();
  private notifiedCost = false;
  private notifiedToolBudgetKey: string | null = null;
  // Compaction count last surfaced to the user, so each compaction toasts once.
  private lastCompactionCount = 0;
  // The service fires onChange synchronously during session transitions; this silences
  // automatic toasts until the new session's notification baseline has been set.
  private muteNotifications = false;

  // Autocomplete state: the active query token and a cached mention candidate list.
  private activeQuery: AcQuery | null = null;
  private mentionCache: MentionCandidate[] | null = null;
  private knowledgePreparations = 0;
  private queuedPromptArmed = false;
  private flushingQueuedPrompt = false;
  /** Last preview rendered in the pending queue chip; gates no-op chip re-renders while typing. */
  private pendingChipPreview: string | null = null;
  // Last turn we sent, kept so "retry" re-runs it without re-showing the context preamble.
  private lastSentPrompt: string | null = null;
  private lastSentDisplay: string | null = null;
  private locallyRenderedUserMessages = 0;
  // Last error message rendered inside an assistant bubble. Used to suppress the
  // duplicate standalone error panel that showServiceError() would otherwise
  // emit for the same turn-level error (e.g. "Request was aborted").
  private lastBubbleError: string | undefined;
  // Last completed turn's usage, shown collapsed in the single bottom bar.
  private lastTurnUsage: Usage | null = null;
  private editingEl: HTMLElement | null = null;
  private readonly promptEdit = new PromptEditState();
  // Semantic indexing can outlive the command that starts it; keep one
  // controller so cancel/running-state checks see the active AbortController.
  private semanticIndexWorkflow: SemanticIndexWorkflowController | null = null;

  private messagesEl!: HTMLElement;
  private emptyStateEl: HTMLElement | null = null;
  private planTrackerEl!: HTMLElement;
  private chipsEl!: HTMLElement;
  private fieldEl!: HTMLElement;
  private inputEl!: HTMLTextAreaElement;
  private modeToggleEl!: HTMLElement;
  private planBadgeEl!: HTMLElement;
  private menu!: AutocompleteMenu;
  // Shell-style command history: every submitted message, newest last. The
  // helper owns navigation/draft state so ChatView only applies returned values.
  private readonly composerHistory = new ComposerHistory();
  private sendButton!: HTMLButtonElement;
  private stopButton!: HTMLButtonElement;
  private statusEl!: HTMLElement;
  private modelPillEl!: HTMLElement;
  private effortKnobEl!: HTMLElement;
  private usageEl!: HTMLElement;
  private contextBarEl!: HTMLProgressElement;
  private contextPercentEl!: HTMLElement;
  private workingEl!: HTMLElement;
  private autoScrollPinned = true;
  private userScrollIntent = false;
  private userScrollIntentTimer: number | null = null;
  private androidViewportFrame: number | null = null;
  private androidViewportCleanup: (() => void) | null = null;
  private closed = true;
  private initialSessionPreparation?: () => void;
  private shortcutOpening = false;
  private pendingShortcutTab?: ChatTab;

  constructor(
    leaf: WorkspaceLeaf,
    private readonly plugin: AgenticChatPlugin,
  ) {
    super(leaf);
  }

  getViewType(): string {
    return VIEW_TYPE_AGENT_CHAT;
  }

  getDisplayText(): string {
    return "Agentic chat";
  }

  getIcon(): string {
    return "messages-square";
  }

  /** The active tab's agent service. Tabs are created before any service access. */
  private get service(): AgentService {
    return this.tabs[this.activeTabIndex].service;
  }

  private get activeTab(): ChatTab {
    return this.tabs[this.activeTabIndex];
  }

  private isLiveTab(tab: ChatTab): boolean {
    return !this.closed && this.tabs[this.activeTabIndex] === tab;
  }

  async onOpen(): Promise<void> {
    this.closed = false;
    this.buildLayout();
    this.observeAndroidViewport();
    // First tab continues the most-recent session (initialize); later tabs each
    // start a fresh session. Each tab's service has its own event subscription.
    this.tabs = [this.createTab()];
    this.activeTabIndex = 0;
    // The mention list is cached; drop it whenever the vault's file set changes.
    const invalidate = () => {
      this.mentionCache = null;
    };
    this.registerEvent(this.app.vault.on("create", invalidate));
    this.registerEvent(this.app.vault.on("delete", invalidate));
    this.registerEvent(this.app.vault.on("rename", invalidate));
    this.registerEvent(this.app.vault.on("modify", invalidate));
    // Keep the auto-attached active note in sync as the focused leaf/file changes.
    this.registerEvent(this.app.workspace.on("active-leaf-change", () => this.syncActiveNote()));
    this.registerEvent(this.app.workspace.on("file-open", () => this.syncActiveNote()));
    const initialTab = this.tabs[0];
    let preparing = false;
    const prepare = () => {
      if (preparing || this.closed || !this.app.workspace.layoutReady || this.app.workspace.activeLeaf !== this.leaf || this.tabs[this.activeTabIndex] !== initialTab) return;
      preparing = true;
      // Do not return this promise to Workspace.onLayoutReady: local layout
      // restoration is independent of cloud availability and history I/O.
      void this.createSessionActivationCoordinator().initializeActiveSession(
        () => initialTab.service.initialize(),
        error => new Notice(t("chat.status.agentError", { message: error instanceof Error ? error.message : String(error) })),
        () => this.isLiveTab(initialTab),
      ).then(() => {
        if (this.isLiveTab(initialTab) && this.activeQuery) this.updateAutocomplete();
      });
    };
    this.initialSessionPreparation = prepare;
    this.registerEvent(this.app.workspace.on("active-leaf-change", prepare));
    this.app.workspace.onLayoutReady(() => { prepare(); });
    this.syncChrome();
    this.syncTabStrip();
  }

  async onClose(): Promise<void> {
    this.closed = true;
    this.initialSessionPreparation = undefined;
    this.pendingShortcutTab?.service.abort();
    this.pendingShortcutTab?.service.dispose();
    this.androidViewportCleanup?.();
    this.cancelAutocomplete();
    this.menu?.detach();
    this.bubble?.dispose();
    this.bubble = null;
    // The view owns the semantic index run; abort it so a closed view cannot
    // keep writing the index in the background.
    this.semanticIndexWorkflow?.dispose();
    this.semanticIndexWorkflow = null;
    if (this.userScrollIntentTimer !== null) window.clearTimeout(this.userScrollIntentTimer);
    this.userScrollIntentTimer = null;
    // The view owns its tab services; dispose them so no detached agent keeps running.
    for (const tab of this.tabs) {
      tab.unsubscribe();
      tab.pendingApprovalModal?.close();
      tab.service.dispose();
    }
    this.tabs = [];
  }

  /** Add a vault file/folder from an Obsidian context menu to the next prompt. */
  attachVaultEntryFromMenu(entry: TFile | TFolder): void {
    const attachment = entry instanceof TFolder ? `${FOLDER_PREFIX}${entry.path}` : entry.path;
    this.addAttachment(attachment);
    this.inputEl.focus();
  }

  /** Add selected editor text from an Obsidian context menu to the next prompt. */
  attachSelectionFromMenu(text: string, sourcePath?: string): void {
    const selected = text.trim();
    if (!selected) return;
    if (sourcePath && this.service.isPathIgnored(sourcePath)) {
      new Notice(t("chat.status.ignoredSelection"));
      return;
    }
    const attachment = createTextContextAttachment({ text: selected, sourcePath });
    this.pushAttachment(attachment);
    this.inputEl.focus();
  }

  // --- tabs (independent sessions in one leaf) ---

  /** Build a tab with its own agent service and a tab-aware event subscription. */
  private createTab(): ChatTab {
    const tabRef: { current?: ChatTab } = {};
    const service = this.plugin.createAgentService({
      askUser: (request, signal) => {
        if (!tabRef.current) throw new Error(t("chat.error.tabAskUnavailable"));
        return this.askUserForTab(tabRef.current, request, signal);
      },
      confirmToolCall: (request, signal) => {
        if (!tabRef.current) throw new Error(t("chat.error.tabApprovalUnavailable"));
        return this.confirmToolCallForTab(tabRef.current, request, signal);
      },
    });
    const tab: ChatTab = { service, unsubscribe: () => {}, state: freshChatTabState() };
    tabRef.current = tab;
    const offEvent = service.onEvent((event) => this.handleTabEvent(tab, event));
    const offChange = service.onChange(() => this.handleTabChange(tab));
    tab.unsubscribe = () => {
      offEvent();
      offChange();
    };
    return tab;
  }

  /** Snapshot the active tab's composer/UI state so it survives a switch. */
  private saveActiveState(): void {
    const tab = this.tabs[this.activeTabIndex];
    if (!tab) return;
    tab.state = {
      attachments: this.attachments,
      activeNoteCache: this.activeNoteCache,
      contextCache: this.contextCache,
      activeNoteSuppressed: this.activeNoteSuppressed,
      draft: this.inputEl.value,
      queuedPromptArmed: this.queuedPromptArmed,
      sentHistory: this.composerHistory.entries(),
      notifiedContext: this.notifiedContext,
      notifiedCost: this.notifiedCost,
      notifiedToolBudgetKey: this.notifiedToolBudgetKey,
      lastCompactionCount: this.lastCompactionCount,
      lastSentPrompt: this.lastSentPrompt,
      lastSentDisplay: this.lastSentDisplay,
    };
  }

  /** Restore the active tab's saved composer/UI state into the live fields. */
  private loadActiveState(): void {
    const tab = this.tabs[this.activeTabIndex];
    if (!tab) return;
    const state = tab.state;
    this.attachments = state.attachments;
    this.activeNoteCache = state.activeNoteCache;
    this.contextCache = state.contextCache;
    this.activeNoteSuppressed = state.activeNoteSuppressed;
    this.queuedPromptArmed = state.queuedPromptArmed;
    this.composerHistory.load(state.sentHistory);
    this.notifiedContext = state.notifiedContext;
    this.notifiedCost = state.notifiedCost;
    this.notifiedToolBudgetKey = state.notifiedToolBudgetKey;
    this.lastCompactionCount = state.lastCompactionCount;
    this.lastSentPrompt = state.lastSentPrompt;
    this.lastSentDisplay = state.lastSentDisplay;
    this.setComposerValueQuiet(state.draft, true);
  }

  /** Re-render the transcript + chrome for the active tab (after a switch/close). */
  private renderActiveTab(): void {
    this.initialSessionPreparation?.();
    this.createSessionActivationCoordinator().renderActiveTab();
    // Chips depend on the tab state just restored by loadActiveState(); the
    // coordinator only syncs chrome, so re-render them here or a queued-prompt
    // chip (and context chips) would stay stale/invisible after a tab switch.
    this.renderChips();
  }

  private async switchToTab(index: number): Promise<void> {
    if (index === this.activeTabIndex || index < 0 || index >= this.tabs.length) return;
    this.cancelAutocomplete();
    this.menu.hide();
    this.endEditing(false);
    this.saveActiveState();
    this.activeTabIndex = index;
    this.loadActiveState();
    this.renderActiveTab();
  }

  /** `+`: open a new tab on a fresh session and switch to it (capped at MAX_TABS). */
  private async addTab(): Promise<void> {
    if (this.tabs.length >= MAX_TABS) return;
    this.endEditing(false);
    this.saveActiveState();
    const tab = this.createTab();
    this.tabs.push(tab);
    this.activeTabIndex = this.tabs.length - 1;
    // Reset the live fields to this fresh tab before any async work renders against them.
    this.loadActiveState();
    await this.createSessionActivationCoordinator().initializeFreshTab(
      // A new tab is always a fresh session, never a continuation of tab 0's.
      () => tab.service.newSession(),
      (error) =>
        new Notice(
          t("chat.status.agentError", {
            message: error instanceof Error ? error.message : String(error),
          }),
        ),
    );
  }

  /** `×`: close a tab, disposing its session. Closing the only tab resets it instead. */
  private closeTab(index: number): void {
    if (index < 0 || index >= this.tabs.length) return;
    if (this.tabs.length <= 1) {
      void this.startNewConversation();
      return;
    }
    const closingActive = index === this.activeTabIndex;
    if (closingActive) this.endEditing(false);
    const [tab] = this.tabs.splice(index, 1);
    tab.unsubscribe();
    tab.pendingApprovalModal?.close();
    tab.service.dispose();
    if (index < this.activeTabIndex) {
      this.activeTabIndex -= 1;
    } else if (closingActive) {
      this.activeTabIndex = Math.min(this.activeTabIndex, this.tabs.length - 1);
      // The closed tab was showing; load + render whichever tab took its place.
      this.loadActiveState();
      this.renderActiveTab();
      return;
    }
    this.syncTabStrip();
  }

  private tabLabel(tab: ChatTab): string {
    const info = tab.service.getSessionInfo();
    return info?.name?.trim() || t("chat.tab.newTitle");
  }

  /** Activate `el` on click and on Enter/Space, so non-button controls are keyboard-usable. */
  private onActivate(el: HTMLElement, handler: () => void, stopPropagation = false): void {
    el.addEventListener("click", (event) => {
      if (stopPropagation) event.stopPropagation();
      handler();
    });
    el.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      if (stopPropagation) event.stopPropagation();
      handler();
    });
  }

  /** Render the tab pills + add button, reflecting active/busy state. */
  private syncTabStrip(): void {
    if (!this.tabsEl) return;
    this.tabsEl.empty();
    this.tabs.forEach((tab, index) => {
      const active = index === this.activeTabIndex;
      const pill = this.tabsEl.createDiv({
        cls: "agentic-chat-tab",
        attr: { role: "tab", tabindex: "0", "aria-selected": String(active), "aria-label": this.tabLabel(tab), title: this.tabLabel(tab) },
      });
      pill.toggleClass("is-active", active);
      pill.createSpan({ cls: "agentic-chat-tab-num", text: String(index + 1) });
      if (tab.service.isStreaming()) pill.createSpan({ cls: "agentic-chat-tab-busy", attr: { "aria-hidden": "true" } });
      if (tab.needsApproval) {
        pill.addClass("is-needs-approval");
        pill.setAttr("title", t("chat.tab.needsApprovalTitle", { title: this.tabLabel(tab) }));
      }
      this.onActivate(pill, () => void this.switchToTab(index));
      if (this.tabs.length > 1) {
        const close = pill.createSpan({
          cls: "agentic-chat-tab-close",
          attr: { role: "button", tabindex: "0", "aria-label": t("chat.tab.close") },
        });
        setIcon(close, "x");
        this.onActivate(close, () => this.closeTab(index), true);
      }
    });
    if (this.tabs.length < MAX_TABS) {
      const add = this.tabsEl.createDiv({
        cls: "agentic-chat-tab-add",
        attr: { role: "button", tabindex: "0", "aria-label": t("chat.tab.new"), title: t("chat.tab.new") },
      });
      setIcon(add, "plus");
      this.onActivate(add, () => void this.addTab());
    }
  }

  private handleTabEvent(tab: ChatTab, event: AgentEvent): void {
    if (tab === this.activeTab) {
      this.handleAgentEvent(event);
      return;
    }
    // A background tab finishing while you're viewing another: surface it.
    if (event.type === "agent_end") {
      this.notifier.notify(
        "agentFinished",
        t("chat.tab.finished", { tab: this.tabs.indexOf(tab) + 1 }),
      );
    }
    this.syncTabStrip();
  }

  private handleTabChange(tab: ChatTab): void {
    this.syncTabStrip();
    if (tab === this.activeTab) {
      this.syncChrome();
      void this.flushQueuedPromptIfReady();
    }
  }

  private async askUserForTab(tab: ChatTab, request: AskUserRequest, signal?: AbortSignal): Promise<string> {
    const index = this.tabs.indexOf(tab);
    if (index === -1) throw new Error(t("chat.error.askTabClosed"));
    if (tab !== this.activeTab) await this.switchToTab(index);
    return await this.renderAskUserPrompt(request, signal);
  }

  /** Notify + label for background tool approvals (no auto-switch). */
  private async confirmToolCallForTab(
    tab: ChatTab,
    request: ToolApprovalRequest,
    signal?: AbortSignal,
  ): Promise<UserApprovalChoice> {
    const index = this.tabs.indexOf(tab);
    if (index === -1) throw new Error(t("chat.error.approvalTabClosed"));
    const isBackground = tab !== this.activeTab;
    const sessionLabel = t("chat.tab.label", { tab: index + 1, title: this.tabLabel(tab) });
    const labeledRequest: ToolApprovalRequest = isBackground ? { ...request, sessionLabel } : request;
    if (isBackground) {
      tab.needsApproval = true;
      this.syncTabStrip();
      this.notifier.notify(
        "approval",
        t("chat.tab.needsApproval", { session: sessionLabel, label: request.label }),
      );
    }
    const modal = new ApprovalModal(this.app, labeledRequest, () => tab.service.abort());
    tab.pendingApprovalModal = modal;
    try {
      const choice = await modal.ask(signal);
      if (applyRememberedApprovalChoice(this.plugin.settings, request.toolName, choice)) {
        await this.plugin.saveSettings();
      }
      return choice;
    } finally {
      tab.pendingApprovalModal = undefined;
      if (tab.needsApproval) {
        tab.needsApproval = false;
        this.syncTabStrip();
      }
    }
  }

  private async renderAskUserPrompt(request: AskUserRequest, signal?: AbortSignal): Promise<string> {
    this.clearEmptyState();
    const el = this.messagesEl.createDiv({ cls: ["agentic-chat-message", "agentic-chat-info", "agentic-chat-ask-user"] });
    const details = el.createEl("details", { cls: "agentic-chat-info-details" });
    details.open = true;
    details.createEl("summary", { text: t("chat.question.fromAgent") });
    const body = details.createDiv({ cls: "agentic-chat-info-body" });
    body.createDiv({ cls: "agentic-chat-ask-question", text: request.question });
    const answerState = body.createDiv({ cls: "agentic-chat-ask-state", text: t("chat.question.waiting") });
    const controls = body.createDiv({ cls: "agentic-chat-ask-controls" });
    const choices = request.choices.length ? controls.createDiv({ cls: "agentic-chat-ask-choices" }) : null;
    const textarea = controls.createEl("textarea", {
      cls: "agentic-chat-ask-input",
      attr: { rows: "3", placeholder: t("chat.input.enterAnswer") },
    });
    const submit = controls.createEl("button", { cls: ["mod-cta", "agentic-chat-ask-submit"], text: t("chat.input.sendAnswer") });

    this.scrollToBottom({ force: true });
    textarea.focus();

    return await new Promise<string>((resolve, reject) => {
      let settled = false;
      const cleanup = () => signal?.removeEventListener("abort", onAbort);
      const settle = (answer: string) => {
        const trimmed = answer.trim();
        if (!trimmed || settled) {
          textarea.focus();
          return;
        }
        settled = true;
        cleanup();
        textarea.disabled = true;
        submit.disabled = true;
        controls.addClass("is-answered");
        answerState.setText(t("chat.question.answered", { answer: trimmed }));
        el.detach();
        this.scrollToBottom({ force: true });
        resolve(trimmed);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        textarea.disabled = true;
        submit.disabled = true;
        controls.addClass("is-cancelled");
        answerState.setText(t("chat.question.cancelled"));
        reject(new Error("ask_user was cancelled."));
      };

      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      for (const choice of request.choices) {
        choices?.createEl("button", { cls: "agentic-chat-ask-choice", text: choice }).addEventListener("click", () => settle(choice));
      }
      submit.addEventListener("click", () => settle(textarea.value));
      textarea.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          settle(textarea.value);
        }
      });
    });
  }

  /** Public entry for the "New conversation" command: fresh session in the active tab. */
  async startNewConversation(): Promise<void> {
    await this.newSession();
  }

  private shortcutProtected(tab: ChatTab): boolean {
    const active = tab === this.activeTab;
    const state = tab.service.getSessionSwapState();
    return tab.service.isTurnInFlight() || !!tab.needsApproval || !!tab.pendingApprovalModal ||
      (state !== "live" && state !== "idle") ||
      !!(active ? this.inputEl.value : tab.state.draft) ||
      !!(active ? this.attachments.length : tab.state.attachments.length) ||
      !!this.localImages.get(tab)?.length ||
      (active ? this.queuedPromptArmed : tab.state.queuedPromptArmed) ||
      (active && this.promptEdit.index !== null);
  }

  /** Native UI handoff. Only original ChatTab services own these conversations. */
  async openShortcut(message: string): Promise<NativeShortcutResult> {
    if (this.closed || !this.tabs.length) throw new Error("聊天视图尚未就绪。");
    if (this.shortcutOpening) throw new Error("正在创建快捷对话，请稍候再点。");
    this.shortcutOpening = true;
    let tab: ChatTab | undefined;
    let attached = false;
    try {
      const previous = [...this.tabs], active = this.activeTab;
      if (previous.length >= MAX_TABS && this.shortcutProtected(previous[0])) {
        throw new Error("最早的聊天仍在运行、等待操作或有草稿，未关闭；请先处理该聊天。");
      }
      tab = this.pendingShortcutTab = this.createTab();
      // Do not publish this tab until creation succeeds. No UI action can swap
      // its service during creation, so the captured receipt belongs to this call.
      await tab.service.newSession();
      const info = tab.service.getSessionInfo(), token = tab.service.getSessionToken();
      if (!info?.id || previous.some(t => t.service.getSessionInfo()?.id === info.id)) throw new Error("未取得新的会话标识，未发送。");
      if (this.closed || this.activeTab !== active || this.tabs.length !== previous.length || this.tabs.some((t,i)=>t!==previous[i])) {
        throw new Error("创建期间视图已关闭或标签已切换，未发送。");
      }
      if (previous.length >= MAX_TABS && this.shortcutProtected(previous[0])) throw new Error("最早的聊天状态已变化，未关闭、未发送。");
      const retire = previous.length >= MAX_TABS ||
        (previous.length === 1 && !this.shortcutProtected(previous[0]) && previous[0].service.getMessages().length === 0);
      this.endEditing(false);
      this.saveActiveState();
      this.tabs.push(tab);
      this.activeTabIndex = this.tabs.length - 1;
      attached = true;
      this.loadActiveState();
      this.renderActiveTab();
      if (retire) this.closeTab(0); // Original close only disposes the tab, not its history.
      if (message.length === 0) return {sessionId: info.id, status: "opened"};
      this.pushHistory(message);
      const target = tab;
      let settle!: (result: NativeShortcutResult) => void;
      let finished = false;
      const receipt = new Promise<NativeShortcutResult>(resolve => { settle = result => { if (!finished) { finished=true; resolve(result); } }; });
      const off = target.service.onEvent(event => {
        if (event.type === "message_end" && event.message.role === "user") {
          settle({sessionId:info.id,status:target.service.getError()?"unknown":"submitted",error:target.service.getError()});
        }
      });
      // This is the same plain-message UI pipeline; deliberately bypass submit's
      // slash-command / standing-instruction parsing. No prompt prefix is added.
      void this.sendPrompt(message, {tab:target,token}).then(() => {
        settle({sessionId:info.id,status:"not_sent",error:target.service.getError() ?? "未确认消息进入新会话，请在聊天中查看；不会自动重发。"});
      }, error => {
        if (this.isLiveTab(target)) this.renderErrorMessage(error instanceof Error?error.message:String(error));
        settle({sessionId:info.id,status:"unknown",error:"发送未确认，请在新对话中查看；不会自动重发。"});
      });
      try { return await receipt; } finally { off(); }
    } finally {
      if (!attached && tab) { tab.unsubscribe(); tab.service.abort(); tab.service.dispose(); }
      this.pendingShortcutTab = undefined;
      this.shortcutOpening = false;
    }
  }

  private buildLayout(): void {
    const root = this.contentEl;
    root.empty();
    root.addClass("agentic-chat-view");

    this.messagesEl = root.createDiv({ cls: "agentic-chat-messages" });
    this.registerDomEvent(this.messagesEl, "wheel", () => this.markUserScrollIntent());
    this.registerDomEvent(this.messagesEl, "touchmove", () => this.markUserScrollIntent());
    this.registerDomEvent(this.messagesEl, "pointerdown", () => this.markUserScrollIntent());
    this.registerDomEvent(this.messagesEl, "keydown", () => this.markUserScrollIntent());
    this.registerDomEvent(this.messagesEl, "scroll", () => this.updateScrollPinning());
    this.renderEmptyState();

    const composer = root.createDiv({ cls: "agentic-chat-composer" });

    // Nav row above the input card: tab pills on the left (switch between up to
    // MAX_TABS independent sessions), header actions on the right (C4 / design ref).
    const tabsRow = composer.createDiv({ cls: "agentic-chat-tabs-row" });
    this.tabsEl = tabsRow.createDiv({ cls: "agentic-chat-tabs", attr: { role: "tablist" } });
    const headerActions = tabsRow.createDiv({ cls: "agentic-chat-tab-actions" });
    const newChatButton = headerActions.createEl("button", {
      cls: "clickable-icon",
      attr: { "aria-label": t("chat.tab.newChat") },
    });
    setIcon(newChatButton, "square-pen");
    newChatButton.addEventListener("click", () => void this.newSession());
    const historyButton = headerActions.createEl("button", {
      cls: "clickable-icon",
      attr: { "aria-label": t("chat.tab.history") },
    });
    setIcon(historyButton, "history");
    historyButton.addEventListener("click", () => void this.createSessionWorkflow().run(""));

    this.planTrackerEl = composer.createDiv({
      cls: "agentic-chat-plan-tracker",
      attr: { "aria-label": t("chat.tab.plan") },
    });
    this.planTrackerEl.hide();

    // The single bordered input card: context row (chips) + textarea + bottom toolbar
    // all live *inside* one rectangle, instead of stacked around a bordered textarea.
    const field = composer.createDiv({ cls: "agentic-chat-field" });
    this.fieldEl = field;
    this.chipsEl = field.createDiv({ cls: "agentic-chat-chips" });

    const inputWrap = field.createDiv({ cls: "agentic-chat-input-wrap" });
    this.inputEl = inputWrap.createEl("textarea", {
      cls: "agentic-chat-input",
      attr: { rows: Platform.isMobile ? "1" : "3", enterkeyhint: Platform.isMobile ? "enter" : "send", placeholder: t("chat.input.placeholder") },
    });
    window.requestAnimationFrame(() => this.resizeInput());
    this.menu = new AutocompleteMenu(
      composer,
      (item) => this.chooseAutocomplete(item),
      () => this.fieldEl,
    );
    this.inputEl.addEventListener("keydown", (event) => {
      if (preserveComposerKey(event, Platform.isMobile)) return;
      if (this.menu.handleKey(event)) return;
      if (event.key === "Escape" && this.promptEdit.isEditing) {
        event.preventDefault();
        this.cancelEditing();
        return;
      }
      if (event.key === "ArrowUp" && this.recallHistory(-1)) {
        event.preventDefault();
        return;
      }
      if (event.key === "ArrowDown" && this.recallHistory(1)) {
        event.preventDefault();
        return;
      }
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        void this.submit();
      }
    });
    // Real user typing both refreshes autocomplete and abandons history navigation.
    // Programmatic value changes (recall) set `.value` directly without an input event.
    this.inputEl.addEventListener("input", (event) => {
      this.bumpComposerRevision();
      this.resizeInput();
      this.resetHistoryNav();
      // Composition (IME) inputs may briefly leave the value empty; don't drop a
      // queued prompt mid-composition — the trailing non-composing input event
      // reconciles the state.
      if (this.queuedPromptArmed && !(event instanceof InputEvent && event.isComposing)) {
        const text = this.inputEl.value.trim();
        if (!text) {
          this.queuedPromptArmed = false;
          this.statusEl.setText("");
          this.syncChrome();
          this.renderChips();
        } else if (text !== this.pendingChipPreview) {
          this.renderChips();
        }
      }
      this.scheduleAutocomplete();
    });
    this.inputEl.addEventListener("click", () => this.scheduleAutocomplete());
    this.inputEl.addEventListener("focus", () => this.scheduleAndroidViewportSync());
    this.inputEl.addEventListener("keyup", (event) => {
      if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) this.scheduleAutocomplete();
    });
    this.inputEl.addEventListener("blur", () => {
      this.cancelAutocomplete();
      this.menu.hide();
    });

    // Bottom toolbar (in-card): model+effort pill · context on the left; the
    // Safe ↔ YOLO segmented toggle (+ sticky plan badge) on the right — design ref.
    const toolbar = field.createDiv({ cls: "agentic-chat-toolbar" });
    const toolbarLeft = toolbar.createDiv({ cls: "agentic-chat-toolbar-left" });

    const imagePicker = toolbarLeft.createEl("input", {
      attr: { type: "file", accept: "image/png,image/jpeg,image/webp,image/gif", multiple: "" },
    });
    imagePicker.hide();
    const addImage = toolbarLeft.createEl("button", {
      cls: "clickable-icon", attr: { type: "button", "aria-label": "添加图片", title: "添加图片" },
    });
    setIcon(addImage, "image-plus");
    addImage.addEventListener("click", () => imagePicker.click());
    imagePicker.addEventListener("change", () => {
      const files = Array.from(imagePicker.files ?? []);
      imagePicker.value = "";
      void this.pickImages(files, this.activeTab);
    });

    // Model + reasoning effort share ONE two-sided pill: model on the left, the
    // effort level value on the right (no "Effort" label — the value is enough).
    const modelGroup = toolbarLeft.createDiv({ cls: "agentic-chat-model" });
    this.modelPillEl = modelGroup.createDiv({
      cls: "agentic-chat-model-pill",
      attr: { "aria-label": t("model.switch") },
    });
    this.modelPillEl.addEventListener("click", () => void this.switchModel());
    modelGroup.createSpan({ cls: "agentic-chat-model-divider", attr: { "aria-hidden": "true" } });

    // Effort knob: click cycles the persisted reasoning level.
    this.effortKnobEl = modelGroup.createDiv({
      cls: "agentic-chat-effort",
      attr: { role: "button", tabindex: "0" },
    });
    this.effortKnobEl.addEventListener("click", () => void this.cycleEffort());
    this.effortKnobEl.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        void this.cycleEffort();
      }
    });

    this.contextBarEl = toolbarLeft.createEl("progress", {
      cls: "agentic-chat-ctx-bar",
      attr: { "aria-label": t("chat.context.used"), max: "100", value: "0" },
    });
    this.contextPercentEl = toolbarLeft.createSpan({ cls: "agentic-chat-ctx-percent" });
    this.contextBarEl.hide();
    this.contextPercentEl.hide();

    const toolbarRight = toolbar.createDiv({ cls: "agentic-chat-toolbar-right" });

    // Single Safe ↔ YOLO permission toggle as a segmented pill (beautifului
    // Prompt Bar pattern); the ask/plan/agent dropdown is retired.
    this.modeToggleEl = toolbarRight.createDiv({
      cls: "agentic-chat-mode-toggle",
      attr: { role: "switch", tabindex: "0", "aria-label": t("chat.mode.toggle"), "aria-checked": "false" },
    });
    this.modeToggleEl.createSpan({ cls: "agentic-chat-mode-seg", text: t("mode.safe") });
    this.modeToggleEl.createSpan({ cls: "agentic-chat-mode-seg", text: t("mode.yolo") });
    this.modeToggleEl.setAttr(
      "title",
      t("chat.mode.toggleTitle"),
    );
    const toggleMode = () => {
      // setMode is the single gate: it refuses while streaming and enforces the
      // plan→yolo check. The toggle itself must not silently swallow clicks.
      const target = this.plugin.settings.mode === "yolo" ? "safe" : "yolo";
      void this.setMode(target);
    };
    this.modeToggleEl.addEventListener("click", toggleMode);
    this.modeToggleEl.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        toggleMode();
      }
    });

    // Plan is sticky (/plan); show a clear indicator while it's active. Click aborts.
    this.planBadgeEl = toolbarRight.createDiv({
      cls: "agentic-chat-plan-badge",
      attr: { "aria-label": t("chat.plan.activeTitle") },
    });
    const planIcon = this.planBadgeEl.createSpan({ cls: "agentic-chat-plan-badge-icon" });
    setIcon(planIcon, MODES.plan.icon);
    this.planBadgeEl.createSpan({ text: t("mode.plan") });
    this.planBadgeEl.addEventListener("click", () => void this.exitPlanMode());
    this.planBadgeEl.hide();

    this.workingEl = toolbarRight.createDiv({ cls: "agentic-chat-working", attr: { "aria-hidden": "true" } });
    this.workingEl.hide();
    this.statusEl = toolbarRight.createDiv({ cls: "agentic-chat-status" });
    this.stopButton = toolbarRight.createEl("button", { cls: ["agentic-chat-stop", "mod-warning"], text: t("common.stop") });
    this.stopButton.hide();
    this.stopButton.addEventListener("click", () => this.service.abort());
    this.sendButton = toolbarRight.createEl("button", { cls: ["agentic-chat-send", "mod-cta"], text: t("common.send") });
    this.sendButton.addEventListener("click", () => void this.submit());

    // Token/cost readout on its own muted line; hidden until there's usage.
    this.usageEl = composer.createDiv({ cls: "agentic-chat-usage" });

    // Dragging a note onto the composer should attach it as context, not open it.
    this.registerDomEvent(composer, "dragover", (event) => {
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    });
    this.registerDomEvent(composer, "drop", (event) => this.handleDrop(event));
  }

  /**
   * Turn dropped notes/folders into context attachments instead of opening them.
   * Multi-select drops are supported — every dragged entry attaches at once. Only
   * real vault entries are intercepted; otherwise the drop falls through to Obsidian.
   */
  private handleDrop(event: DragEvent): void {
    const entries = this.resolveDroppedEntries(event);
    if (!entries.length) return;
    event.preventDefault();
    event.stopPropagation();
    // Count vision-blocked images across the whole batch so we post one aggregated
    // notice instead of one toast per file (the single-entry addAttachment path
    // still self-notifies for non-drop attachers).
    let skippedImages = 0;
    for (const entry of entries) {
      const path = entry instanceof TFolder ? `${FOLDER_PREFIX}${entry.path}` : entry.path;
      if (isImagePath(path) && !this.service.supportsImages()) {
        skippedImages++;
        continue;
      }
      this.pushAttachment(path);
    }
    if (skippedImages > 0) {
      new Notice(
        skippedImages === 1
          ? t("chat.model.visionRequired")
          : `${skippedImages} images skipped — this model can't read images. Switch to a vision model.`,
      );
    }
  }

  /**
   * Resolve a drop to the vault files/folders it carries. Obsidian's file-explorer
   * and editor drags no longer put an `obsidian://` URL on the dataTransfer, so we
   * first ask the internal drag manager for the entries being dragged (a single
   * `file` or a multi-select `files` array), then fall back to parsing a path/URL
   * out of the drop payload (external or older drags, single entry only).
   */
  private resolveDroppedEntries(event: DragEvent): Array<TFile | TFolder> {
    const dragManager = (this.app as unknown as { dragManager?: ObsidianDragManager }).dragManager;
    const dragged = dragManager?.draggable;
    const candidates: unknown[] = [];
    if (dragged?.file) candidates.push(dragged.file);
    if (Array.isArray(dragged?.files)) candidates.push(...dragged.files);
    const fromDrag = candidates.filter(
      (entry): entry is TFile | TFolder => entry instanceof TFile || entry instanceof TFolder,
    );
    if (fromDrag.length) return fromDrag;

    const data =
      event.dataTransfer?.getData("text/plain") || event.dataTransfer?.getData("text/uri-list") || "";
    const path = parseDroppedVaultPath(data, this.app.vault.getName());
    if (!path) return [];
    const file = this.app.vault.getAbstractFileByPath(path);
    return file instanceof TFile || file instanceof TFolder ? [file] : [];
  }

  private renderEmptyState(): void {
    this.emptyStateEl = this.messagesEl.createDiv({ cls: "agentic-chat-empty" });
    const icon = this.emptyStateEl.createDiv({ cls: "agentic-chat-empty-icon" });
    setIcon(icon, "bot");
    this.emptyStateEl.createDiv({
      cls: "agentic-chat-empty-text",
      text: t("chat.empty.help"),
    });
    // Suggested prompts fill the empty surface with a low-effort starting point
    // (teaches / and @ without a manual) instead of a big vertical void.
    const suggestions = [
      t("chat.empty.suggestionRead"),
      t("chat.empty.suggestionWeek"),
      t("chat.empty.suggestionOverview"),
    ];
    const row = this.emptyStateEl.createDiv({ cls: "agentic-chat-empty-suggestions" });
    for (const suggestion of suggestions) {
      const chip = row.createEl("button", { cls: "agentic-chat-empty-suggestion", text: suggestion });
      chip.addEventListener("click", () => {
        this.bumpComposerRevision();
        this.inputEl.value = suggestion;
        void this.submit();
      });
    }
  }

  private clearEmptyState(): void {
    this.emptyStateEl?.detach();
    this.emptyStateEl = null;
  }

  // --- autocomplete (slash commands, skills, @-mentions) ---

  private autocompleteTimer: number | null = null;

  /**
   * Debounced recompute for typing/caret events, so a fast typist (or a large
   * vault's mention scan) doesn't re-filter on every keystroke. Picking an item
   * calls {@link updateAutocomplete} directly for an instant reopen.
   */
  private scheduleAutocomplete(): void {
    this.cancelAutocomplete();
    this.autocompleteTimer = window.setTimeout(() => {
      this.autocompleteTimer = null;
      this.updateAutocomplete();
    }, 120);
  }

  private cancelAutocomplete(): void {
    if (this.autocompleteTimer !== null) {
      window.clearTimeout(this.autocompleteTimer);
      this.autocompleteTimer = null;
    }
  }

  private updateAutocomplete(): void {
    if (this.service.isStreaming()) {
      this.menu.hide();
      return;
    }
    const text = this.inputEl.value;
    const caret = this.inputEl.selectionStart ?? text.length;
    const query = detectQuery(text, caret);
    if (!query) {
      this.activeQuery = null;
      this.menu.hide();
      return;
    }
    this.activeQuery = query;
    this.menu.show(
      suggest(query, {
        commands: visibleCommands(),
        skills: this.service.getSkills(),
        files: query.kind === "mention" ? this.mentionCandidates() : [],
      }),
    );
  }

  private chooseAutocomplete(item: AcItem): void {
    if (!this.activeQuery) return;
    const result = resolve(this.inputEl.value, this.activeQuery, item);
    this.bumpComposerRevision();
    this.inputEl.value = result.text;
    this.inputEl.setSelectionRange(result.caret, result.caret);
    this.inputEl.focus();
    if (result.attach) this.addAttachment(result.attach);
    this.activeQuery = null;
    // Re-evaluate so e.g. completing "/skill " immediately offers the skill list.
    this.updateAutocomplete();
  }

  /** All notes and folders as mention candidates, cached until the vault changes. */
  private mentionCandidates(): MentionCandidate[] {
    if (this.mentionCache) return this.mentionCache;
    const candidates: MentionCandidate[] = [];
    for (const file of this.app.vault.getAllLoadedFiles()) {
      if (file instanceof TFolder) {
        if (file.path && file.path !== "/") candidates.push({ path: file.path, type: "folder" });
      } else if (file instanceof TFile) {
        candidates.push({ path: file.path, type: "file", name: file.basename });
      }
    }
    this.mentionCache = candidates;
    return candidates;
  }

  // --- composer controls (Safe ↔ YOLO toggle + sticky plan) ---
  // S4: all mode mutations (toggle, /config, /plan, settings tab) funnel through
  // validateModeTransition + resolveModeTransition so the four surfaces stay
  // atomically in sync (Codex ThreadSettingsOverrides pattern).

  private async setMode(mode: AgentMode): Promise<boolean> {
    const current = this.plugin.settings.mode;
    const blocked = validateModeTransition(
      current,
      mode,
      this.plugin.isAnyViewStreaming() || this.isAnyTabStreaming(),
      this.modeBeforePlan,
    );
    if (blocked) {
      if (current !== mode) this.renderErrorMessage(blocked);
      return false;
    }
    if (current === mode) return false;
    const transition = resolveModeTransition(current, mode, this.modeBeforePlan);
    if (!transition) return false;
    this.plugin.settings.mode = transition.nextMode;
    this.modeBeforePlan = transition.nextPrevious;
    await this.plugin.saveSettings();
    // Repaint the whole chrome so the Safe↔YOLO segment + aria-checked flip
    // instantly after the mode lands on disk (syncChrome calls syncControls).
    this.syncChrome();
    return true;
  }

  /** S4: external callers (settings tab) route through the active view so modeBeforePlan stays coherent. */
  async requestModeChange(mode: AgentMode): Promise<boolean> {
    return this.setMode(mode);
  }

  /** `/plan`: enter sticky read-only plan mode, remembering the posture to restore. */
  private async enterPlanMode(): Promise<void> {
    const blocked = validateModeTransition(
      this.plugin.settings.mode,
      "plan",
      this.plugin.isAnyViewStreaming() || this.isAnyTabStreaming(),
      this.modeBeforePlan,
    );
    if (blocked) {
      this.renderErrorMessage(blocked);
      return;
    }
    const transition = enterPlan(this.plugin.settings.mode);
    if (!transition) {
      this.renderInfoMessage(t("mode.plan"), [[t("mode.plan"), t("chat.plan.already")]]);
      return;
    }
    this.clearEmptyState();
    // Let setMode own the atomic modeBeforePlan mutation to avoid a racy half-write if streaming starts between validates.
    if (await this.setMode("plan")) {
      this.renderInfoMessage(t("mode.plan"), [[MODES.plan.label, MODES.plan.description]]);
    }
  }

  /** Leave plan mode, restoring the Safe/YOLO posture in effect before /plan. */
  private async exitPlanMode(): Promise<void> {
    if (this.plugin.settings.mode !== "plan") {
      this.renderInfoMessage(t("mode.plan"), [[t("mode.plan"), t("chat.plan.notActive")]]);
      return;
    }
    const target = exitPlan(this.modeBeforePlan);
    const blocked = validateModeTransition(
      "plan",
      target,
      this.plugin.isAnyViewStreaming() || this.isAnyTabStreaming(),
      this.modeBeforePlan,
    );
    if (blocked) {
      this.renderErrorMessage(blocked);
      return;
    }
    this.clearEmptyState();
    // Do not clear modeBeforePlan before setMode — resolveModeTransition owns it atomically.
    if (await this.setMode(target)) {
      this.renderInfoMessage(t("chat.status.mode"), [[MODES[target].label, MODES[target].description]]);
    }
  }

  /** Whether the current tab's agent is streaming — exposed for the plugin's S4 broadcast. */
  knowledgeParticipants(): Array<{ isTurnInFlight(): boolean; resetKnowledgeContext(): void }> {
    return [...this.tabs.map(tab => tab.service), {
      isTurnInFlight: () => this.knowledgePreparations > 0 || this.flushingQueuedPrompt || this.tabs.some(tab => {
        const swap = tab.service.getSessionSwapState();
        return !!tab.needsApproval || !!tab.pendingApprovalModal || (swap !== "live" && swap !== "idle") ||
          (tab === this.activeTab ? this.queuedPromptArmed : tab.state.queuedPromptArmed);
      }),
      resetKnowledgeContext: () => {
        this.activeNoteCache.clear(); this.contextCache.clear();
        for (const tab of this.tabs) { tab.state.activeNoteCache.clear(); tab.state.contextCache.clear(); }
      },
    }];
  }

  isStreaming(): boolean {
    return this.isAnyTabStreaming();
  }

  /** A mobile migration may close an idle single-tab leaf after copying its draft. */
  canCloseForMobileMove(): boolean {
    return !this.closed && this.tabs.length === 1 && !this.shortcutProtected(this.tabs[0]);
  }

  /** Preserve an unsent draft when moving a legacy sidebar view into a root tab. */
  copyComposerDraftTo(target: ChatView): void {
    if (!this.inputEl || !target.inputEl) return;
    target.setComposerValueQuiet(this.inputEl.value);
    target.resizeInput();
    target.inputEl.focus();
  }

  /** Whether any tab in this leaf is streaming — covers background tabs for the settings gate. */
  private isAnyTabStreaming(): boolean {
    for (const tab of this.tabs) {
      if (tab.service.isStreaming()) return true;
    }
    return false;
  }

  /** S4: called by the plugin after any persisted mode change (e.g. settings tab) so every leaf reflects the single source atomically. */
  refreshModeFromSettings(): void {
    // Keep the sticky-plan memory coherent: leaving plan via another surface must clear it,
    // entering plan via another surface must seed it when we have no history.
    if (this.plugin.settings.mode !== "plan" && this.modeBeforePlan !== null) {
      this.modeBeforePlan = null;
    }
    if (this.plugin.settings.mode === "plan" && this.modeBeforePlan === null) {
      // Entered via settings tab which has no per-view memory — default restore is safe.
      this.modeBeforePlan = "safe";
    }
    this.syncChrome();
  }

  private async setOutputStyle(style: OutputStyle): Promise<void> {
    if (this.service.isStreaming()) return;
    if (this.plugin.settings.outputStyle === style) return;
    this.plugin.settings.outputStyle = style;
    await this.plugin.saveSettings();
    this.syncControls();
  }

  /**
   * Reflect settings (e.g. changed via /config, /plan, or the settings tab) back into
   * the composer toggle, and disable it while the agent is streaming or in plan mode so
   * the posture can't drift from the prompt/policy the in-flight turn started under.
   */
  private syncControls(): void {
    if (!this.modeToggleEl) return;
    const { settings } = this.plugin;
    const streaming = this.plugin.isAnyViewStreaming() || this.isAnyTabStreaming();
    const planning = settings.mode === "plan";
    this.modeToggleEl.toggleClass("is-active", settings.mode === "yolo");
    this.modeToggleEl.toggleClass("is-planning", planning);
    this.modeToggleEl.toggleClass("is-disabled", streaming || planning);
    this.modeToggleEl.setAttr("aria-checked", String(settings.mode === "yolo"));
    this.planBadgeEl.toggle(planning);
    // Effort can't change mid-turn (it would disagree with the in-flight request).
    this.effortKnobEl?.toggleClass("is-disabled", streaming);
  }

  // --- chrome (header pill, usage, running state) ---

  private syncChrome(): void {
    const { settings } = this.plugin;
    this.syncControls();
    this.modelPillEl.empty();
    const modelPill = buildModelPillState({
      provider: settings.provider,
      activeModelId: activeModelId(settings),
      overrideModelId: this.service.getModelOverride(),
    });
    this.modelPillEl.toggleClass("is-override", modelPill.isOverride);
    // Full slug in the tooltip; the pill shows a short label since OpenRouter ids are long.
    this.modelPillEl.setAttr("title", modelPill.title);
    if (modelPill.isOverride) this.modelPillEl.createSpan({ cls: "agentic-chat-model-provider", text: modelPill.providerLabel });
    this.modelPillEl.createSpan({ cls: "agentic-chat-model-name", text: modelPill.shortModel });
    this.syncEffortKnob();
    this.renderPlanTrackerPanel();

    const fraction = this.service.getContextFraction();
    this.renderUsageChrome();
    this.syncContextBar(fraction);

    const error = this.service.getError();
    this.setRunning(this.service.isStreaming());
    if (error && !this.service.isStreaming()) this.statusEl.setText("");
    this.checkUsageNotifications();
  }

  /**
   * Render the bottom usage line for the CURRENT turn only (Claude Code style):
   * collapsed `5.7k tokens · 86% cache · $0.17`, with the full per-turn detail in
   * the hover tooltip. Session-wide cumulative totals are dropped from the chrome
   * line (they still drive the cost/context notifications).
   */
  private renderUsageChrome(): void {
    const el = this.usageEl;
    el.empty();
    const turn = this.lastTurnUsage;
    const session = this.service.getSessionUsage();
    if (!turn || session.totalTokens === 0) {
      el.hide();
      return;
    }
    el.show();
    el.setAttr("title", `${formatUsage(turn)} · current turn`);
    const parts = buildTurnUsageChromeParts(turn);
    parts.forEach((part, index) => {
      if (index > 0) el.createSpan({ text: " · " });
      const span = el.createSpan({ text: part.text });
      if (part.cls) for (const cls of part.cls.split(" ")) if (cls) span.addClass(cls);
    });
  }

  /** Glanceable color-coded context-window fill bar; hidden until usage is known. */
  private syncContextBar(fraction: number | undefined): void {
    if (fraction === undefined) {
      this.contextBarEl.hide();
      this.contextPercentEl.hide();
      return;
    }
    const percent = contextPercent(fraction);
    this.contextBarEl.show();
    this.contextPercentEl.show();
    this.contextBarEl.setAttr("aria-label", t("chat.context.percent", { percent }));
    this.contextBarEl.value = percent;
    // Drive the CSS arc/gauge fill (conic-gradient ring) off the same percent
    // the helpers already compute — no new logic, just expose it to the style.
    this.contextBarEl.style.setProperty("--ctx-pct", String(percent));
    this.contextBarEl.removeClasses(["is-ok", "is-warn", "is-high"]);
    this.contextBarEl.addClass(`is-${contextLevel(fraction)}`);
    this.contextPercentEl.setText(`${percent}%`);
    this.contextPercentEl.removeClasses(["is-ok", "is-warn", "is-high"]);
    this.contextPercentEl.addClass(`is-${contextLevel(fraction)}`);
  }

  /** Fire one-shot background toasts as the context window fills or cost crosses the cap. */
  private checkUsageNotifications(): void {
    if (this.muteNotifications) return;
    const compactions = this.service.getCompactionCount();
    if (compactions > this.lastCompactionCount) {
      this.lastCompactionCount = compactions;
      // The window just freed up; re-arm the fill warnings for the next climb.
      this.notifiedContext = new Set<number>();
      this.notifier.notify("contextWindow", t("chat.status.compacted"));
    }
    const fraction = this.service.getContextFraction();
    if (fraction !== undefined) {
      const crossed = highestUnnotifiedThreshold(fraction, CONTEXT_THRESHOLDS, this.notifiedContext);
      if (crossed !== null) {
        this.notifiedContext.add(crossed);
        this.notifier.notify(
          "contextWindow",
          t("chat.status.contextFull", { percent: Math.round(crossed * 100) }),
        );
      }
    }
    const cap = this.plugin.settings.notifications.costAlertUsd;
    if (cap > 0 && !this.notifiedCost) {
      const cost = this.service.getSessionUsage().cost?.total ?? 0;
      if (cost >= cap) {
        this.notifiedCost = true;
        this.notifier.notify(
          "cost",
          t("chat.status.costAlert", { cost: cost.toFixed(2), cap: cap.toFixed(2) }),
        );
      }
    }
    this.checkToolBudgetNotification();
  }

  private checkToolBudgetNotification(): void {
    const toolBudget = this.service.getRuntimeDiagnostics().toolBudget;
    const key = toolBudgetNotificationKey(toolBudget);
    if (key === null) return;
    if (key === this.notifiedToolBudgetKey) return;
    this.notifiedToolBudgetKey = key;
    this.notifier.notify("info", t("chat.status.agentError", { message: formatToolBudgetDiagnostic(toolBudget) }));
  }

  /** Notify when a turn finishes while the user is working elsewhere. */
  private notifyTurnComplete(): void {
    if (this.app.workspace.getActiveViewOfType(ChatView) === this) return;
    this.notifier.notify("agentFinished", t("notifications.agentFinished"));
  }

  private setRunning(running: boolean): void {
    this.sendButton.disabled = false;
    let sendLabel: string;
    if (running) {
      sendLabel = t(this.queuedPromptArmed ? "chat.send.update" : "chat.send.queue");
    } else {
      sendLabel = t("common.send");
    }
    this.sendButton.setText(sendLabel);
    if (running) {
      this.stopButton.show();
      this.workingEl.show();
    } else {
      this.stopButton.hide();
      this.workingEl.hide();
      this.statusEl.setText("");
    }
  }

  // --- submission + slash commands ---

  private localImages = new WeakMap<ChatTab, LocalImageAttachment[]>();
  private imageSendBusy = false;
  private composerRevision = new WeakMap<ChatTab, number>();
  private imageReads = 0;

  private async pickImages(files: File[], tab: ChatTab): Promise<void> {
    const pending = this.localImages.get(tab) ?? [];
    this.localImages.set(tab, pending);
    this.imageReads++;
    for (const file of files) {
      try {
        const image = await readLocalImage(file);
        const preview = new Image();
        preview.src = `data:${image.mimeType};base64,${image.data}`;
        try { await preview.decode(); } catch { throw new Error(`图片无法解码：${file.name}`); }
        if (pending.some((item) => item.data === image.data)) continue;
        if (pending.length >= 4) throw new Error("最多添加 4 张图片");
        if (pending.reduce((sum, item) => sum + item.size, image.size) > 20 * 1024 * 1024) {
          throw new Error("图片总大小不能超过 20 MB");
        }
        pending.push(image);
      } catch (error) {
        new Notice(error instanceof Error ? error.message : "图片读取失败");
      }
    }
    this.imageReads--;
    if (this.activeTab === tab) this.renderChips();
  }

  private async sendLocalImages(text: string): Promise<void> {
    if (this.imageSendBusy) return;
    if (this.imageReads) { new Notice("图片正在读取，请稍后发送"); return; }
    const tab = this.activeTab;
    const service = tab.service;
    if (service.isStreaming() || service.isTurnInFlight()) {
      new Notice("请等待当前回复结束后发送图片");
      return;
    }
    if (!service.supportsImages()) {
      new Notice("当前模型不支持图片，请手动选择支持视觉的模型");
      return;
    }
    if (this.promptEdit.isEditing || text.startsWith("/") || text.startsWith("#")) {
      new Notice("图片请作为普通新消息发送，可同时输入说明文字");
      return;
    }
    const images = [...(this.localImages.get(tab) ?? [])];
    const revision = this.composerRevision.get(tab) ?? 0;
    const rawDraft = this.inputEl.value;
    let accepted = false;
    const activeNoteCache = this.activeNoteCache;
    const contextCache = this.contextCache;
    this.imageSendBusy = true;
    try {
      const prepared = await this.preparePromptSend(tab, service, this.activeNoteCache,
        this.contextCache, [...this.attachments], this.effectiveActiveNote(), text || "请分析这些图片。");
      if (!prepared) return;
      if (!service.supportsImages()) throw new Error("当前模型不支持图片");
      await service.sendPrompt(prepared.prompt, [...prepared.images,
        ...images.map(({ data, mimeType }): ImageContent => ({ type: "image", data, mimeType }))], prepared.sessionToken, false, () => {
        if (accepted) return;
        accepted = true;
        this.localImages.set(tab, (this.localImages.get(tab) ?? []).filter(item => !images.includes(item)));
        activeNoteCache?.commitPending();
        contextCache?.commit();
        const unchanged = (this.composerRevision.get(tab) ?? 0) === revision;
        if (this.isLiveTab(tab)) {
          if (unchanged && this.inputEl.value === rawDraft) this.clearComposer();
          this.lastSentPrompt = prepared.prompt;
          this.lastSentDisplay = text;
          this.pushHistory(text);
          this.renderChips();
        } else {
          if (unchanged && tab.state.draft === rawDraft) tab.state.draft = "";
          tab.state.lastSentPrompt = prepared.prompt;
          tab.state.lastSentDisplay = text;
        }
      });
      if (!accepted) throw new Error(service.getError() || "图片消息未接收");
      if (this.isLiveTab(tab)) this.showServiceError();
    } catch (error) {
      if (!accepted) {
        this.discardPendingSend(activeNoteCache, contextCache);
        new Notice(`发送失败，文字和图片草稿已保留：${error instanceof Error ? error.message : "未知错误"}`);
      } else if (this.isLiveTab(tab)) {
        this.showServiceError();
      }
    } finally {
      this.imageSendBusy = false;
    }
  }

  private async submit(): Promise<void> {
    this.cancelAutocomplete();
    this.menu.hide();
    const text = this.inputEl.value.trim();
    if (this.localImages.get(this.activeTab)?.length) {
      await this.sendLocalImages(text);
      return;
    }
    if (!text) return;

    const editIndex = this.promptEdit.index;
    this.endEditing(false);

    if (this.service.isStreaming()) {
      if (parseStreamingSteering(text)) {
        this.pushHistory(text);
        this.clearComposer();
        await this.sendSteeringPrompt(text);
        return;
      }
      if (text.startsWith("#")) {
      this.renderErrorMessage(t("chat.waiter.instruction"));
        return;
      }
      if (text.startsWith("/")) {
      this.renderErrorMessage(t("chat.wait.finishBeforeCommand"));
        return;
      }
      this.queueComposerPrompt();
      return;
    }

    // The guard closes the window between "not streaming" and "prompt started".
    if (this.service.isTurnInFlight()) {
      this.statusEl.setText(t("chat.status.turnStarting"));
      return;
    }

    this.pushHistory(text);
    if (text.startsWith("#")) {
      this.clearComposer();
      await this.captureInlineInstruction(text);
      return;
    }
    if (text.startsWith("/")) {
      this.clearComposer();
      const handled = await this.handleSlashCommand(text);
      if (handled) {
        return;
      }
    }
    this.clearComposer();
    if (editIndex !== null) {
      await this.editAndResend(editIndex, text);
      return;
    }
    await this.sendPrompt(text);
  }

  private bumpComposerRevision(): void {
    const tab = this.activeTab;
    this.composerRevision.set(tab, (this.composerRevision.get(tab) ?? 0) + 1);
  }

  private clearComposer(): void {
    this.bumpComposerRevision();
    this.inputEl.value = "";
    this.resizeInput();
  }

  private queueComposerPrompt(): void {
    this.queuedPromptArmed = true;
    this.statusEl.setText(t("chat.status.queued"));
    this.renderChips();
    this.syncChrome();
  }

  private async flushQueuedPromptIfReady(): Promise<void> {
    // A swap may notify listeners while it is still activating. Flushing then
    // would send the old draft into the session that is being installed.
    const swapState = this.service.getSessionSwapState();
    if (swapState !== "idle" && swapState !== "live") return;
    if (!this.queuedPromptArmed || this.flushingQueuedPrompt || this.service.isStreaming()) return;
    const text = this.inputEl.value.trim();
    this.queuedPromptArmed = false;
    this.renderChips();
    if (!text) {
      this.syncChrome();
      return;
    }
    this.flushingQueuedPrompt = true;
    try {
      this.pushHistory(text);
      this.clearComposer();
      await this.sendPrompt(text);
    } finally {
      this.flushingQueuedPrompt = false;
      this.renderChips();
      this.syncChrome();
    }
  }

  // --- prompt editing (rewrite a sent user turn) ---

  /** Load a sent prompt back into the composer for rewriting. */
  private beginEdit(index: number, displayText: string, el: HTMLElement): void {
    if (this.service.isStreaming()) return;
    // Re-clicking the turn already being edited must not reset the composer and
    // discard the user's in-progress changes.
    const edit = this.promptEdit.begin(index, this.inputEl.value);
    if (!edit.started) return;
    this.clearEditingHighlight();
    this.editingEl = el;
    el.addClass("is-editing");
    this.setComposerValue(displayText);
    this.inputEl.focus();
    this.inputEl.setSelectionRange(displayText.length, displayText.length);
    this.statusEl.setText(t("chat.status.editing"));
  }

  /** Cancel an in-progress edit, restoring the draft the user had before editing. */
  private cancelEditing(): void {
    this.endEditing(true);
  }

  /** Clear editing state. `restoreDraft` puts back the pre-edit composer draft. */
  private endEditing(restoreDraft: boolean): void {
    const edit = this.promptEdit.end(restoreDraft);
    if (!edit.ended) return;
    this.clearEditingHighlight();
    if (edit.draftToRestore !== null) this.setComposerValue(edit.draftToRestore);
    this.statusEl.setText("");
  }

  /** Set the composer text and notify input listeners (autocomplete) of the change. */
  private setComposerValue(value: string): void {
    this.inputEl.value = value;
    this.inputEl.dispatchEvent(new Event("input"));
  }

  // --- command history (shell-style up/down recall) ---

  /** Record a submitted message, skipping consecutive duplicates, then reset navigation. */
  private pushHistory(text: string): void {
    this.composerHistory.record(text);
  }

  private resetHistoryNav(): void {
    this.composerHistory.resetNavigation();
  }

  /**
   * Cycle the composer through sent-message history. `direction` is -1 (older,
   * ArrowUp) or +1 (newer, ArrowDown). Only acts when the caret is on the edge
   * line in that direction, so arrow keys still move within a multi-line draft.
   * Returns true when it consumed the key.
   */
  private recallHistory(direction: -1 | 1): boolean {
    if (this.promptEdit.isEditing) return false;
    const result = this.composerHistory.recall(direction, {
      value: this.inputEl.value,
      selectionStart: this.inputEl.selectionStart,
      selectionEnd: this.inputEl.selectionEnd,
    });
    if (!result.handled) return false;
    if (result.value !== undefined) this.setComposerValueQuiet(result.value);
    return true;
  }

  /**
   * Set the composer value WITHOUT dispatching an input event, so history recall
   * doesn't reset its own navigation state. Places the caret at the end and hides
   * the autocomplete menu.
   */
  private setComposerValueQuiet(value: string, restoring = false): void {
    if (!restoring) this.bumpComposerRevision();
    this.inputEl.value = value;
    this.inputEl.setSelectionRange(value.length, value.length);
    this.menu.hide();
    this.resizeInput();
  }

  /** Keep the mobile composer compact until the draft needs more space. */
  private resizeInput(): void {
    if (!Platform.isMobile || !this.inputEl) return;
    this.inputEl.setCssProps({ "--agentic-chat-input-height": "auto" });
    const viewportHeight =
      Platform.isAndroidApp && window.visualViewport
        ? window.visualViewport.height
        : window.innerHeight;
    const maxHeight = mobileInputMaxHeight(viewportHeight);
    this.inputEl.setCssProps({
      "--agentic-chat-input-height": `${Math.min(this.inputEl.scrollHeight, maxHeight)}px`,
      "--agentic-chat-mobile-input-max-height": `${maxHeight}px`,
    });
    this.inputEl.toggleClass("is-scrollable", this.inputEl.scrollHeight > maxHeight);
  }

  /**
   * Android can keep the layout viewport at full height while the IME only
   * shrinks visualViewport. Fit this chat view to that visible slice so Android
   * does not pan the focused composer toward the middle of the screen.
   */
  private observeAndroidViewport(): void {
    if (!Platform.isAndroidApp || !window.visualViewport) return;
    const visualViewport = window.visualViewport;
    const schedule = () => this.scheduleAndroidViewportSync();

    visualViewport.addEventListener("resize", schedule);
    visualViewport.addEventListener("scroll", schedule);
    window.addEventListener("resize", schedule);
    window.addEventListener("orientationchange", schedule);

    const cleanup = () => {
      visualViewport.removeEventListener("resize", schedule);
      visualViewport.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      window.removeEventListener("orientationchange", schedule);
      if (this.androidViewportFrame !== null) {
        window.cancelAnimationFrame(this.androidViewportFrame);
        this.androidViewportFrame = null;
      }
      if (this.androidViewportCleanup === cleanup) this.androidViewportCleanup = null;
    };
    this.androidViewportCleanup = cleanup;
    this.register(cleanup);
    this.scheduleAndroidViewportSync();
  }

  private scheduleAndroidViewportSync(): void {
    if (!Platform.isAndroidApp || this.closed || this.androidViewportFrame !== null) return;
    this.androidViewportFrame = window.requestAnimationFrame(() => {
      this.androidViewportFrame = null;
      this.syncAndroidViewport();
    });
  }

  private syncAndroidViewport(): void {
    if (!Platform.isAndroidApp || this.closed) return;
    const visualViewport = window.visualViewport;
    if (!visualViewport) return;

    const rootRect = this.contentEl.getBoundingClientRect();
    const height = chatHeightForAndroidViewport(rootRect.top, visualViewport);
    if (height <= 0) return;

    const viewportBottom = visualViewport.offsetTop + visualViewport.height;
    const keyboardOpen = isAndroidKeyboardOpen(window.innerHeight, visualViewport.height);
    const navbar = document.querySelector<HTMLElement>(".mobile-navbar");
    const navbarRect = navbar?.getBoundingClientRect();
    const navbarStyle = navbar ? getComputedStyle(navbar) : null;
    const navbarVisible =
      !!navbarRect &&
      navbarRect.width > 0 &&
      navbarRect.height > 0 &&
      navbarRect.bottom > visualViewport.offsetTop &&
      navbarRect.top < viewportBottom &&
      navbarStyle?.display !== "none" &&
      navbarStyle?.visibility !== "hidden";
    const safeAreaBottom =
      Number.parseFloat(
        getComputedStyle(document.body).getPropertyValue("--safe-area-inset-bottom"),
      ) || 0;
    const bottomClearance = composerBottomClearance(
      viewportBottom,
      navbarVisible && navbarRect ? navbarRect.top : Number.NaN,
      safeAreaBottom,
      keyboardOpen,
    );

    this.contentEl.setCssProps({
      "--agentic-chat-visual-height": `${height}px`,
      "--agentic-chat-android-bottom-clearance": `${bottomClearance}px`,
    });
    this.contentEl.addClass("is-android-viewport-synced");
    this.resizeInput();
    this.scrollToBottom();
  }

  private clearEditingHighlight(): void {
    this.editingEl?.removeClass("is-editing");
    this.editingEl = null;
  }

  /** Rewind to `index`, drop that turn and everything after, then send the edit. */
  private async editAndResend(index: number, text: string): Promise<void> {
    try {
      await this.service.truncateMessages(index);
    } catch (error) {
      // A failed session rewrite must not silently swallow the edit.
      this.renderErrorMessage(error instanceof Error ? error.message : String(error));
      return;
    }
    this.bubble = null;
    this.renderTranscript(this.service.getMessages());
    await this.sendPrompt(text);
  }

  /** Drop staged context without changing the transcript. */
  private discardPendingSend(
    activeNoteCache: ActiveNoteContextCache,
    contextCache: PromptContextCache,
  ): void {
    activeNoteCache.discardPending();
    contextCache.discard();
  }

  /** Drop the prepared send and show the session-changed error. */
  private abandonSend(
    service: AgentService,
    activeNoteCache: ActiveNoteContextCache,
    contextCache: PromptContextCache,
  ): void {
    this.discardPendingSend(activeNoteCache, contextCache);
    service.reportSessionChanged();
    this.showServiceError();
  }

  /** Build the prompt and images, bound to the session that was active at the start. */
  private async preparePromptSend(
    tab: ChatTab,
    service: AgentService,
    activeNoteCache: ActiveNoteContextCache,
    contextCache: PromptContextCache,
    explicitAttachments: ContextAttachment[],
    autoPath: string | null,
    text: string,
    literal = false,
  ): Promise<{ prompt: string; images: ImageContent[]; sessionToken: string; messageCountBefore: number } | null> {
    this.knowledgePreparations += 1;
    try {
    // A fresh tab has no session yet. Create/continue it before sampling the
    // token, otherwise the token changes during this same send and the guard
    // falsely rejects a valid first prompt.
    await service.initialize();
    if (!this.isLiveTab(tab)) {
      this.discardPendingSend(activeNoteCache, contextCache);
      return null;
    }
    // Context building and image encoding can take seconds. Bind the send to
    // the session that is active now so a swap during those awaits cannot
    // route the prompt into a different session.
    const sessionToken = service.getSessionToken();
    const messageCountBefore = service.getMessages().length;
    const context = await this.buildContextFor(service, explicitAttachments, autoPath, activeNoteCache, contextCache);
    if (!this.isLiveTab(tab)) {
      this.discardPendingSend(activeNoteCache, contextCache);
      return null;
    }
    if (service.getSessionToken() !== sessionToken) {
      this.abandonSend(service, activeNoteCache, contextCache);
      return null;
    }
    const prompt = literal ? (context ? `${context}\n\n${text}` : text) : assemblePrompt(context, text);
    // Image attachments ride as multimodal content parts, not text context.
    const images = await this.loadImageAttachmentsFor(service, explicitAttachments);
    if (!this.isLiveTab(tab)) {
      this.discardPendingSend(activeNoteCache, contextCache);
      return null;
    }
    if (service.getSessionToken() !== sessionToken) {
      this.abandonSend(service, activeNoteCache, contextCache);
      return null;
    }
    return { prompt, images, sessionToken, messageCountBefore };
    } finally { this.knowledgePreparations -= 1; }
  }

  private async sendPrompt(text: string, expected?: {tab:ChatTab;token:string}): Promise<void> {
    if (expected && (!this.isLiveTab(expected.tab) || expected.tab.service.getSessionToken() !== expected.token)) throw new Error("目标会话已变化，未发送。");
    const tab = this.activeTab;
    const service = tab.service;
    const activeNoteCache = this.activeNoteCache;
    const contextCache = this.contextCache;
    const explicitAttachments = [...this.attachments];
    this.clearEmptyState();
    // Show the auto-attached active note alongside explicit attachments in the user bubble.
    const autoPath = this.effectiveActiveNote();
    const attachments = [...(autoPath ? [autoPath] : []), ...explicitAttachments];
    try {
      const prepared = await this.preparePromptSend(
        tab,
        service,
        activeNoteCache,
        contextCache,
        explicitAttachments,
        autoPath,
        text,
        !!expected,
      );
      if (!prepared) return;
      if (expected && prepared.sessionToken !== expected.token) throw new Error("目标会话已变化，未发送。");
      this.lastSentPrompt = prepared.prompt;
      this.lastSentDisplay = text;
      this.renderOutgoingUserMessage(text, attachments);
      await service.sendPrompt(prepared.prompt, prepared.images, prepared.sessionToken, !!expected);
      if (!this.isLiveTab(tab)) {
        this.discardPendingSend(activeNoteCache, contextCache);
        return;
      }
      this.resolveActiveNoteCacheAfterSend(service, activeNoteCache, prepared.messageCountBefore);
      this.resolveContextCacheAfterSend(service, contextCache, prepared.messageCountBefore);
    } catch (error) {
      this.discardPendingSend(activeNoteCache, contextCache);
      if (!this.isLiveTab(tab)) return;
      throw error;
    }
    this.showServiceError();
  }

  private async sendSteeringPrompt(rawText: string): Promise<void> {
    const tab = this.activeTab;
    const service = tab.service;
    const activeNoteCache = this.activeNoteCache;
    const contextCache = this.contextCache;
    const explicitAttachments = [...this.attachments];
    const autoPath = this.effectiveActiveNote();
    const steering = parseStreamingSteering(rawText);
    if (!steering) {
      this.renderErrorMessage(t("chat.steer.missingText"));
      return;
    }
    this.clearEmptyState();
    try {
      const prepared = await this.preparePromptSend(
        tab,
        service,
        activeNoteCache,
        contextCache,
        explicitAttachments,
        autoPath,
        steering.text,
      );
      if (!prepared) return;
      this.lastSentPrompt = prepared.prompt;
      this.lastSentDisplay = steering.text;
      this.statusEl.setText(steeringStatus(steering.mode));
      if (steering.mode === "redirect") {
        await service.redirectPrompt(prepared.prompt, prepared.images, prepared.sessionToken);
      } else if (steering.mode === "follow-up") {
        await service.followUpPrompt(prepared.prompt, prepared.images, prepared.sessionToken);
      } else {
        await service.steerPrompt(prepared.prompt, prepared.images, prepared.sessionToken);
      }
      if (!this.isLiveTab(tab)) {
        this.discardPendingSend(activeNoteCache, contextCache);
        return;
      }
      this.resolveActiveNoteCacheAfterSend(service, activeNoteCache, prepared.messageCountBefore);
      this.resolveContextCacheAfterSend(service, contextCache, prepared.messageCountBefore);
    } catch (error) {
      this.discardPendingSend(activeNoteCache, contextCache);
      if (!this.isLiveTab(tab)) return;
      throw error;
    }
    this.showServiceError();
  }

  private resolveActiveNoteCacheAfterSend(
    service: AgentService,
    activeNoteCache: ActiveNoteContextCache,
    messageCountBefore: number,
  ): void {
    if (service.getMessages().length > messageCountBefore) {
      activeNoteCache.commitPending();
    } else {
      activeNoteCache.discardPending();
    }
  }

  private resolveContextCacheAfterSend(
    service: AgentService,
    contextCache: PromptContextCache,
    messageCountBefore: number,
  ): void {
    if (service.getMessages().length > messageCountBefore) {
      contextCache.commit();
    } else {
      contextCache.discard();
    }
  }

  /** Encode image attachments as multimodal content parts for the model. */
  private async loadImageAttachmentsFor(
    service: AgentService,
    attachments: ContextAttachment[],
  ): Promise<ImageContent[]> {
    return await loadContextImageAttachments({
      app: this.app,
      attachments,
      supportsImages: service.supportsImages(),
    });
  }

  /** Re-run the conversation's last user turn (inline "Ask again" action). */
  private async retryLast(): Promise<void> {
    const tab = this.activeTab;
    const service = tab.service;
    if (service.isStreaming()) return;
    const prompt = this.lastSentPrompt ?? lastUserText(service.getMessages());
    if (!prompt) return;
    const display = this.lastSentDisplay ?? stripContextPreamble(prompt);
    this.clearEmptyState();
    this.renderOutgoingUserMessage(display, []);
    const lastUser = [...service.getMessages()].reverse().find((message) => message.role === "user");
    const images = lastUser?.role === "user" && Array.isArray(lastUser.content)
      ? lastUser.content.filter((part): part is ImageContent => part.type === "image") : [];
    if (images.length && !service.supportsImages()) {
      new Notice("当前模型不支持图片，请手动选择支持视觉的模型");
      return;
    }
    await service.sendPrompt(prompt, images);
    if (!this.isLiveTab(tab)) return;
    if (images.length) this.renderTranscript(service.getMessages());
    this.showServiceError();
  }

  private async handleSlashCommand(raw: string): Promise<boolean> {
    const input = parseSlashInput(raw);
    const { word, argString, command } = input;
    // The shell is usable before its cloud catalog finishes. Resolve only
    // catalog-dependent commands after joining that preparation; local UI
    // commands such as /model and /style remain immediately available.
    if (!command || command.name === "skill" || command.name === "agent") {
      const tab = this.activeTab;
      await tab.service.initialize();
      if (!this.isLiveTab(tab)) return true;
    }
    if (!command) {
      // A bare /<skill-name> runs that skill directly (built-in commands take
      // precedence — a shadowed skill stays reachable via /skill <name>).
      const skill = this.service.getSkills().find((item) => item.name.toLowerCase() === word.toLowerCase());
      if (skill) {
        const argPart = argString ? ` ${argString}` : "";
        await this.runSkill(skill.name, argString, `/${word}${argPart}`);
        return true;
      }
      return false;
    }
    switch (command.name) {
      case "new":
        await this.newSession();
        return true;
      case "style":
        await this.runStyle(argString);
        return true;
      case "effort":
        this.runEffort(argString);
        return true;
      case "sessions":
        await this.createSessionWorkflow().run(argString);
        return true;
      case "model":
        await this.switchModel();
        return true;
      case "status":
        this.showStatus();
        return true;
      case "memory":
        await this.createMemoryWorkflow().run(argString);
        return true;
      case "semantic-index":
        await this.runSemanticIndex(argString);
        return true;
      case "doctor":
        await this.runDoctor();
        return true;
      case "config":
        this.showConfig();
        return true;
      case "add-dir":
        await this.createWorkingDirectoryWorkflow().runAddDir(argString);
        return true;
      case "dirs":
        this.createWorkingDirectoryWorkflow().showWorkingDirs();
        return true;
      case "plan":
        await this.enterPlanMode();
        return true;
      case "todo":
        await this.runTodo(argString);
        return true;
      case "steer":
      case "follow-up":
      case "redirect":
        await this.runSteeringCommand(raw);
        return true;
      case "usage":
        this.showUsage();
        return true;
      case "compact":
        await this.runCompact(argString);
        return true;
      case "export":
        await this.exportSession();
        return true;
      case "undo":
        await this.runUndo();
        return true;
      case "skill":
        await this.runSkill(input.args[0], slashInputTailAfterFirst(input));
        return true;
      case "agent":
        await this.runAgent(input.args[0], slashInputTailAfterFirst(input));
        return true;
      case "init":
        await this.runInit(argString);
        return true;
      case "project":
        this.renderInfoMessage(t("chat.status.projectsTitle"), [
          [t("common.remove"), t("chat.status.projectsRemoved")],
        ]);
        return true;
      case "help":
        this.showHelp();
        return true;
      default:
        return false;
    }
  }

  /**
   * `/doctor`: one health panel for everything that matters — an aggregate
   * status line, the agent-plugin audit, then the full runtime diagnostics.
   */
  private async runDoctor(): Promise<void> {
    this.clearEmptyState();
    const service = this.plugin.pluginService;
    let plugins: LoadedPlugin[];
    try {
      plugins = await service.reload();
      // Diagnostics come from the active session's runtime resources, which
      // only reload per turn; refresh them so the audit and the health rows
      // describe the same vault state.
      await this.service.reloadRuntimeResources();
    } catch (error) {
      this.renderErrorMessage(
        t("chat.status.doctorFailed", {
          message: error instanceof Error ? error.message : String(error),
        }),
      );
      return;
    }
    const folder = this.plugin.settings.plugins.folder || ".agentic-plugins";
    const pluginAudit =
      plugins.length === 0
        ? t("chat.status.noPluginPackages", { folder })
        : service.auditText(plugins);
    const diagnostics = this.service.getRuntimeDiagnostics();
    const issues: string[] = [];
    const failedPlugins = plugins.filter((plugin) => plugin.auditStatus === "failed").length;
    if (failedPlugins > 0) issues.push(`${failedPlugins} of ${plugins.length} agent plugin(s) need attention`);
    const failedMcp = diagnostics.resources.mcpServers.filter((server) => server.status === "error").length;
    if (failedMcp > 0) issues.push(`${failedMcp} MCP server(s) failing`);
    if (diagnostics.state.lastError) issues.push("last run ended in an error");
    if (diagnostics.observability.enabled && diagnostics.observability.exportHealth.failedExports > 0) {
      issues.push("observability exports failing");
    }
    this.renderInfoMessage(t("chat.status.doctorTitle"), [
      [t("semantic.status"), issues.length === 0 ? t("chat.status.doctorAllOk") : `${issues.join("; ")}.`],
      [t("chat.status.plugins"), pluginAudit],
      ...formatRuntimeDiagnosticsRows(diagnostics),
    ]);
  }

  private async runTodo(arg: string): Promise<void> {
    this.clearEmptyState();
    const result = await this.service.runPlanTrackerCommand(arg);
    this.renderPlanTrackerPanel();
    if (result.error) {
      this.renderErrorMessage(result.error);
      return;
    }
    this.renderInfoMessage(t("plan.title"), planTrackerRows(result.state, result.message));
  }

  private createSessionWorkflow(): SessionWorkflowController {
    return new SessionWorkflowController({
      listSessions: () => this.service.listSessions(),
      activeSessionPath: () => this.service.getSessionInfo()?.path ?? null,
      clearSessions: () => this.clearAllSessions(),
      loadSession: (path) => void this.loadSession(path),
      deleteSession: (path) => this.deleteSessionFromList(path),
      renameSession: (path, name) => this.service.renameSession(path, name),
      openList: (sessions, activePath, callbacks) => new SessionListModal(this.app, sessions, activePath, callbacks).open(),
      afterClear: () => this.createSessionActivationCoordinator().afterSessionsCleared(),
      renderer: this.workflowRenderer(),
    });
  }

  private createSessionActivationCoordinator(): SessionActivationCoordinator {
    return new SessionActivationCoordinator({
      setMuteNotifications: (muted) => {
        this.muteNotifications = muted;
      },
      resetUsageNotifications: (muteExisting) => this.resetUsageNotifications(muteExisting),
      resetUiState: (options) => this.resetSessionUiState(options),
      messages: () => this.service.getMessages(),
      renderTranscript: (messages) => this.renderTranscript(messages),
      syncActiveNote: () => this.syncActiveNote(),
      syncTabStrip: () => this.syncTabStrip(),
      syncChrome: () => this.syncChrome(),
      flushQueuedPromptIfReady: () => this.flushQueuedPromptIfReady(),
    });
  }

  private resetSessionUiState(options: SessionUiResetOptions): void {
    if (options.attachments) this.attachments = [];
    if (options.activeNoteCache) this.activeNoteCache = new ActiveNoteContextCache();
    if (options.contextCache) this.contextCache = new PromptContextCache();
    if (options.activeNoteSuppression) this.activeNoteSuppressed = false;
    if (options.lastSent) {
      this.lastSentPrompt = null;
      this.lastSentDisplay = null;
    }
    if (options.history) this.resetHistoryNav();
    if (options.editing) this.endEditing(false);
    if (options.bubble) this.bubble = null;
    if (options.queuedPrompt) this.clearQueuedPrompt();
  }

  private async runSteeringCommand(raw: string): Promise<void> {
    const steering = parseStreamingSteering(raw);
    if (!steering) {
      this.renderErrorMessage(t("chat.command.addText"));
      return;
    }
    if (this.service.isStreaming()) {
      await this.sendSteeringPrompt(raw);
      return;
    }
    await this.sendPrompt(steering.text);
  }

  private async captureInlineInstruction(raw: string): Promise<void> {
    const instruction = parseInlineInstruction(raw);
    if (!instruction) {
      this.renderErrorMessage(t("chat.instruction.missingText"));
      return;
    }
    this.clearEmptyState();
    this.renderOutgoingUserMessage(`# ${instruction}`, []);
    await this.service.invokeInstruction(instruction);
    this.showServiceError();
  }

  /** Run a skill by name: render a loaded-signal, then invoke it as a prompt. */
  private async runSkill(name: string | undefined, extra: string, display?: string): Promise<void> {
    if (!name) {
      this.showSkillList();
      return;
    }
    this.clearEmptyState();
    const extraPart = extra ? ` ${extra}` : "";
    this.renderOutgoingUserMessage(display ?? `/skill ${name}${extraPart}`, []);
    const skill = this.service.getSkills().find((item) => item.name.toLowerCase() === name.toLowerCase());
    // Visible success signal: /skill otherwise injects silently and the
    // transcript jumps straight to the first thought/tool step.

    await this.service.invokeSkill(name, extra || undefined);
    if (skill && !this.service.getError()) this.renderInfoMessage(t("chat.status.skills"), [[skill.name, skill.description]]);
    this.showServiceError();
  }

  /** `/init`: drive the agent to curate the vault's AGENTS.md standing-instructions file. */
  private async runInit(instructions = ""): Promise<void> {
    this.clearEmptyState();
    const initPart = instructions.trim() ? ` ${instructions.trim()}` : "";
    const display = `/init${initPart}`;
    this.renderOutgoingUserMessage(display, []);
    await this.service.invokeInit(instructions);
    this.showServiceError();
  }

  /** `/compact [instructions]`: rewrite older transcript turns into a summary now. */
  private async runCompact(instructions = ""): Promise<void> {
    this.clearEmptyState();
    const compactPart = instructions.trim() ? ` ${instructions.trim()}` : "";
    const display = `/compact${compactPart}`;
    this.renderOutgoingUserMessage(display, []);
    const pending = new Notice(t("chat.status.compacting"), 0);
    let result;
    try {
      result = await this.service.compactNow(instructions);
    } finally {
      pending.hide();
    }
    if (result.compacted) {
      this.renderTranscript(this.service.getMessages());
      this.syncChrome();
      this.renderInfoMessage(t("chat.status.compactTitle"), [[t("chat.status.result"), formatCompactionSummary(result)]]);
      return;
    }
    this.renderInfoMessage(t("chat.status.compactTitle"), [[t("chat.status.result"), result.message]]);
    this.showServiceError();
  }

  /** `/style [name]`: no arg shows a picker; an arg switches output style directly. */
  private async runStyle(arg: string): Promise<void> {
    this.clearEmptyState();
    if (!arg) {
      this.showStyleList();
      return;
    }
    const lower = arg.toLowerCase();
    const style = OUTPUT_STYLE_ORDER.find((id) => id === lower || OUTPUT_STYLES[id].label.toLowerCase() === lower);
    if (!style) {
      this.renderErrorMessage(
        t("chat.command.unknownStyle", { value: arg, options: OUTPUT_STYLE_ORDER.join(", ") }),
      );
      return;
    }
    await this.chooseStyle(style);
  }

  /** Clickable output-style picker, applied in-pane. */
  private showStyleList(): void {
    const { settings } = this.plugin;
    this.renderActionList(
      t("chat.status.style"),
      t("chat.style.current", { style: OUTPUT_STYLES[settings.outputStyle].label }),
      OUTPUT_STYLE_ORDER.map((id) => ({
        label: OUTPUT_STYLES[id].label,
        detail: OUTPUT_STYLES[id].description,
        icon: OUTPUT_STYLES[id].icon,
        onClick: () => void this.chooseStyle(id),
      })),
    );
  }

  /** `/effort [level]`: no arg shows a picker; an arg sets your reasoning effort (persisted). */
  private runEffort(arg: string): void {
    this.clearEmptyState();
    if (!arg) {
      this.showEffortList();
      return;
    }
    const lower = arg.toLowerCase();
    const levels = this.service.getActiveThinkingLevels();
    const level = levels.find((id) => id === lower);
    if (!level) {
      this.renderErrorMessage(t("chat.command.unknownEffort", { value: arg, options: levels.join(", ") }));
      return;
    }
    void this.chooseEffort(level);
  }

  /** Clickable effort picker. The subtitle warns that switching costs a one-time cache miss. */
  private showEffortList(): void {
    const current = this.service.getActiveThinkingLevel();
    const levels = this.service.getActiveThinkingLevels();
    if (levels.length <= 1) {
      this.renderInfoMessage(t("chat.status.effortTitle"), [
        ["off", t("chat.status.effortOnlyOff")],
      ]);
      return;
    }
    this.renderActionList(
      t("chat.status.effortTitle"),
      t("chat.status.effortCurrent", { level: current }),
      levels.map((id) => ({
        label: id,
        detail: id === current ? t("chat.status.current") : "",
        icon: "gauge",
        onClick: () => void this.chooseEffort(id),
      })),
    );
  }

  /** Apply an effort level and remember it (persisted). */
  private async chooseEffort(level: ThinkingLevel): Promise<void> {
    if (this.service.isStreaming()) {
      this.renderErrorMessage(t("chat.effort.changeBlocked"));
      return;
    }
    try {
      await this.persistEffortLevel(level);
    } catch (error) {
      this.renderErrorMessage(
        t("chat.status.effortSaveError", { message: error instanceof Error ? error.message : String(error) }),
      );
      return;
    }
    this.renderInfoMessage(t("chat.status.effortTitle"), [
      [level, t("chat.status.effortSaved")],
    ]);
  }

  /** Composer effort knob: cycle to the next supported reasoning level. */
  private async cycleEffort(): Promise<void> {
    if (this.service.isStreaming()) return;
    const levels = this.service.getActiveThinkingLevels();
    if (levels.length <= 1) {
      this.syncEffortKnob();
      new Notice(t("chat.effort.noLevels"));
      return;
    }
    const current = this.service.getActiveThinkingLevel();
    const index = levels.indexOf(current);
    const next = levels[(index + 1) % levels.length];
    try {
      await this.persistEffortLevel(next);
    } catch {
      // persistEffortLevel already rolled the knob back to the saved level.
      new Notice(t("chat.effort.saveFailed"));
    }
  }

  /**
   * Persist the chosen effort level and repaint the knob. Rolls the setting
   * back if saving fails, so the UI never advertises a level that didn't stick.
   */
  private async persistEffortLevel(level: ThinkingLevel): Promise<void> {
    const previous = this.plugin.settings.thinkingLevel;
    if (previous === level) return;
    this.plugin.settings.thinkingLevel = level;
    // Repaint instantly; persistence lands in the background.
    this.syncChrome();
    try {
      await this.plugin.saveSettings();
    } catch (error) {
      this.plugin.settings.thinkingLevel = previous;
      this.syncChrome();
      throw error;
    }
  }

  /** Render the composer effort knob from the level the next message will use. */
  private syncEffortKnob(): void {
    if (!this.effortKnobEl) return;
    const level = this.service.getActiveThinkingLevel();
    const levels = this.service.getActiveThinkingLevels();
    const canChange = levels.length > 1;
    this.effortKnobEl.empty();
    this.effortKnobEl.createSpan({ cls: "agentic-chat-effort-value", text: level });
    this.effortKnobEl.toggleClass("is-unavailable", !canChange);
    this.effortKnobEl.setAttr("aria-disabled", canChange ? "false" : "true");
    // Position on the model's supported ladder (0..1) so the knob reads as a
    // low→max scale, uniformly colored per step — no override split.
    const index = Math.max(0, levels.indexOf(level));
    const step = levels.length > 1 ? index / (levels.length - 1) : 0;
    this.effortKnobEl.style.setProperty("--effort-step", String(step));
    const hint = canChange ? t("chat.effort.hint", { level }) : t("chat.effort.offHint");
    this.effortKnobEl.setAttr("title", hint);
    this.effortKnobEl.setAttr("aria-label", hint);
  }

  /** `/skill` with no argument: a clickable picker, not a static list. */
  private showSkillList(): void {
    const skills = this.service.getSkills();
    this.clearEmptyState();
    if (skills.length === 0) {
      this.renderInfoMessage(t("chat.status.skills"), [[t("chat.status.none"), t("chat.status.noSkills")]]);
      return;
    }
    this.renderActionList(
      t("chat.status.skills"),
      t("chat.status.pickSkill"),
      skills.map((skill) => ({
        label: skill.name,
        detail: skill.description,
        icon: "sparkles",
        onClick: () => void this.runSkill(skill.name, ""),
      })),
    );
  }

  private async runAgent(name: string | undefined, task: string): Promise<void> {
    if (!name) {
      this.showAgentList();
      return;
    }
    this.clearEmptyState();
    const taskPart = task ? ` ${task}` : "";
    this.renderOutgoingUserMessage(`/agent ${name}${taskPart}`, []);
    await this.service.invokeAgent(name, task);
    this.showServiceError();
  }

  /** `/agent` with no argument: a clickable picker that prefills the composer. */
  private showAgentList(): void {
    const profiles = this.service.getProfiles();
    this.clearEmptyState();
    if (profiles.length === 0) {
      this.renderInfoMessage(t("chat.status.subagents"), [
        [t("chat.status.none"), t("chat.status.noSubagents")],
      ]);
      return;
    }
    this.renderActionList(
      t("chat.status.subagents"),
      t("chat.status.pickSubagent"),
      profiles.map((profile) => ({
        label: profile.name,
        detail: profile.description,
        icon: "bot",
        onClick: () => this.prefillComposer(`/agent ${profile.name} `),
      })),
    );
  }

  private async runSemanticIndex(arg: string): Promise<void> {
    await this.semanticIndexWorkflowController().run(arg);
  }

  private semanticEmbeddingConfig(): ConstructorParameters<typeof OpenAICompatibleEmbeddingProvider>[0] {
    const settings = this.plugin.settings;
    return embeddingConfigFromSettings(settings.embeddings, {
      openrouterApiKey: settings.openrouterApiKey,
      openaiCompatibleApiKey: settings.openaiCompatibleApiKey,
      ollamaBaseUrl: settings.ollamaBaseUrl,
      openaiCompatibleBaseUrl: settings.openaiCompatibleBaseUrl,
      privacy: settings.privacy,
    });
  }

  private async readSemanticIndex(): Promise<SemanticIndexFile | null> {
    return readSemanticIndexFile(this.app.vault.adapter, this.semanticIndexFilePath());
  }

  private semanticIndexFilePath(): string {
    const pluginDir = this.plugin.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.plugin.manifest.id}`;
    return semanticIndexPath(pluginDir);
  }

  private semanticIndexWorkflowController(): SemanticIndexWorkflowController {
    if (this.semanticIndexWorkflow) return this.semanticIndexWorkflow;
    this.semanticIndexWorkflow = new SemanticIndexWorkflowController({
      adapter: this.app.vault.adapter,
      indexPath: () => this.semanticIndexFilePath(),
      activeNotePath: () => this.activeNotePath,
      loadDocuments: (scopeFolders) =>
        loadVaultRetrievalDocuments(this.app, (path) => this.service.isPathIgnored(path), scopeFolders),
      embeddingConfig: () => this.semanticEmbeddingConfig(),
      embeddingsEnabled: () => this.plugin.settings.embeddings.enabled,
      activeEmbeddingModel: () => activeEmbeddingModel(this.plugin.settings.embeddings),
      batchSize: () => this.plugin.settings.embeddings.batchSize,
      createEmbedder: () =>
        new OpenAICompatibleEmbeddingProvider(
          this.semanticEmbeddingConfig(),
          createProxiedFetcher(this.plugin.settings.network),
      ),
      renderer: this.workflowRenderer(),
    });
    return this.semanticIndexWorkflow;
  }

  private createMemoryWorkflow(): MemoryWorkflowController {
    return new MemoryWorkflowController({
      adapter: this.app.vault.adapter,
      memoryPath: () => memoryPathForApp(this.app),
      messages: () => this.service.getMessages(),
      defaultScope: () => "vault",
      sessionSource: () => {
        const session = this.service.getSessionInfo();
        return session ? `[[Agentic Chat Sessions/${session.id}|Chat session]]` : undefined;
      },
      renderer: this.workflowRenderer(),
      writeExport: async (filename, contents) => {
        await this.ensureExportFolder();
        const file = await this.app.vault.create(`${EXPORT_FOLDER}/${filename}`, contents);
        return file.path;
      },
    });
  }

  private workflowRenderer(): WorkflowRenderer {
    return {
      clear: () => this.clearEmptyState(),
      info: (title, entries) => this.renderInfoMessage(title, entries),
      error: (message) => this.renderErrorMessage(message),
      actionList: (title, subtitle, items) => this.renderActionList(title, subtitle, items),
    };
  }

  private prefillComposer(text: string): void {
    // setComposerValue dispatches the "input" event so autocomplete/composer
    // state stays in sync (a bare `.value =` would not).
    this.setComposerValue(text);
    this.inputEl.focus();
    this.inputEl.setSelectionRange(text.length, text.length);
  }

  private showStatus(): void {
    const { settings } = this.plugin;
    const session = this.service.getSessionInfo();
    const override = this.service.getModelOverride();
    const diagnostics = this.service.getRuntimeDiagnostics();
    this.clearEmptyState();
    this.renderInfoMessage(t("chat.status.title"), [
      [t("chat.status.provider"), modelProviderLabel(settings.provider)],
      [t("chat.status.model"), override ? t("chat.status.nextMessageOnly", { model: override }) : activeModelId(settings)],
      [t("chat.status.mode"), MODES[settings.mode].label],
      [t("chat.status.style"), OUTPUT_STYLES[settings.outputStyle].label],
      // The active level, i.e. the configured level clamped to what the model
      // actually supports — the raw setting alone can overstate the next turn.
      [t("chat.status.thinking"), this.service.getActiveThinkingLevel()],
      [t("chat.status.approval"), settings.approval.mutating],
      [t("chat.status.toolBudget"), formatToolBudgetDiagnostic(diagnostics.toolBudget)],
      [t("chat.status.session"), session ? t("chat.status.messages", { count: session.messageCount }) : t("chat.status.none")],
      ["MCP", formatMcpDiagnosticSummary(diagnostics.resources.mcpServers)],
      ...formatMcpDiagnosticRows(diagnostics.resources.mcpServers),
    ]);
  }

  /** `/config`: clickable mode picker, applied in-pane. Output style lives under /style. */
  private showConfig(): void {
    const { settings } = this.plugin;
    this.clearEmptyState();
    this.renderActionList(
      t("chat.status.mode"),
      t("chat.status.modeCurrent", { mode: MODES[settings.mode].label }),
      MODE_ORDER.map((id) => ({
        label: MODES[id].label,
        detail: MODES[id].description,
        icon: MODES[id].icon,
        onClick: () => void this.chooseMode(id),
      })),
    );
  }

  private async chooseMode(mode: AgentMode): Promise<void> {
    // Plan is sticky: route it through enterPlanMode so /endplan can restore the posture.
    if (mode === "plan") {
      await this.enterPlanMode();
      return;
    }
    if (await this.setMode(mode)) {
      this.renderInfoMessage(t("chat.status.mode"), [[MODES[mode].label, MODES[mode].description]]);
    }
  }

  private async chooseStyle(style: OutputStyle): Promise<void> {
    await this.setOutputStyle(style);
    this.renderInfoMessage(t("chat.status.style"), [[OUTPUT_STYLES[style].label, OUTPUT_STYLES[style].description]]);
  }

  /** `/undo`: revert the agent's most recent vault change, reported in-pane. */
  private async runUndo(): Promise<void> {
    this.clearEmptyState();
    const result = await this.service.undoLastChange();
    this.renderInfoMessage(t("chat.status.undoTitle"), [[t("chat.status.result"), result]]);
  }

  private showUsage(): void {
    const usage = this.service.getSessionUsage();
    this.clearEmptyState();
    this.renderInfoMessage(
      t("command.usage"),
      usage.totalTokens > 0
        ? formatDetailedUsage(usage, { includesCompactedUsage: true, includesSubagentUsage: true })
        : [[t("command.usage"), t("chat.status.noUsage")]],
    );
  }

  /** `/export`: write the active conversation to a Markdown note without changing active-note context. */
  private async exportSession(): Promise<void> {
    this.clearEmptyState();
    const messages = this.service.getMessages();
    if (!hasExportableTurns(messages)) {
      this.renderInfoMessage(t("chat.status.exportTitle"), [[t("chat.status.exportTitle"), t("session.exportNothing")]]);
      return;
    }
    try {
      const markdown = sessionToMarkdown(messages, this.service.getSessionInfo());
      await this.ensureExportFolder();
      const path = `${EXPORT_FOLDER}/${exportFileName(this.service.getSessionInfo(), Date.now())}`;
      const file = await this.app.vault.create(path, markdown);
      this.renderInfoMessage(t("chat.status.exportTitle"), [[t("chat.status.exportSaved"), file.path]]);
    } catch (error) {
      this.renderErrorMessage(
        t("chat.status.exportFailed", { message: error instanceof Error ? error.message : String(error) }),
      );
    }
  }

  private showHelp(): void {
    this.clearEmptyState();
    this.renderInfoMessage(
      t("chat.help.title"),
      visibleCommands().map((command): [string, string] => {
        const argsPart = command.args ? ` ${command.args}` : "";
        return [`/${command.name}${argsPart}`, command.description];
      }),
    );
  }

  private async ensureExportFolder(): Promise<void> {
    // getAbstractFileByPath (not getFolderByPath, which needs Obsidian >=1.5.3) so
    // the folder check works down to the manifest's minAppVersion.
    if (!this.app.vault.getAbstractFileByPath(EXPORT_FOLDER)) {
      await this.app.vault.createFolder(EXPORT_FOLDER);
    }
  }

  /** Render a collapsible info block in the transcript (not sent to the model). */
  private renderInfoMessage(title: string, entries: Array<[string, string]>): void {
    renderInfoPanel(this.messagesEl, title, entries);
    this.scrollToBottom({ force: true });
  }

  /** Render an auto-compaction summary as a collapsed, non-editable transcript block. */
  private renderSummaryMessage(text: string): void {
    renderSummaryPanel(this.messagesEl, text);
    this.scrollToBottom();
  }

  /** Render a collapsible block whose rows are clickable buttons (e.g. the skill picker). */
  private renderActionList(title: string, subtitle: string, items: ActionRow[]): void {
    renderActionPanel(this.messagesEl, title, subtitle, items);
    this.scrollToBottom();
  }

  private showServiceError(): void {
    const error = this.service.getError();
    // Skip the standalone error panel when this same error was already rendered
    // inside the just-finalized assistant bubble (avoids the duplicate block).
    if (error && !this.service.isStreaming() && error !== this.lastBubbleError) this.renderErrorMessage(error);
  }

  /** Render an error block in the transcript (not sent to the model). */
  private renderErrorMessage(message: string): void {
    this.clearEmptyState();
    renderErrorPanel(this.messagesEl, message);
    this.scrollToBottom();
  }

  // --- session + model actions ---

  private async newSession(): Promise<void> {
    const coordinator = this.createSessionActivationCoordinator();
    try {
      await coordinator.startNewConversation(() => this.service.newSession());
    } catch (error) {
      this.renderErrorMessage(error instanceof Error ? error.message : String(error));
    } finally {
      // A new conversation starts in the default (normal) output style.
      if (this.plugin.settings.outputStyle !== DEFAULT_OUTPUT_STYLE) {
        this.plugin.settings.outputStyle = DEFAULT_OUTPUT_STYLE;
        await this.plugin.saveSettings();
      }
    }
  }

  /**
   * Clear one-shot notification state. When `muteExisting` is set (loading a
   * session that may already be past a threshold), pre-mark crossed thresholds so
   * the user is only toasted about *new* crossings, not the loaded-in state.
   */
  private resetUsageNotifications(muteExisting = false): void {
    this.notifiedContext = new Set<number>();
    this.notifiedCost = false;
    this.notifiedToolBudgetKey = null;
    this.lastCompactionCount = this.service.getCompactionCount();
    if (!muteExisting) return;
    const fraction = this.service.getContextFraction();
    if (fraction !== undefined) {
      for (const threshold of CONTEXT_THRESHOLDS) {
        if (fraction >= threshold) this.notifiedContext.add(threshold);
      }
    }
    const cap = this.plugin.settings.notifications.costAlertUsd;
    if (cap > 0 && (this.service.getSessionUsage().cost?.total ?? 0) >= cap) {
      this.notifiedCost = true;
    }
    this.notifiedToolBudgetKey = toolBudgetNotificationKey(this.service.getRuntimeDiagnostics().toolBudget);
  }

  /** Delete from the history list; only the active session swaps under us. */
  private async deleteSessionFromList(path: string): Promise<void> {
    if (this.service.getSessionInfo()?.path === path) this.clearQueuedPrompt();
    // Let the history modal restore its optimistically removed row and show
    // the delete failure. Swallowing the rejection would leave the row gone.
    await this.service.deleteSession(path);
  }

  /**
   * Clear all conversations; the active session is replaced afterwards.
   * Returns -1 on failure so the caller does not report success or reset the
   * transcript after a failed clear.
   */
  private async clearAllSessions(): Promise<number> {
    this.clearQueuedPrompt();
    try {
      return await this.service.clearSessions();
    } catch (error) {
      this.renderErrorMessage(error instanceof Error ? error.message : String(error));
      return -1;
    }
  }

  private async loadSession(path: string): Promise<void> {
    // A session must not be open in two tabs at once (both would write the same
    // file). If another tab already has it, just switch there.
    const openIn = this.tabs.findIndex(
      (tab, index) => index !== this.activeTabIndex && tab.service.getSessionInfo()?.path === path,
    );
    if (openIn >= 0) {
      await this.switchToTab(openIn);
      return;
    }
    try {
      await this.createSessionActivationCoordinator().loadConversation(() => this.service.loadSession(path));
    } catch (error) {
      this.renderErrorMessage(error instanceof Error ? error.message : String(error));
    }
  }

  private async switchModel(): Promise<void> {
    const { settings } = this.plugin;
    if (settings.provider === "ollama") {
      this.renderErrorMessage(t("chat.model.ollamaSettings"));
      return;
    }
    const apiKey = apiKeyForProvider(settings, settings.provider);
    if (!apiKey) {
      this.renderErrorMessage(t("chat.model.apiKey", { provider: modelProviderLabel(settings.provider) }));
      return;
    }
    try {
      const fetchImpl = settings.network.proxyUrl
        ? createFetchFromWebFetcher(createProxiedFetcher(settings.network))
        : undefined;
      const models =
        settings.provider === "openrouter"
          ? (
              await listOpenRouterModels(apiKey, {
                zdr: settings.privacy.requireZDR,
                denyDataCollection: settings.privacy.denyDataCollection,
                fetchImpl,
                timeoutMs: settings.requestTimeoutMs,
              })
            )
              .filter((model) => model.supportsTools)
              .sort((a, b) => a.id.localeCompare(b.id))
          : (
              await listOpenAICompatibleModels(apiKey, {
                baseUrl: settings.openaiCompatibleBaseUrl,
                fetchImpl,
                timeoutMs: settings.requestTimeoutMs,
              })
            ).sort((a, b) => a.id.localeCompare(b.id));
      new ModelSuggestModal(this.app, models, (model, once) => {
        if (once) {
          // Per-request override: use this model for the next prompt only, then revert.
          this.service.setModelOverride(model.id);
        } else {
          if (settings.provider === "openrouter") settings.openrouterModel = model.id;
          else settings.openaiCompatibleModel = model.id;
          this.service.setModelOverride(null);
          void this.plugin.saveSettings();
        }
        this.syncChrome();
      }, t(settings.provider === "openrouter" ? "model.openRouter" : "model.generic")).open();
    } catch (error) {
      this.renderErrorMessage(error instanceof Error ? error.message : String(error));
    }
  }

  // --- attachments ---

  private addAttachment(entry: ContextAttachment): void {
    // Image attachments only make sense for a vision-capable model.
    if (typeof entry === "string" && isImagePath(entry) && !this.service.supportsImages()) {
      new Notice(t("chat.model.visionRequired"));
      return;
    }
    this.pushAttachment(entry);
  }

  /** Dedup-aware push; returns true when the attachment was newly added. The
   * multi-file drop path checks vision support itself (to aggregate the notice)
   * and routes through here, skipping the per-entry guard in addAttachment. */
  private pushAttachment(entry: ContextAttachment): boolean {
    const key = contextAttachmentKey(entry);
    if (this.attachments.some((existing) => contextAttachmentKey(existing) === key)) return false;
    this.attachments.push(entry);
    this.renderChips();
    return true;
  }

  /**
   * Recompute the auto-attached active note from the focused leaf, honoring suppression.
   * Limited to Markdown notes — the active leaf can be an image/PDF/canvas, which would
   * be read as garbage UTF-8 and injected into the prompt.
   */
  private syncActiveNote(): void {
    this.activeNotePath = autoActiveNotePath(this.app.workspace.getActiveFile(), {
      suppressed: this.activeNoteSuppressed,
      isIgnored: (path) => this.service.isPathIgnored(path),
    });
    this.renderChips();
  }

  /** The active note auto-attached this turn, or null (suppressed / none / already explicit). */
  private effectiveActiveNote(): string | null { return null;
  }

  private activeNoteState(): ActiveNoteState {
    return {
      activePath: this.activeNotePath,
      suppressed: this.activeNoteSuppressed,
      explicit: this.attachments
        .filter((entry): entry is string => typeof entry === "string")
        .map((entry) => attachmentBasePath(entry)),
      selectedTextSources: this.attachments
        .filter(isTextContextAttachment)
        .map((entry) => entry.sourcePath)
        .filter((path): path is string => Boolean(path)),
    };
  }

  private renderPlanTrackerPanel(): void {
    if (!this.planTrackerEl) return;
    renderPlanTrackerPanelDom(this.planTrackerEl, buildPlanTrackerPanelState(this.service.getPlanTracker()));
  }

  private renderChips(): void {
    renderContextChips(
      this.chipsEl,
      {
        workingDirs: this.plugin.settings.approval.workingDirs,
        activeNotePath: this.effectiveActiveNote(),
        attachments: this.attachments,
      },
      {
        removeWorkingDir: (dir) => void this.createWorkingDirectoryWorkflow().remove(dir),
        removeActiveNote: () => {
          this.activeNoteSuppressed = true;
          this.activeNotePath = null;
          this.renderChips();
        },
        removeAttachment: (entry) => {
          const key = contextAttachmentKey(entry);
          this.attachments = this.attachments.filter((a) => contextAttachmentKey(a) !== key);
          this.renderChips();
        },
      },
    );
    for (const image of this.localImages?.get(this.activeTab) ?? []) {
      const chip = this.chipsEl.createDiv({ cls: "agentic-chat-local-image" });
      chip.createEl("img", { attr: { src: `data:${image.mimeType};base64,${image.data}`, alt: image.name } });
      const remove = chip.createEl("button", { text: "×", attr: { "aria-label": `移除 ${image.name}` } });
      remove.addEventListener("click", () => {
        this.localImages.set(this.activeTab, (this.localImages.get(this.activeTab) ?? []).filter((item) => item !== image));
        this.renderChips();
      });
    }
    if (this.queuedPromptArmed) {
      const text = this.inputEl.value.trim();
      if (text) {
        renderPendingQueueChip(this.chipsEl, { text }, { cancel: () => this.cancelQueuedPrompt() });
      }
      this.pendingChipPreview = text || null;
    } else {
      this.pendingChipPreview = null;
    }
  }

  /** Un-arm a queued prompt, keeping the draft in the composer for editing. */
  private cancelQueuedPrompt(): void {
    if (!this.queuedPromptArmed) return;
    this.clearQueuedPrompt();
    this.inputEl.focus();
  }

  /** Drop the queued state without moving focus (session changes keep the draft). */
  private clearQueuedPrompt(): void {
    if (!this.queuedPromptArmed) return;
    this.queuedPromptArmed = false;
    this.statusEl.setText("");
    this.renderChips();
    this.syncChrome();
  }

  // --- working directories (C1: + Folder / /add-dir scope) ---

  private createWorkingDirectoryWorkflow(): WorkingDirectoryWorkflowController {
    const controller = new WorkingDirectoryWorkflowController({
      workingDirs: () => this.plugin.settings.approval.workingDirs,
      folderExists: (path) => this.app.vault.getAbstractFileByPath(path) instanceof TFolder,
      activeFolder: () => activeNoteFolder(this.effectiveActiveNote()),
      vaultBasePath: () => vaultBasePath(this.app.vault.adapter),
      saveSettings: () => this.plugin.saveSettings(),
      afterChange: () => {
        this.renderChips();
        this.syncChrome();
      },
      pickWorkingDir: () => {
        new FolderSuggestModal(this.app, (folder) => void controller.add(folder.path)).open();
      },
      pickFolderAttachment: () => {
        new FolderSuggestModal(this.app, (folder) => this.addAttachment(`${FOLDER_PREFIX}${folder.path}`)).open();
      },
      renderer: this.workflowRenderer(),
    });
    return controller;
  }

  private async buildContextFor(
    service: AgentService,
    attachments: ContextAttachment[],
    activeNotePath: string | null,
    activeNoteCache: ActiveNoteContextCache,
    contextCache: PromptContextCache,
  ): Promise<string> {
    if (attachments.some(a => !isTextContextAttachment(a) && !isImagePath(a))) throw new Error("AI 本地业务文件读取已停用，请通过 Knowledge MCP 提供文件；用户选图不受影响。");
    return await buildPromptContext({
      app: this.app,
      attachments: attachments.filter(isTextContextAttachment),
      activeNotePath: null,
      isPathIgnored: (path) => service.isPathIgnored(path),
      activeNoteCache,
      contextCache,
    });
  }

  // --- rendering: static transcript ---

  private renderTranscript(messages: AgentMessage[]): void {
    this.messagesEl.empty();
    this.toolGroup = new ToolCallGroup();
    this.bubble = null;
    this.lastBubbleError = undefined;
    const toolResults = collectToolResults(messages);
    const lastAssistant = lastIndex(messages, (message) => message.role === "assistant");
    let rendered = 0;
    messages.forEach((message, index) => {
      if (message.role === "user") {
        this.toolGroup.finish();
        this.toolGroup = new ToolCallGroup();
      }
      if (message.role === "user" && isSummaryMessage(message)) {
        // A compaction summary isn't a user turn: show it as a distinct,
        // non-editable block instead of an editable user bubble.
        this.renderSummaryMessage(messageText(message));
        rendered += 1;
      } else if (message.role === "user") {
        // Hide the attachment <context> preamble so history reads like the
        // live transcript (which renders the user's text, not the prompt).
        this.renderUserMessage(stripContextPreamble(messageText(message)), [], index, {}, message);
        rendered += 1;
      } else if (message.role === "assistant") {
        this.renderAssistantMessage(message, toolResults, index === lastAssistant);
        rendered += 1;
      }
    });
    this.toolGroup.finish();
    if (rendered === 0) this.renderEmptyState();
    this.scrollToBottom();
  }

  private renderAssistantMessage(
    message: AgentMessage,
    toolResults: Map<string, ToolResultLite>,
    isLast: boolean,
  ): void {
    const bubble = this.newBubble();
    // Mirror the live path: every assistant turn gets its Thinking → Thought
    // status pill (mount eagerly, settle on finalize) so history replay renders
    // identically to the live stream for text-only turns too.
    bubble.beginThinking();
    const reasoning = thinkingText(message);
    if (reasoning) bubble.appendReasoning(reasoning);
    for (const call of toolCalls(message)) {
      bubble.startStep(call.id, call.name, JSON.stringify(call.arguments ?? {}));
      const result = toolResults.get(call.id);
      // Pass the persisted details wrapped in the result shape endStep reads
      // (`resultObject.details`), so replay re-derives the live verdict — a
      // stopped subagent dispatch must render red here too, not green.
      if (result) bubble.endStep(call.id, result.text, result.isError, { details: result.details });
    }
    const text = messageText(message);
    const planning = this.plugin.settings.mode === "plan";
    const hasPlanComplete = !!(text?.trim().endsWith("PLAN_COMPLETE"));
    const displayText = hasPlanComplete ? text.trim().replace(/\n?PLAN_COMPLETE\s*$/, "") : text;
    if (displayText) {
      void bubble.finalizeText(displayText, this.app, this);
      bubble.showActions({ canRetry: isLast, canImplement: planning && isLast && hasPlanComplete });
    } else {
      bubble.finalizeWithoutText();
    }
    const errorMessage = (message as { errorMessage?: string }).errorMessage;
    if (errorMessage) {
      bubble.showError(errorMessage);
      if (isLast) this.lastBubbleError = errorMessage;
    }
    const usage = assistantUsage(message);
    if (usage) {
      this.lastTurnUsage = usage;
      bubble.showUsage(usage);
    }
  }

  private renderUserMessage(
    text: string,
    attachments: ContextAttachment[],
    editIndex?: number,
    options: { forceScroll?: boolean } = {},
    message?: AgentMessage,
  ): void {
    const el = this.messagesEl.createDiv({ cls: ["agentic-chat-message", "agentic-chat-user"] });
    if (attachments.length > 0) {
      const labels = attachments.map((entry) =>
        typeof entry === "string" && entry.startsWith(FOLDER_PREFIX)
          ? `${entry.slice(FOLDER_PREFIX.length)}/`
          : contextAttachmentLabel(entry),
      );
      el.createDiv({ cls: "agentic-chat-user-attachments", text: t("chat.status.attached", { items: labels.join(", ") }) });
    }
    if (message?.role === "user" && Array.isArray(message.content)) {
      for (const part of message.content) {
        if (part.type === "image" && /^image\/(png|jpeg|webp|gif)$/.test(part.mimeType)) {
          el.createEl("img", { cls: "agentic-chat-sent-image", attr: {
            src: `data:${part.mimeType};base64,${part.data}`, alt: "用户发送的图片", loading: "lazy",
          } });
        }
      }
    }
    el.createDiv({ cls: "agentic-chat-user-text", text });
    // Persisted turns are editable: click to reload the prompt and rewrite it.
    if (editIndex !== undefined) {
      el.addClass("is-editable");
      el.setAttribute("aria-label", t("chat.status.editPrompt"));
      el.addEventListener("click", () => {
        // Don't hijack a text selection inside this bubble (it's selectable for
        // copying); a selection elsewhere on the page shouldn't block editing.
        const selection = window.getSelection();
        if (selection?.toString() && selection.anchorNode && el.contains(selection.anchorNode)) return;
        if (message?.role === "user" && Array.isArray(message.content) && message.content.some((part) => part.type === "image")) {
          new Notice("图片消息请使用重试按钮，或重新选择图片发送新消息");
          return;
        }
        this.beginEdit(editIndex, stripContextPreamble(text), el);
      });
    }
    this.scrollToBottom({ force: options.forceScroll });
  }

  private renderOutgoingUserMessage(text: string, attachments: ContextAttachment[]): void {
    this.toolGroup = new ToolCallGroup();
    this.locallyRenderedUserMessages += 1;
    this.renderUserMessage(text, attachments, undefined, { forceScroll: true });
  }

  // --- rendering: live events ---

  private handleAgentEvent(event: AgentEvent): void {
    switch (event.type) {
      case "agent_start":
        this.clearEmptyState();
        this.bubble?.dispose();
        this.bubble = null;
        this.setRunning(true);
        break;
      case "message_start":
        if (event.message.role === "user") this.toolGroup = new ToolCallGroup();
        if (event.message.role === "assistant") {
          this.bubble?.dispose();
          this.bubble = this.newBubble();
          this.lastBubbleError = undefined;
          // The Thinking pill IS the turn's status: mount it immediately so any
          // latency between here and the first token reads as "Thinking…".
          this.bubble.beginThinking();
        }
        break;
      case "message_update":
        this.applyStreamDelta(event.assistantMessageEvent);
        break;
      case "message_end":
        if (event.message.role === "user") {
          if (this.locallyRenderedUserMessages > 0) this.locallyRenderedUserMessages -= 1;
          else this.renderUserMessage(stripContextPreamble(messageText(event.message)), [], undefined, {}, event.message);
        }
        if (event.message.role === "assistant") this.finalizeBubble(event.message);
        break;
      case "tool_execution_start":
        this.ensureBubble().startStep(event.toolCallId, event.toolName, safeJson(event.args));
        break;
      case "tool_execution_update":
        this.ensureBubble().updateStep(event.toolCallId, event.partialResult);
        break;
      case "tool_execution_end":
        this.ensureBubble().endStep(
          event.toolCallId,
          toolResultText(event.result),
          event.isError,
          event.result,
        );
        break;
      case "agent_end":
        this.toolGroup.finish();
        this.bubble?.finalizeWithoutText();
        this.setRunning(false);
        this.statusEl.setText("");
        this.syncChrome();
        this.notifyTurnComplete();
        break;
      default:
        break;
    }
    this.scrollToBottom();
  }

  private applyStreamDelta(event: { type: string; delta?: string }): void {
    const bubble = this.bubble;
    if (!bubble) return;
    if (event.type === "text_delta" && event.delta) bubble.appendText(event.delta);
    else if (event.type === "thinking_delta" && event.delta) bubble.appendReasoning(event.delta);
  }

  private finalizeBubble(message: AgentMessage): void {
    const bubble = this.bubble;
    if (!bubble) return;
    const text = messageText(message);
    const planning = this.plugin.settings.mode === "plan";
    const hasPlanComplete = !!(text?.trim().endsWith("PLAN_COMPLETE"));
    const displayText = hasPlanComplete ? text.trim().replace(/\n?PLAN_COMPLETE\s*$/, "") : text;
    if (displayText) {
      void bubble.finalizeText(displayText, this.app, this);
      bubble.showActions({ canRetry: true, canImplement: planning && hasPlanComplete });
    } else {
      bubble.finalizeWithoutText();
    }
    const errorMessage = (message as { errorMessage?: string }).errorMessage;
    if (errorMessage) {
      bubble.showError(errorMessage);
      this.lastBubbleError = errorMessage;
    }
    const usage = assistantUsage(message);
    if (usage) {
      this.lastTurnUsage = usage;
      bubble.showUsage(usage);
    }
  }

  private newBubble(): AssistantBubble {
    return new AssistantBubble(this.messagesEl, {
      onRetry: () => void this.retryLast(),
      onImplementPlan: () => void this.implementPlan(),
      onOpenExternalLink: (target) => void this.openRenderedExternalLink(target),
      onOpenNote: (path) => void this.app.workspace.openLinkText(path, "", false),
      onContentChange: () => this.scrollToBottom(),
      onStopSubagentChild: (id) => this.service.abortSubagentChild(id),
    }, this.toolGroup);
  }

  /** Exit plan mode and send the implement prompt. */
  private async implementPlan(): Promise<void> {
    await this.exitPlanMode();
    await this.sendPrompt("Implement the proposed plan above.");
  }

  private async openRenderedExternalLink(target: string): Promise<void> {
    try {
      await openSystemUrl(target);
    } catch (error) {
      new Notice(
        t("chat.status.openLinkFailed", {
          message: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  }

  private ensureBubble(): AssistantBubble {
    this.bubble ??= this.newBubble();
    return this.bubble;
  }

  private scrollPending = false;
  private scrollForcePending = false;

  private markUserScrollIntent(): void {
    this.userScrollIntent = true;
    if (this.userScrollIntentTimer !== null) window.clearTimeout(this.userScrollIntentTimer);
    this.userScrollIntentTimer = window.setTimeout(() => {
      this.userScrollIntent = false;
      this.userScrollIntentTimer = null;
    }, 250);
  }

  private updateScrollPinning(): void {
    if (isPinnedToBottom(this.messagesEl)) {
      this.autoScrollPinned = true;
      return;
    }
    if (this.userScrollIntent) this.autoScrollPinned = false;
  }

  private scrollToBottom(options: { force?: boolean } = {}): void {
    if (!options.force && !this.autoScrollPinned) return;
    this.scrollForcePending ||= !!options.force;
    if (this.scrollPending) return;
    this.scrollPending = true;
    window.requestAnimationFrame(() => {
      const force = this.scrollForcePending;
      this.scrollPending = false;
      this.scrollForcePending = false;
      if (!force && !this.autoScrollPinned) return;
      this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
      this.autoScrollPinned = isPinnedToBottom(this.messagesEl);
    });
  }
}

/** Index of the last element matching `predicate`, or -1. */
function lastIndex<T>(items: T[], predicate: (item: T) => boolean): number {
  for (let i = items.length - 1; i >= 0; i--) {
    if (predicate(items[i])) return i;
  }
  return -1;
}

function activeNoteFolder(path: string | null): string {
  if (!path) return "";
  return path.split("/").slice(0, -1).join("/");
}

function vaultBasePath(adapter: unknown): string | null {
  const maybeAdapter = adapter as { getBasePath?: () => string };
  return typeof maybeAdapter.getBasePath === "function" ? maybeAdapter.getBasePath() : null;
}
