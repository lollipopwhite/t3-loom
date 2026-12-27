# T3 Loom ✦

<p align="center">
  <a href="#english">English</a> • <a href="#简体中文">简体中文</a> • <a href="https://t3-loom.pages.dev">Download &amp; Update Hub</a>
</p>

> 🤖 **Made with AI**: This project (desktop app, sync engine, update website, and documentation) was designed and built collaboratively with AI assistance.  
> 🤖 **AI 声明**：本项目（桌面客户端、同步合并引擎、更新网站与文档）由作者与 AI 协作开发完成。

---

<a id="english"></a>
## 🌍 English

**T3 Loom** is a zero-dependency Windows desktop sync & Swarm monitor app built for **T3 Code**.  
Switch seamlessly between Desktop and Laptop with project/chat-level SQLite smart merging, automatic fork preservation, 3 pluggable storage backends, a bilingual **EN / 中文** Morandi UI, and zero-config-loss in-app self-updates.

- 🌐 **Download & Update Website**: <https://t3-loom.pages.dev>
- 📦 **GitHub Repository**: <https://github.com/lollipopwhite/t3-loom>

### ✨ Highlights
- **3 Storage Backends (switchable anytime in Settings)**
  - 📁 **Local Sync Folder (`local-folder`) — Zero `rclone`**: Sync into OneDrive, Dropbox, Syncthing, iCloud, NAS, or USB with zero API setup.
  - ☁️ **Cloudflare R2 / S3 (`s3`) — Zero `rclone`**: Built-in Node.js AWS SigV4 client (Cloudflare R2 offers 10 GB free with zero egress fees). Secrets are isolated in `%USERPROFILE%\.t3\sync-secrets.json`.
  - 🟢 **Google Drive (`gdrive`)**: 100% backwards-compatible with existing `rclone` setups.
- **Smart SQLite Merge (`MERGE`) & True Fork Preservation**
  - Combines different projects & chats from both PCs; newer wins for single-side edits; if **both PCs edited the same chat**, the diverging branch is automatically cloned as `[Sync Branch ...]` so **zero messages are lost**.
  - **T3 Code v164 Ready**: Automatically deduplicates same-name Thread Groups across PCs and cleans `ordinal_buckets`.
  - Automatic cross-PC username & drive-root path remapping (e.g., `C:\Projects` ↔ `D:\Projects`).
- **30× Faster Scratch Sync**: Per-folder `.tar.gz` archiving + SHA-256 fingerprint incremental sync (auto-filters `node_modules`, `build`, `dist`, `.git`, etc.) with file-level `mtime` MERGE.
- **6 Coding Agents**: Antigravity (including `.system_generated/swarm/` whitelist), Claude Code, Codex, Cursor, OpenCode, and Kiro — strictly skipping all OAuth tokens & credentials.
- **Read-Only Swarm Board Monitor**: Live Overview, Board, Members, and interactive Mention Graph + Timeline Replay.
- **Bilingual UI (EN / 中文) & 6 Morandi Themes**: Instant 1-click language & light/dark theme switching in the header.
- **Zero-Config-Loss Self-Updater**: SHA-256 verification + strict program-file allowlist + automatic backup + same-port restart; never touches your preferences, secrets, or `rclone.conf`.

### 🚀 Quick Start
- **Fresh PC**: Download `t3-loom-vX.Y.Z-full.zip` from <https://t3-loom.pages.dev>, extract, and double-click **`T3-Loom.bat`**.
- **Existing PC (Zero-Config-Loss Upgrade)**: Download and run **`Update-T3-Loom.bat`** from <https://t3-loom.pages.dev>, or run in PowerShell:
  ```powershell
  irm https://t3-loom.pages.dev/update.ps1 | iex
  ```

---

<a id="简体中文"></a>
## 🇨🇳 简体中文

专为 **T3 Code**（Windows）打造的跨电脑安全同步与 Swarm 实时监看桌面工具。  
零外部 npm 依赖，内置 `node:sqlite` 实现项目/聊天级智能合并与分叉双留，支持 **三大存储后端**、**EN / 中文双语一键切换** 以及 **零配置丢失在线热更新**。

- 🌐 **下载与更新中心**：<https://t3-loom.pages.dev>
- 📦 **开源仓库**：<https://github.com/lollipopwhite/t3-loom>

### ✨ 核心特性
- **三大存储后端自由切换（App 设定页随时切）**
  - 📁 **本地同步文件夹（免 `rclone`）**：直接对接 OneDrive / Dropbox / Syncthing / iCloud / NAS / U 盘，零配置即用。
  - ☁️ **Cloudflare R2 / S3（免 `rclone`）**：纯内置 AWS SigV4 协议，R2 免费 10GB 零流量费，密钥独立保存在 `%USERPROFILE%\.t3\sync-secrets.json`。
  - 🟢 **Google Drive（`rclone`）**：100% 向下兼容原有 `t3-gdrive-sync` 配置。
- **SQLite 智能合并（MERGE）与真分叉双留**
  - 不同 Project / Chat 双向合并；同 Chat 较新版胜出；若两台电脑对同一 Chat 各自续聊，自动克隆保留另一支为 `[Sync Branch ...]`，**零消息丢失**。
  - 适配 T3 Code v164：自动合并同名 Thread Group 分组，避免重复分组。
  - 自动适配跨机用户名与盘符映射（如 `C:\Projects` ↔ `D:\Projects`）。
- **Scratch 极速归档同步**：每顶层目录打成 `.tar.gz` + SHA-256 指纹增量，自动过滤 `node_modules` / `build` / `dist` / `.git` 等，MERGE 支持单文件级较新 `mtime` 并集。
- **6 大 Coding Agent 上下文同步**：Antigravity（含 `.system_generated/swarm/` 白名单）、Claude Code、Codex、Cursor、OpenCode、Kiro，严格跳过所有 OAuth Token 与凭据。
- **Swarm 实时监看看板**：只读监看 Overview / Board / Members / Graph（含重播）。
- **中英双语界面（EN / 中文）& 6 套低饱和莫兰迪主题**：顶栏一键切换并自动保存。
- **零配置丢失在线热更新**：SHA-256 严格校验 + 文件白名单 + 自动备份旧代码 + 同端口无缝自动重启，绝不改动你的设置、密钥和 `rclone.conf`。

### 🚀 快速使用
- **全新电脑**：从 <https://t3-loom.pages.dev> 下载 `t3-loom-vX.Y.Z-full.zip` 解压，双击 **`T3-Loom.bat`**。
- **已有旧版电脑（零配置丢失升级）**：下载运行 **`Update-T3-Loom.bat`**，或在 PowerShell 执行：
  ```powershell
  irm https://t3-loom.pages.dev/update.ps1 | iex
  ```

### 🛠️ 发布新版本（Maintainer）
```powershell
node scripts/publish-release.mjs --build-only
node scripts/publish-release.mjs --bump=1.2.1 --deploy
```
