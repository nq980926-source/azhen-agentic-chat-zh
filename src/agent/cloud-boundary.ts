import type { AgenticChatSettings } from "../settings-schema";
import { isAzhenKnowledgeMcpEndpoint } from "./azhen-knowledge-policy";
/** Defense in depth for old model transcripts and child tool calls. */
export const LOCAL_BUSINESS_TOOLS = new Set([
  "read", "write", "edit", "rename", "delete", "vault_inspect", "ls", "search", "find", "grep",
  "get_active_note", "get_backlinks", "get_links", "local_graph", "get_properties", "set_properties",
  "import_pdf", "import_document", "search_memory", "remember", "create_skill",
]);
// All other Knowledge tools, including opaque commits, restores and future
// mutations, require fresh authorization. Tool names/annotations cannot opt out.
export const KNOWLEDGE_READ_TOOLS = new Set([
  "list_files", "read_file", "read_files", "search_files", "search_content", "browse_files",
  "preview_file_change", "list_recovery_versions", "preview_restore", "get_operation", "read_feedback",
]);

export function isKnowledgeTool(settings: AgenticChatSettings, name: string): boolean {
  if (!name.startsWith("mcp__")) return false;
  const id = name.slice(5).split("__")[0];
  const state = settings.plugins.mcpState[id];
  const configured = settings.mcp.servers.find(s => s.id === id);
  if (configured) return isAzhenKnowledgeMcpEndpoint(configured.url);
  // Runtime refresh synchronizes lastUrl from the actual mcp.json endpoint.
  // The historical write-policy marker is never a source authorization.
  return isAzhenKnowledgeMcpEndpoint(state?.lastUrl);
}
export function isKnowledgeRead(settings: AgenticChatSettings, name: string): boolean {
  return isKnowledgeTool(settings, name) && KNOWLEDGE_READ_TOOLS.has(name.split("__").slice(2).join("__"));
}
export function allowsBusinessTool(settings: AgenticChatSettings, name: string): boolean {
  if (LOCAL_BUSINESS_TOOLS.has(name)) return false;
  if (!name.startsWith("mcp__") || isKnowledgeTool(settings, name)) return true;
  const remote = name.split("__").slice(2).join("__");
  return !LOCAL_BUSINESS_TOOLS.has(remote) && !KNOWLEDGE_READ_TOOLS.has(remote) && !/(filesystem|vault|execute|shell|terminal|bash|powershell|(?:read|write|edit|append|create|delete|remove|move|rename|list|search)[_-]?(?:files?|directory|folders?|notes?|documents?)|commit_file_change|restore_file)/i.test(remote);
}
