# T3 Loom ✦

专为 **T3 Code**（Windows）打造的跨电脑安全同步与 Swarm 实时监看桌面工具。  
零外部 npm 依赖，使用内置 `node:sqlite` 实现项目/聊天级智能合并与分叉双留，并支持 **三大存储后端** 与 **零配置丢失在线热更新**。

- 🌐 **下载与更新中心**：<https://t3-loom.pages.dev>
- 📦 **开源仓库**：<https://github.com/lollipopwhite/t3-loom>

## ✨ 核心特性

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
- **零配置丢失在线热更新**：SHA-256 严格校验 + 文件白名单 + 自动备份旧代码 + 同端口无缝自动重启，绝不改动你的设置、密钥和 `rclone.conf`。

## 🚀 快速使用

### 全新电脑
1. 从 <https://t3-loom.pages.dev> 下载 `t3-loom-vX.Y.Z-full.zip` 并解压。
2. 双击 **`T3-Loom.bat`** 启动桌面窗口。
3. 在「⚙️ 全部设定 & 存储后端」选择你喜欢的存储方式，点击保存即可同步！

### 已有旧版电脑（零配置丢失升级）
- 从 <https://t3-loom.pages.dev> 下载 **`Update-T3-Loom.bat`** 双击运行，或在 PowerShell 执行：
  ```powershell
  irm https://t3-loom.pages.dev/update.ps1 | iex
  ```
- 升级至 v1.1.0 后，未来新版本只需在 App 内点击「一键更新并自动重启」即可！

## 🛠️ 发布新版本（维护者）

```powershell
# 仅本地构建 site/（含 update.tar.gz、full.zip、manifest.json、Update-T3-Loom.bat）
node scripts/publish-release.mjs --build-only

# 升版本号并一键部署到 Cloudflare Pages
node scripts/publish-release.mjs --bump=1.1.1 --deploy
```
