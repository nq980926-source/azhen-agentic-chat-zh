# Cloud-only knowledge and Skills

## Sub-features

Knowledge MCP is the sole business knowledge and Skill source. Discovery is restricted to `.agentic-plugins/azhen-business-skills/skills/`, including a boundary check on returned paths. Local file tools, local Skill creation/import/migration, local/cloud switching and COS functionality are retired. User-selected images, pasted text, internal sessions and image-store behavior remain.

## How to get to it (user view)

Open chat, start a new conversation, use /skill or read_skill/load_skill/unload_skill/read_skill_file. Settings Agent shows cloud-only scope; Resources retains MCP package configuration without New skill or Repair built-ins. All cloud mutations require fresh explicit authorization, including opaque commits and moves/restores.

## Driving it with the probe harness

Run the isolated Obsidian cloud-only e2e spec. It uses no production cloud access or user data. Mock HTTP tests exercise the production MCP client and AgentService, including fresh slash invocation after a failed cloud read.

## Proof

| entry point | source | proof | status |
|---|---|---|---|
| Session reuse, concurrent reload and explicit cloud provenance | `src/agent/runtime-resource-state.ts:1` | `test/cloud-performance.test.ts:1`, `test/cloud-runtime-concurrency.test.ts:1`, `test/cloud-skill-index.test.ts:1` | `partial` |
| Local layout independent of cloud preparation | `src/ui/chat-view.ts:1` | `test/e2e/specs/startup-performance.e2e.ts:1` | `covered` |
| Startup overlap, history concurrency, closure and early catalog commands | `src/agent/session-actions.ts:1`, `src/session/session-manager.ts:1` | `test/startup-performance.test.ts:1` | `partial` |
| Business-only cloud discovery | `src/skills/cloud-skills.ts:1` | `test/cloud-skill-scope.test.ts:1` | `partial` |
| Parent and child file boundary, cloud Plan reads | `src/agent/cloud-boundary.ts:1` | `test/cloud-authorization.test.ts:1` | `partial` |
| Index, body, references, hashes and path confinement | `src/skills/cloud-skills.ts:1` | `test/cloud-skills.test.ts:1` | `partial` |
| New conversation and /skill freshness | `src/agent/agent-service.ts:1` | `test/cloud-runtime.test.ts:1` | `partial` |
| Settings and ordinary chat with no cloud | `src/settings.ts:1` | `test/e2e/specs/cloud-only.e2e.ts:1` | `covered` |
| Images preserved | `src/session/image-store.ts:1` | `test/session-images.test.ts:1` | `partial` |

## Gotchas

Last verified: 2026-11-30. Android 16 real WebView received the exact adapter/runtime bundles in memory for read-only cloud and model timing; no installed phone files were replaced. E2E uses isolated desktop/mobile emulation, not a physical Android device. Mock tests do not establish that production Skill files exist. No local or expired Skill fallback. Historic azhen-photo references remain text without the former special renderer. Per-tool allow and YOLO never bypass fresh cloud mutation consent.

Startup lane (2026-11-30): Android 16 / Obsidian 1.15.1 native timing, 18 primary process-cold samples on matched 12-leaf layouts; final candidate bundle tested on device and original 0.51.30 assets/layout restored. See release performance evidence. Isolated gated-view E2E uses Windows Obsidian 1.15.0.
