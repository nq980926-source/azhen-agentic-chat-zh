# 阿斟 Agentic Chat

Obsidian 中的 AI 聊天插件，Windows 与 Android 共用同一安装包。

业务知识库和 Skill 仅从腾讯云 Knowledge MCP 加载。保留模型配置、云端 Memory、联网搜索、财务核验与图表、用户选图及聊天历史。插件不向 AI 提供本地业务文件管理工具，不读取活动笔记作为自动上下文。用户明确粘贴的文字和选择的图片仍可发送。

## 云端 Skill

复用现有 Knowledge MCP 的目录列举、文件读取、审批、哈希和变更保护机制。仅在现有云端业务目录 `.agentic-plugins/azhen-business-skills/skills/` 内发现 `SKILL.md`，不扫描 Knowledge 根目录、其它备份或临时目录；支持 `read_skill`、`load_skill`、`unload_skill`、`read_skill_file` 与 Skill 目录内的文本参考资料。新开对话会刷新索引；读取失败或结果不完整时明确提示，普通聊天仍可继续，无本地或过期缓存兜底。

不合并本地插件 Skill 或内置 Skill，不自动创建、迁移或上传本地 Skill。云端变更（含 Skill、批量提交、移动、删除及恢复）逐次要求用户明确授权，不接受常驻允许绕过。

## 图片与升级

普通图片发送、识别、显示及 0.51.29 的 SessionImageStore 修复保留。COS 上传、设置和专用解析已移除；历史 `azhen-photo://` 引用保留原文。不会自动删除用户文件、照片、存储桶或服务器资源。

升级仅丢弃旧 `knowledgeMode`、`knowledgeModeMigration`、`photos` 设置，不重置有效模型、API、MCP、Memory 等配置；不会自动读取或删除旧照片认证存储。

## 正式版安装

仓库：`nq980926-source/azhen-agentic-chat-zh`。正式版为 `0.51.31`，可通过 BRAT 安装或更新。Release 提供 `main.js`、`manifest.json`、`styles.css` 和完整安装 ZIP。Latest 为 0.51.31；保留 0.51.30 和已验收的冷启动测试版供回退。

本版本已通过用户 Android 实机验收：9 个业务 Skill 的来源、响应速度、云端知识库读写及普通图片功能正常。不会自动上传、覆盖或删除云端文件。

## 开发验证

基线提交：`5303d3fcd28b0c0a1366d7d4da82c7387600b37d`。参见 `AGENTS.md` 与发布验证报告。开发使用 `npm ci`，`npm run typecheck`，针对性 Vitest 测试及生产构建。

## Desktop and mobile compatibility

The plugin supports desktop and mobile. Desktop file safety uses the guard `if (!Platform.isDesktopApp) return;` before optional realpath checks: never load Node modules on mobile. This retained helper supports user-selected images and internal storage; it does not grant AI local business access.

**Proxy support.** Plugin-owned HTTP proxy settings use Obsidian desktop's Node networking path when configured. On mobile, leave the plugin proxy fields empty and use the device/VPN/network-level routing instead.

OAuth sign-in uses a localhost callback on desktop and an `obsidian://agentic-chat-mcp-oauth` callback on mobile when the provider supports app redirects. Providers that require localhost redirects still require Obsidian desktop sign-in or bearer/static-header auth.

本版本按会话复用云端 Skill 轻量索引，新对话重新发现；正文按需校验读取，工具以 `knowledge-mcp://` 明确标注来源。诊断与性能对照见 [test.3 修正报告](docs/releases/0.51.30-cloud-test.3.md)。

## Android 冷启动优化

正式版 `0.51.31` 基于已验收的 `0.51.31-startup-test.1` 发布。聊天页恢复不再阻塞工作区布局，保留上次选择的笔记或工作台，活动聊天页后台准备云端资源及会话。冷启动、保持选中页面、启动后立即新建对话与发送、历史聊天显示及打开均已通过用户 Android 实机验收。计时、样本条件及限制见 [冷启动专项报告](docs/releases/0.51.31-startup-test.1.md)。
