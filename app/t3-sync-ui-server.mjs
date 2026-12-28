// T3 Code <-> Google Drive Desktop UI Server (Zero-Dependency Node.js 22.5+ / Electron Node)
// Supports all T3 Code agents (Antigravity, Claude Code, Codex, Cursor, OpenCode, Kiro),
// full UI-editable settings, SSE live progress, T3 process guard, schema version check,
// Project+Chat SQLite merge with fork preservation, auto path remapping, Git reminder, and backup restore.

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import {
  syncScratchBundles,
  syncBundledDir,
  scanScratchEntries,
  scanUniversalBundleEntries,
  parseTarGzBuffer,
  splitBufferIntoParts,
  reassembleVerifiedParts,
} from "./t3-scratch-bundle.mjs";
import {
  createStorageBackend,
  readS3Secrets,
  writeS3Secrets,
  getMaskedS3Secrets,
  suggestDefaultLocalSyncDir,
} from "./t3-storage-backend.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const USER_PROFILE = process.env.USERPROFILE || os.homedir();
const APPDATA = process.env.APPDATA || path.join(USER_PROFILE, "AppData", "Roaming");
const LOCAL_APPDATA = process.env.LOCALAPPDATA || path.join(USER_PROFILE, "AppData", "Local");
const T3_ROOT = path.join(USER_PROFILE, ".t3");
const T3_USERDATA = path.join(T3_ROOT, "userdata");
const T3_SCRATCH = path.join(T3_ROOT, "scratch");
const LOCAL_STATE_FILE = path.join(T3_ROOT, "sync-local-state.json");
const LOCAL_BACKUP_ROOT = path.join(T3_ROOT, "sync-backups");
const RCLONE_CONF_DIR = path.join(APPDATA, "rclone");

const CONFIG_PS1_PATH = path.join(__dirname, "t3-gdrive-config.ps1");
const PREFS_JSON_PATH = path.join(__dirname, "t3-sync-ui-prefs.json");
const MERGE_SCRIPT_PATH = path.join(__dirname, "t3-merge-db.mjs");
const UI_HTML_PATH = path.join(__dirname, "t3-sync-ui.html");
const VERSION_JSON_PATH = path.join(__dirname, "version.json");
const UPDATE_BACKUP_ROOT = path.join(__dirname, "_update-backups");

// Strict program-file allowlist for in-app self-updater.
// NEVER includes user settings, credentials, rclone.conf, or t3-gdrive-config.ps1.
const UPDATER_ALLOWED_FILES = new Set([
  "version.json",
  "t3-sync-ui-server.mjs",
  "t3-sync-ui.html",
  "t3-merge-db.mjs",
  "t3-scratch-bundle.mjs",
  "t3-storage-backend.mjs",
  "t3-gdrive-sync.ps1",
  "T3-Loom.bat",
  "T3-Sync-UI.bat",
  "T3-Sync-GDrive.bat",
  "Reconnect-GDrive-Token.bat",
  "README.md",
]);

function readVersionInfo() {
  const fallback = {
    name: "T3 Loom",
    slug: "t3-loom",
    version: "1.1.0",
    releaseDate: "2026-12-28",
    updateUrl: "https://t3-loom.pages.dev/manifest.json",
    websiteUrl: "https://t3-loom.pages.dev",
    repoUrl: "https://github.com/lollipopwhite/t3-loom",
    changelog: [],
  };
  if (!fs.existsSync(VERSION_JSON_PATH)) return fallback;
  try {
    const parsed = JSON.parse(fs.readFileSync(VERSION_JSON_PATH, "utf8"));
    return { ...fallback, ...parsed };
  } catch {
    return fallback;
  }
}

// ---------------------------------------------------------------------------
// Agent Definitions (Conversation/Session paths ONLY — strictly excluding auth/tokens/caches)
// ---------------------------------------------------------------------------

const AGENT_SPECS = [
  {
    id: "antigravity",
    name: "Antigravity",
    icon: "✨",
    desc: "T3 内置 Antigravity 对话与 Brain（自动跳过 OAuth Token 与设备 ID）",
    descEn: "Built-in Antigravity chats & brain (auto-skips OAuth tokens & device IDs)",
    detectPath: () => path.join(T3_USERDATA, "providers", "antigravity"),
  },
  {
    id: "claude",
    name: "Claude Code",
    icon: "🧡",
    desc: "~/.claude/projects 与 history.jsonl（跳过登录凭据与缓存）",
    descEn: "~/.claude/projects & history.jsonl (skips credentials & caches)",
    detectPath: () => path.join(USER_PROFILE, ".claude"),
    dirs: [{ local: path.join(USER_PROFILE, ".claude", "projects"), remoteSub: "agents/claude/projects" }],
    files: [{ local: path.join(USER_PROFILE, ".claude", "history.jsonl"), remoteSub: "agents/claude/history.jsonl" }],
    excludes: ["**/.credentials*", "**/cache/**", "**/debug/**", "**/telemetry/**"],
  },
  {
    id: "codex",
    name: "Codex",
    icon: "💠",
    desc: "~/.codex/sessions 与 history.jsonl（跳过 auth.json 与日志）",
    descEn: "~/.codex/sessions & history.jsonl (skips auth.json & logs)",
    detectPath: () => path.join(USER_PROFILE, ".codex"),
    dirs: [{ local: path.join(USER_PROFILE, ".codex", "sessions"), remoteSub: "agents/codex/sessions" }],
    files: [{ local: path.join(USER_PROFILE, ".codex", "history.jsonl"), remoteSub: "agents/codex/history.jsonl" }],
    excludes: ["**/auth.json", "**/log/**", "**/tmp/**", "**/cache/**"],
  },
  {
    id: "cursor",
    name: "Cursor Agent",
    icon: "🖱️",
    desc: "~/.cursor/chats 对话目录（跳过凭据与临时缓存）",
    descEn: "~/.cursor/chats conversation directory (skips tokens & caches)",
    detectPath: () => path.join(USER_PROFILE, ".cursor"),
    dirs: [{ local: path.join(USER_PROFILE, ".cursor", "chats"), remoteSub: "agents/cursor/chats" }],
    files: [],
    excludes: ["**/*token*", "**/*auth*", "**/cache/**", "**/logs/**"],
  },
  {
    id: "opencode",
    name: "OpenCode",
    icon: "🧩",
    desc: "~/.local/share/opencode 会话存储（跳过 auth.json 与日志）",
    descEn: "~/.local/share/opencode session storage (skips auth.json & logs)",
    detectPath: () => {
      const p1 = path.join(USER_PROFILE, ".local", "share", "opencode");
      const p2 = path.join(APPDATA, "opencode");
      return fs.existsSync(p1) ? p1 : p2;
    },
    dirs: [{
      local: fs.existsSync(path.join(USER_PROFILE, ".local", "share", "opencode", "storage"))
        ? path.join(USER_PROFILE, ".local", "share", "opencode", "storage")
        : path.join(USER_PROFILE, ".local", "share", "opencode"),
      remoteSub: "agents/opencode/data",
    }],
    files: [],
    excludes: ["**/auth.json", "**/*token*", "**/log/**", "**/logs/**", "**/cache/**", "**/bin/**"],
  },
  {
    id: "kiro",
    name: "Kiro",
    icon: "👻",
    desc: "~/.kiro 对话与配置（跳过凭据、Token 与缓存）",
    descEn: "~/.kiro sessions & context (skips credentials, tokens & caches)",
    detectPath: () => path.join(USER_PROFILE, ".kiro"),
    dirs: [{ local: path.join(USER_PROFILE, ".kiro", "sessions"), remoteSub: "agents/kiro/sessions" }],
    files: [],
    excludes: ["**/*token*", "**/*auth*", "**/*secret*", "**/cache/**", "**/logs/**"],
  },
];

// ---------------------------------------------------------------------------
// Config & Preferences (All UI-editable)
// ---------------------------------------------------------------------------

function hasExistingGDriveSetup() {
  if (fs.existsSync(PREFS_JSON_PATH)) return true;
  const rcloneConf = path.join(RCLONE_CONF_DIR, "rclone.conf");
  if (fs.existsSync(rcloneConf)) {
    try {
      const txt = fs.readFileSync(rcloneConf, "utf8");
      if (/\[gdrive\]/i.test(txt) || /type\s*=\s*drive/i.test(txt)) return true;
    } catch {}
  }
  return false;
}

function defaultConfig() {
  const vInfo = readVersionInfo();
  return {
    theme: "berry-dark",
    lang: "zh",
    storageBackend: hasExistingGDriveSetup() ? "gdrive" : "local-folder",
    localSyncDir: suggestDefaultLocalSyncDir(),
    s3Endpoint: "",
    s3Bucket: "",
    s3Region: "auto",
    s3Prefix: "T3-Code-Sync",
    remoteName: "gdrive",
    remoteFolder: "T3-Code-Sync",
    autoCheckUpdates: true,
    updateManifestUrl: vInfo.updateUrl,
    syncAttachments: true,
    syncSettings: true,
    syncClientUiSettings: false,
    syncScratch: true,
    syncScratchBundle: true,
    fastBundleAll: true,
    maxPackSizeMB: 30,
    syncTimeWindowDays: 0,
    scratchSelectedFolders: null,
    scratchMaxFileSize: "25M",
    scratchExtraExcludes: "",
    excludeBrainTemp: true,
    agents: {
      antigravity: true,
      claude: true,
      codex: true,
      cursor: false,
      opencode: false,
      kiro: false,
    },
    equivalentPathRoots: [["C:\\Projects", "D:\\Projects"]],
    maxLocalBackups: 5,
    rcloneTransfers: 8,
    rcloneCheckers: 16,
    driveChunkSize: "64M",
  };
}

function loadConfig() {
  const cfg = defaultConfig();

  // Base defaults from t3-gdrive-config.ps1
  if (fs.existsSync(CONFIG_PS1_PATH)) {
    const raw = fs.readFileSync(CONFIG_PS1_PATH, "utf8");
    const getStr = (name) => {
      const m = raw.match(new RegExp(`\\$${name}\\s*=\\s*"([^"]+)"`));
      return m ? m[1] : null;
    };
    const getBool = (name) => {
      const m = raw.match(new RegExp(`\\$${name}\\s*=\\s*\\$(true|false)`, "i"));
      return m ? m[1].toLowerCase() === "true" : null;
    };
    const getNum = (name) => {
      const m = raw.match(new RegExp(`\\$${name}\\s*=\\s*(\\d+)`));
      return m ? Number(m[1]) : null;
    };

    cfg.remoteName = getStr("RemoteName") || cfg.remoteName;
    cfg.remoteFolder = getStr("RemoteFolder") || cfg.remoteFolder;
    cfg.scratchMaxFileSize = getStr("ScratchMaxFileSize") || cfg.scratchMaxFileSize;
    cfg.driveChunkSize = getStr("DriveChunkSize") || cfg.driveChunkSize;

    const bSettings = getBool("SyncSettings"); if (bSettings !== null) cfg.syncSettings = bSettings;
    const bUi = getBool("SyncClientUiSettings"); if (bUi !== null) cfg.syncClientUiSettings = bUi;
    const bProv = getBool("SyncProviders"); if (bProv !== null) cfg.agents.antigravity = bProv;
    const bBrain = getBool("ExcludeBrainTemp"); if (bBrain !== null) cfg.excludeBrainTemp = bBrain;
    const bScratch = getBool("SyncScratch"); if (bScratch !== null) cfg.syncScratch = bScratch;
    const bScratchBundle = getBool("SyncScratchBundle"); if (bScratchBundle !== null) cfg.syncScratchBundle = bScratchBundle;

    const nBak = getNum("MaxLocalBackups"); if (nBak !== null) cfg.maxLocalBackups = nBak;
    const nTr = getNum("RcloneTransfers"); if (nTr !== null) cfg.rcloneTransfers = nTr;
    const nCh = getNum("RcloneCheckers"); if (nCh !== null) cfg.rcloneCheckers = nCh;

    const rootsBlock = raw.match(/\$EquivalentPathRoots\s*=\s*@\(([\s\S]*?)\n\)/);
    if (rootsBlock) {
      const groups = [];
      for (const lm of rootsBlock[1].matchAll(/@\(([^)]+)\)/g)) {
        const items = [...lm[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
        if (items.length >= 2) groups.push(items);
      }
      if (groups.length > 0) cfg.equivalentPathRoots = groups;
    }
  }

  // UI saved preferences override everything cleanly
  if (fs.existsSync(PREFS_JSON_PATH)) {
    try {
      const p = JSON.parse(fs.readFileSync(PREFS_JSON_PATH, "utf8"));
      if (typeof p.theme === "string") cfg.theme = p.theme;
      if (p.lang === "en" || p.lang === "zh") cfg.lang = p.lang;
      if (typeof p.storageBackend === "string" && ["local-folder", "s3", "gdrive"].includes(p.storageBackend.trim())) {
        cfg.storageBackend = p.storageBackend.trim();
      }
      if (typeof p.localSyncDir === "string" && p.localSyncDir.trim()) cfg.localSyncDir = p.localSyncDir.trim();
      if (typeof p.s3Endpoint === "string") cfg.s3Endpoint = p.s3Endpoint.trim();
      if (typeof p.s3Bucket === "string") cfg.s3Bucket = p.s3Bucket.trim();
      if (typeof p.s3Region === "string" && p.s3Region.trim()) cfg.s3Region = p.s3Region.trim();
      if (typeof p.s3Prefix === "string") cfg.s3Prefix = p.s3Prefix.trim();
      if (typeof p.remoteName === "string" && p.remoteName.trim()) cfg.remoteName = p.remoteName.trim();
      if (typeof p.remoteFolder === "string" && p.remoteFolder.trim()) cfg.remoteFolder = p.remoteFolder.trim();
      if (typeof p.autoCheckUpdates === "boolean") cfg.autoCheckUpdates = p.autoCheckUpdates;
      if (typeof p.updateManifestUrl === "string" && p.updateManifestUrl.trim()) cfg.updateManifestUrl = p.updateManifestUrl.trim();
      if (typeof p.syncAttachments === "boolean") cfg.syncAttachments = p.syncAttachments;
      if (typeof p.syncSettings === "boolean") cfg.syncSettings = p.syncSettings;
      if (typeof p.syncClientUiSettings === "boolean") cfg.syncClientUiSettings = p.syncClientUiSettings;
      if (typeof p.syncScratch === "boolean") cfg.syncScratch = p.syncScratch;
      if (typeof p.syncScratchBundle === "boolean") cfg.syncScratchBundle = p.syncScratchBundle;
      if (typeof p.fastBundleAll === "boolean") cfg.fastBundleAll = p.fastBundleAll;
      if (Number.isFinite(Number(p.maxPackSizeMB))) cfg.maxPackSizeMB = Math.max(5, Math.min(200, Number(p.maxPackSizeMB)));
      if (Number.isFinite(Number(p.syncTimeWindowDays))) cfg.syncTimeWindowDays = Math.max(0, Math.min(3650, Math.floor(Number(p.syncTimeWindowDays))));
      if (p.scratchSelectedFolders === null) cfg.scratchSelectedFolders = null;
      else if (Array.isArray(p.scratchSelectedFolders)) cfg.scratchSelectedFolders = p.scratchSelectedFolders.map((x) => String(x));
      if (typeof p.scratchMaxFileSize === "string") cfg.scratchMaxFileSize = p.scratchMaxFileSize.trim();
      if (typeof p.scratchExtraExcludes === "string") cfg.scratchExtraExcludes = p.scratchExtraExcludes;
      if (typeof p.excludeBrainTemp === "boolean") cfg.excludeBrainTemp = p.excludeBrainTemp;
      if (p.agents && typeof p.agents === "object") {
        for (const spec of AGENT_SPECS) {
          if (typeof p.agents[spec.id] === "boolean") cfg.agents[spec.id] = p.agents[spec.id];
        }
      }
      if (Array.isArray(p.equivalentPathRoots)) {
        cfg.equivalentPathRoots = p.equivalentPathRoots
          .filter((g) => Array.isArray(g) && g.length >= 2 && g[0].trim() && g[1].trim())
          .map((g) => g.map((x) => String(x).trim()));
      }
      if (Number.isFinite(Number(p.maxLocalBackups))) cfg.maxLocalBackups = Math.max(1, Math.min(30, Number(p.maxLocalBackups)));
      if (Number.isFinite(Number(p.rcloneTransfers))) cfg.rcloneTransfers = Math.max(1, Math.min(32, Number(p.rcloneTransfers)));
      if (Number.isFinite(Number(p.rcloneCheckers))) cfg.rcloneCheckers = Math.max(1, Math.min(32, Number(p.rcloneCheckers)));
      if (typeof p.driveChunkSize === "string" && /^\d+[MG]$/i.test(p.driveChunkSize.trim())) {
        cfg.driveChunkSize = p.driveChunkSize.trim().toUpperCase();
      }
    } catch {}
  }

  return cfg;
}

function savePrefs(input) {
  const cur = loadConfig();
  const merged = {
    ...cur,
    ...input,
    agents: { ...cur.agents, ...(input.agents || {}) },
  };
  fs.writeFileSync(PREFS_JSON_PATH, JSON.stringify(merged, null, 2), "utf8");
  return loadConfig();
}

function resetPrefs() {
  if (fs.existsSync(PREFS_JSON_PATH)) fs.rmSync(PREFS_JSON_PATH, { force: true });
  return loadConfig();
}

function detectAgentsInfo(cfg) {
  return AGENT_SPECS.map((spec) => {
    const p = spec.detectPath();
    const installed = !!p && fs.existsSync(p);
    return {
      id: spec.id,
      name: spec.name,
      icon: spec.icon,
      desc: spec.desc,
      descEn: spec.descEn || spec.desc,
      installed,
      enabled: !!cfg.agents[spec.id],
      path: p,
    };
  });
}

// ---------------------------------------------------------------------------
// System Helpers
// ---------------------------------------------------------------------------

function findRcloneExe() {
  const candidates = [
    path.join(__dirname, "rclone.exe"),
    path.join(__dirname, "bin", "rclone.exe"),
    path.join(LOCAL_APPDATA, "Microsoft", "WinGet", "Links", "rclone.exe"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }

  const pkgBase = path.join(LOCAL_APPDATA, "Microsoft", "WinGet", "Packages");
  if (fs.existsSync(pkgBase)) {
    try {
      for (const dir of fs.readdirSync(pkgBase)) {
        if (!dir.startsWith("Rclone.Rclone")) continue;
        const full = path.join(pkgBase, dir);
        for (const sub of fs.readdirSync(full)) {
          const exe = path.join(full, sub, "rclone.exe");
          if (fs.existsSync(exe)) return exe;
        }
      }
    } catch {}
  }

  const where = spawnSync("where.exe", ["rclone.exe"], { encoding: "utf8" });
  if (where.status === 0 && where.stdout.trim()) {
    return where.stdout.trim().split(/\r?\n/)[0].trim();
  }
  return null;
}

function buildT3ProcessQueryPs() {
  return `
$ErrorActionPreference = 'SilentlyContinue'
$selfPid = ${process.pid}
$parentPid = ${process.ppid || 0}
$all = @(Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, ExecutablePath, CommandLine)
$byId = @{}
$byParent = @{}
foreach ($p in $all) {
  $id = [int]$p.ProcessId
  $ppid = [int]$p.ParentProcessId
  $byId[$id] = $p
  if (-not $byParent.ContainsKey($ppid)) { $byParent[$ppid] = New-Object System.Collections.ArrayList }
  [void]$byParent[$ppid].Add($p)
}

$protected = New-Object 'System.Collections.Generic.HashSet[int]'
[void]$protected.Add($selfPid)
if ($parentPid -gt 0) { [void]$protected.Add($parentPid) }

foreach ($start in @($selfPid, $parentPid)) {
  $cur = $start
  $hops = 0
  while ($cur -gt 0 -and $hops -lt 64 -and $byId.ContainsKey($cur)) {
    [void]$protected.Add($cur)
    $next = [int]$byId[$cur].ParentProcessId
    if ($next -le 0 -or $protected.Contains($next)) { break }
    $cur = $next
    $hops++
  }
}

$queue = New-Object 'System.Collections.Generic.Queue[int]'
$queue.Enqueue($selfPid)
while ($queue.Count -gt 0) {
  $cur = $queue.Dequeue()
  if ($byParent.ContainsKey($cur)) {
    foreach ($child in $byParent[$cur]) {
      $cid = [int]$child.ProcessId
      if ($protected.Add($cid)) { $queue.Enqueue($cid) }
    }
  }
}

foreach ($p in $all) {
  if ($p.CommandLine -and $p.CommandLine -like '*t3-sync-ui-server.mjs*') {
    [void]$protected.Add([int]$p.ProcessId)
  }
}

$t3CoreIds = New-Object 'System.Collections.Generic.HashSet[int]'
foreach ($p in $all) {
  $id = [int]$p.ProcessId
  if ($protected.Contains($id)) { continue }
  if ($p.Name -like 'T3 Code*') {
    [void]$t3CoreIds.Add($id)
  }
}

function Has-T3Ancestor([int]$pidToCheck) {
  $cur = $pidToCheck
  $seen = New-Object 'System.Collections.Generic.HashSet[int]'
  $hops = 0
  while ($cur -gt 0 -and $hops -lt 32 -and $byId.ContainsKey($cur)) {
    $pp = [int]$byId[$cur].ParentProcessId
    if ($pp -le 0 -or -not $seen.Add($pp)) { return $false }
    if ($protected.Contains($pp)) { return $false }
    if ($t3CoreIds.Contains($pp)) { return $true }
    $cur = $pp
    $hops++
  }
  return $false
}

$matched = @()
foreach ($p in $all) {
  $id = [int]$p.ProcessId
  if ($protected.Contains($id)) { continue }
  $name = [string]$p.Name
  $exe = [string]$p.ExecutablePath
  $cmd = [string]$p.CommandLine

  if ($name -ieq 'conhost.exe') { continue }

  $isT3Main = ($name -like 'T3 Code*')
  $isT3Monitor = ($name -like 't3-resource-monitor*')
  $isT3Exe = ($exe -and ($exe -like '*\\t3code\\*' -or $exe -like '*\\.t3\\userdata\\*'))
  $isT3Agy = ($name -like 'agy*') -and (
    ($exe -and ($exe -like '*\\t3code\\*' -or $exe -like '*\\.t3\\*')) -or
    ($cmd -and ($cmd -like '*\\t3code\\*' -or $cmd -like '*\\.t3\\userdata*' -or $cmd -like '*antigravity-acp*'))
  )
  $isChildOfT3 = Has-T3Ancestor $id

  if ($isT3Main -or $isT3Monitor -or $isT3Exe -or $isT3Agy -or $isChildOfT3) {
    $matched += [pscustomobject]@{
      pid = $id
      ppid = [int]$p.ParentProcessId
      name = $name
      isMain = [bool]$isT3Main
    }
  }
}

if ($matched.Count -gt 0) { ConvertTo-Json -InputObject @($matched) -Compress } else { '[]' }
`;
}

function parseT3ProcessJson(stdout) {
  const txt = String(stdout || "").trim();
  if (!txt) return [];
  try {
    const parsed = JSON.parse(txt);
    const arr = Array.isArray(parsed) ? parsed : [parsed];
    return arr.filter((x) => x && Number.isInteger(Number(x.pid)) && Number(x.pid) !== process.pid && Number(x.pid) !== process.ppid);
  } catch {
    return [];
  }
}

function execPowerShellAsync(psScript, timeoutMs = 10000) {
  return new Promise((resolve) => {
    const child = spawn("powershell.exe", ["-NoProfile", "-Command", psScript], {
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let done = false;
    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        try { child.kill(); } catch {}
        resolve({ status: -1, stdout, stderr: stderr || "timeout" });
      }
    }, timeoutMs);
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("error", (err) => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        resolve({ status: -1, stdout, stderr: err.message });
      }
    });
    child.on("close", (code) => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        resolve({ status: code ?? 0, stdout, stderr });
      }
    });
  });
}

function getRunningT3Processes() {
  const r = spawnSync("powershell.exe", ["-NoProfile", "-Command", buildT3ProcessQueryPs()], {
    encoding: "utf8",
    timeout: 8000,
    windowsHide: true,
  });
  if (r.status !== 0) return [];
  return parseT3ProcessJson(r.stdout);
}

async function getRunningT3ProcessesAsync() {
  const r = await execPowerShellAsync(buildT3ProcessQueryPs(), 8000);
  if (r.status !== 0) return [];
  return parseT3ProcessJson(r.stdout);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function sendGracefulCloseAsync(pids) {
  const safePids = pids.map((x) => Number(x)).filter((n) => Number.isInteger(n) && n > 0 && n !== process.pid && n !== process.ppid);
  if (safePids.length === 0) return 0;
  const ps = `
$ErrorActionPreference = 'SilentlyContinue'
$sent = 0
foreach ($id in @(${safePids.join(",")})) {
  $p = Get-Process -Id $id
  if ($p -and $p.MainWindowHandle -ne 0) {
    if ($p.CloseMainWindow()) { $sent++ }
  }
}
Write-Output $sent
`;
  const r = await execPowerShellAsync(ps, 5000);
  return Number(String(r.stdout || "").trim()) || 0;
}

async function forceStopPidsAsync(pids) {
  const safePids = pids.map((x) => Number(x)).filter((n) => Number.isInteger(n) && n > 0 && n !== process.pid && n !== process.ppid);
  if (safePids.length === 0) return;
  const ps = `
$ErrorActionPreference = 'SilentlyContinue'
foreach ($id in @(${safePids.join(",")})) {
  Stop-Process -Id $id -Force
}
`;
  await execPowerShellAsync(ps, 6000);
}

async function stopT3ProcessesAsync({ dryRun = false } = {}) {
  const initial = await getRunningT3ProcessesAsync();
  if (dryRun) {
    return { ok: true, dryRun: true, wouldStop: initial };
  }
  if (initial.length === 0) {
    logInfo("✅ 当前没有运行中的 T3 Code 进程，可以直接同步。", "ok");
    return { ok: true, alreadyStopped: true, gracefulStopped: [], forceStopped: [], remaining: [] };
  }

  const mainPids = initial.filter((p) => p.isMain).map((p) => p.pid);

  // Phase 1: Graceful shutdown via CloseMainWindow() so SQLite WAL flushes safely
  setProgress(25, "[1/2] 正在发送优雅关闭信号（保护 SQLite WAL）...");
  logInfo(`[1/2] 检测到 ${initial.length} 个 T3 进程，优先尝试优雅关闭主窗口以安全落盘 SQLite WAL...`, "info");
  const sentCount = await sendGracefulCloseAsync(mainPids);
  if (sentCount > 0) {
    logInfo(`  已向 ${sentCount} 个 T3 主窗口发送关闭信号，等待进程自然退出（最多 4 秒）...`, "info");
  } else {
    logInfo("  未检测到可见 T3 主窗口（可能最小化至托盘或仅为后台子进程），稍候后执行精准清理...", "info");
  }

  let remaining = initial;
  const phase1Deadline = Date.now() + (sentCount > 0 ? 4000 : 1200);
  while (Date.now() < phase1Deadline) {
    await sleep(300);
    remaining = await getRunningT3ProcessesAsync();
    if (remaining.length === 0) break;
  }

  const remainingSet1 = new Set(remaining.map((p) => p.pid));
  const gracefulStopped = initial.filter((p) => !remainingSet1.has(p.pid));
  if (gracefulStopped.length > 0) {
    logInfo(`  阶段一已优雅退出 ${gracefulStopped.length} 个进程。`, "ok");
  }

  // Phase 2: Force cleanup ONLY on remaining verified T3 PIDs
  let forceStopped = [];
  if (remaining.length > 0) {
    setProgress(70, `[2/2] 正在精准清理残留的 ${remaining.length} 个 T3 进程...`);
    logInfo(`[2/2] 仍有 ${remaining.length} 个残留 T3 进程：${remaining.map((p) => `${p.name}(${p.pid})`).join(", ")}，正在执行精准清理...`, "warn");
    const toForce = remaining.slice();
    await forceStopPidsAsync(toForce.map((p) => p.pid));

    const phase2Deadline = Date.now() + 1500;
    while (Date.now() < phase2Deadline) {
      await sleep(250);
      remaining = await getRunningT3ProcessesAsync();
      if (remaining.length === 0) break;
    }

    const remainingSet2 = new Set(remaining.map((p) => p.pid));
    forceStopped = toForce.filter((p) => !remainingSet2.has(p.pid));
  }

  const ok = remaining.length === 0;
  if (ok) {
    setProgress(100, "全部 T3 进程已关闭 ✨");
    logInfo(`✅ 已彻底关闭全部 T3 进程（优雅退出 ${gracefulStopped.length} 个，精准清理 ${forceStopped.length} 个），同步已解锁！`, "ok");
  } else {
    logInfo(`⚠️ 仍有 ${remaining.length} 个进程未能关闭：${remaining.map((p) => `${p.name}(${p.pid})`).join(", ")}`, "err");
  }

  return { ok, gracefulStopped, forceStopped, remaining };
}

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(filePath, "r");
  const buf = Buffer.allocUnsafe(1024 * 1024);
  try {
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      hash.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex").toUpperCase();
}

function getDbFingerprint(dir) {
  const dbPath = path.join(dir, "statev2.sqlite");
  if (!fs.existsSync(dbPath)) return null;
  const parts = [`db:${sha256File(dbPath)}`];
  const walPath = path.join(dir, "statev2.sqlite-wal");
  if (fs.existsSync(walPath)) parts.push(`wal:${sha256File(walPath)}`);
  return parts.join("|");
}

function getLatestDbWriteTime(dir) {
  let latest = null;
  for (const name of ["statev2.sqlite", "statev2.sqlite-wal"]) {
    const p = path.join(dir, name);
    if (fs.existsSync(p)) {
      const t = fs.statSync(p).mtime;
      if (!latest || t > latest) latest = t;
    }
  }
  return latest;
}

function formatLocalTime(d) {
  if (!d) return "N/A";
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function readJsonIfExists(p) {
  if (!fs.existsSync(p)) return null;
  try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return null; }
}

function writeJsonUtf8(p, obj) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(obj, null, 2), "utf8");
}

function copySqliteTriplet(srcDir, dstDir, dbName) {
  const srcDb = path.join(srcDir, dbName);
  if (!fs.existsSync(srcDb)) throw new Error(`Database not found: ${srcDb}`);
  fs.mkdirSync(dstDir, { recursive: true });
  fs.copyFileSync(srcDb, path.join(dstDir, dbName));
  for (const suf of ["-wal", "-shm"]) {
    const s = path.join(srcDir, dbName + suf);
    const d = path.join(dstDir, dbName + suf);
    if (fs.existsSync(s)) fs.copyFileSync(s, d);
    else if (fs.existsSync(d)) fs.unlinkSync(d);
  }
}

function backupLocalState(maxBackups) {
  const localDb = path.join(T3_USERDATA, "statev2.sqlite");
  if (!fs.existsSync(localDb)) return null;
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const backupDir = path.join(LOCAL_BACKUP_ROOT, stamp);
  copySqliteTriplet(T3_USERDATA, backupDir, "statev2.sqlite");
  for (const cfg of ["settings.json", "client-settings.json", "keybindings.json"]) {
    const s = path.join(T3_USERDATA, cfg);
    if (fs.existsSync(s)) fs.copyFileSync(s, path.join(backupDir, cfg));
  }
  const dirs = fs
    .readdirSync(LOCAL_BACKUP_ROOT, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort()
    .reverse();
  for (const old of dirs.slice(maxBackups)) {
    fs.rmSync(path.join(LOCAL_BACKUP_ROOT, old), { recursive: true, force: true });
  }
  return backupDir;
}

function inspectLocalDb(dbPath) {
  if (!fs.existsSync(dbPath)) {
    return { exists: false, sizeMB: 0, projectCount: 0, threadCount: 0, maxMigrationId: null, projects: [] };
  }
  const stat = fs.statSync(dbPath);
  const res = {
    exists: true,
    sizeMB: Number((stat.size / 1048576).toFixed(2)),
    updatedLocal: formatLocalTime(getLatestDbWriteTime(path.dirname(dbPath))),
    projectCount: 0,
    threadCount: 0,
    maxMigrationId: null,
    projects: [],
  };
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const hasTable = (t) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t);
    if (hasTable("effect_sql_migrations")) {
      const r = db.prepare("SELECT MAX(migration_id) AS m FROM effect_sql_migrations").get();
      res.maxMigrationId = r && r.m != null ? Number(r.m) : null;
    }
    if (hasTable("projection_projects")) {
      const rows = db.prepare("SELECT project_id, title, workspace_root FROM projection_projects WHERE deleted_at IS NULL").all();
      res.projectCount = rows.length;
      res.projects = rows;
    }
    if (hasTable("orchestration_v2_projection_threads")) {
      const r = db.prepare("SELECT COUNT(*) AS c FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL").get();
      res.threadCount = r ? Number(r.c) : 0;
    }
  } catch {
  } finally {
    if (db) db.close();
  }
  return res;
}

function execCmdAsync(cmd, args, timeoutMs = 15000) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { windowsHide: true });
    let stdout = "";
    let stderr = "";
    let done = false;
    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        try { child.kill(); } catch {}
        resolve({ status: -1, stdout, stderr: stderr || "timeout" });
      }
    }, timeoutMs);
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("error", (err) => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        resolve({ status: -1, stdout, stderr: err.message });
      }
    });
    child.on("close", (code) => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        resolve({ status: code ?? 0, stdout, stderr });
      }
    });
  });
}

async function checkGitReposAsync(projects) {
  const out = [];
  for (const p of projects || []) {
    const root = p.workspace_root;
    if (!root || !fs.existsSync(path.join(root, ".git"))) continue;
    const [st, br, ah] = await Promise.all([
      execCmdAsync("git", ["-C", root, "status", "--porcelain"], 3000),
      execCmdAsync("git", ["-C", root, "rev-parse", "--abbrev-ref", "HEAD"], 3000),
      execCmdAsync("git", ["-C", root, "rev-list", "--count", "@{u}..HEAD"], 3000),
    ]);
    const dirty = st.status === 0 && st.stdout.trim() ? st.stdout.trim().split(/\r?\n/).length : 0;
    const branch = br.status === 0 ? br.stdout.trim() : "";
    const ahead = ah.status === 0 && /^\d+$/.test(ah.stdout.trim()) ? Number(ah.stdout.trim()) : 0;
    out.push({ title: p.title, path: root, branch, dirty, ahead });
  }
  return out;
}

function runMergeHelper(args) {
  const reportFile = path.join(os.tmpdir(), `t3-ui-rep-${crypto.randomBytes(4).toString("hex")}.json`);
  try {
    const env = { ...process.env };
    if (process.execPath.toLowerCase().includes("t3 code")) env.ELECTRON_RUN_AS_NODE = "1";
    const r = spawnSync(process.execPath, [MERGE_SCRIPT_PATH, ...args, reportFile], {
      encoding: "utf8",
      env,
      windowsHide: true,
    });
    if (r.status !== 0) throw new Error(`t3-merge-db failed (${r.status}): ${r.stderr || r.stdout}`);
    const data = JSON.parse(fs.readFileSync(reportFile, "utf8"));
    if (!data.ok) throw new Error(data.error || "t3-merge-db returned ok=false");
    return data;
  } finally {
    if (fs.existsSync(reportFile)) fs.rmSync(reportFile, { force: true });
  }
}

// ---------------------------------------------------------------------------
// SSE Broadcasting & Async rclone Runner
// ---------------------------------------------------------------------------

const sseClients = new Set();
let activeJob = null;
let shutdownTimer = null;
let startupGraceTimer = null;
let hasEverConnected = false;
let lastHeartbeatAt = Date.now();
let closedByBeacon = false;

function parseArgMs(prefix, fallback, minMs = 100) {
  const found = process.argv.find((a) => a.startsWith(prefix));
  if (!found) return fallback;
  const n = Number(found.slice(prefix.length));
  return Number.isFinite(n) && n >= minMs ? n : fallback;
}

const CLOSE_GRACE_MS = parseArgMs("--close-grace-ms=", 4500);
const HEARTBEAT_STALE_MS = parseArgMs("--heartbeat-stale-ms=", 30000);
const STARTUP_GRACE_MS = parseArgMs("--startup-grace-ms=", 60000);
const SSE_PING_MS = parseArgMs("--ping-ms=", 20000);
const SWARM_POLL_MS = parseArgMs("--swarm-poll-ms=", 1500, 200);
const SWARM_FILES = ["swarm.json", "members.json", "plan.json", "board.jsonl"];
let swarmWatchTimer = null;
let lastSwarmSignature = null;

function broadcast(payload) {
  const msg = `data: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try { res.write(msg); } catch {}
  }
}

function logInfo(text, level = "") { broadcast({ type: "log", text, level }); }
function setProgress(pct, step) { broadcast({ type: "progress", pct, step }); }

function runRcloneAsync(rcloneExe, args, { quiet = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(rcloneExe, args, { windowsHide: true });
    let stdout = "";
    let stderr = "";
    const emitLine = (chunk, isErr) => {
      for (const l of chunk.toString("utf8").split(/\r?\n/)) {
        const trimmed = l.trim();
        if (!trimmed) continue;
        if (!quiet) logInfo("  " + trimmed, isErr && /error|failed/i.test(trimmed) ? "warn" : "");
      }
    };
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); emitLine(d, false); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); emitLine(d, true); });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`rclone exited with code ${code}: ${stderr.trim() || stdout.trim()}`));
    });
  });
}

function scratchFilterSpec(cfg) {
  const rules = [
    "node_modules/**",
    ".git/**",
    "dist/**",
    "build/**",
    ".wrangler/**",
    ".gradle/**",
    ".next/**",
    ".venv/**",
    "__pycache__/**",
    "target/**",
    "release-builds/**",
    ".cache/**",
    ".idea/**",
    "t3-gdrive-sync/**",
    "t3-loom/**",
    "slprj/**",
    ".cxx/**",
    "*.apk",
    "*.aab",
    "*.dex",
  ].map((pattern) => ({ action: "exclude", pattern }));

  if (cfg.scratchExtraExcludes && cfg.scratchExtraExcludes.trim()) {
    for (const pattern of cfg.scratchExtraExcludes.split(/[,;\n]+/).map((s) => s.trim()).filter(Boolean)) {
      rules.push({ action: "exclude", pattern });
    }
  }
  return {
    rules,
    maxSizeSpec: cfg.scratchMaxFileSize || "25M",
  };
}

function brainFilterSpec(cfg) {
  return cfg.excludeBrainTemp
    ? {
        rules: [
          { action: "include", pattern: ".system_generated/swarm/**" },
          { action: "exclude", pattern: ".system_generated/**" },
          { action: "exclude", pattern: "scratch/**" },
          { action: "exclude", pattern: ".tempmediaStorage/**" },
          { action: "exclude", pattern: "temp/**" },
        ],
      }
    : { rules: [] };
}

function getMaxPackBytes(cfg) {
  return Math.max(5, Math.min(200, Number(cfg.maxPackSizeMB) || 30)) * 1024 * 1024;
}

function getEffectiveSinceMs(cfg, forceAll = false) {
  if (forceAll) return 0;
  const days = Number(cfg.syncTimeWindowDays) || 0;
  if (days <= 0) return 0;
  return Date.now() - days * 86400 * 1000;
}

async function uploadDatabaseSmart(sourceDbDir, backend, cfg, stage) {
  const dbStage = path.join(stage, `db-up-${crypto.randomBytes(3).toString("hex")}`);
  copySqliteTriplet(sourceDbDir, dbStage, "statev2.sqlite");
  const sqliteFile = path.join(dbStage, "statev2.sqlite");
  runMergeHelper(["checkpoint", sqliteFile]);

  if (cfg.fastBundleAll !== false) {
    const rawBuf = fs.readFileSync(sqliteFile);
    const gzBuf = zlib.gzipSync(rawBuf, { level: 3 });
    const maxPackBytes = getMaxPackBytes(cfg);
    const split = splitBufferIntoParts(gzBuf, "statev2.sqlite.gz", maxPackBytes);
    const gzDir = path.join(stage, `db-gz-${crypto.randomBytes(3).toString("hex")}`);
    fs.mkdirSync(gzDir, { recursive: true });

    let resumedParts = 0;
    let stagedParts = 0;
    for (const part of split.parts) {
      if (split.chunked) {
        try {
          if (await backend.pathExists(`db/${part.filename}`)) {
            resumedParts += 1;
            continue;
          }
        } catch {}
      }
      fs.writeFileSync(path.join(gzDir, part.filename), part.data);
      stagedParts += 1;
    }

    const chunkNote = split.chunked
      ? `，切分为 ${split.parts.length} 个 ≤${Math.round(maxPackBytes / 1048576)}MB 分块${resumedParts > 0 ? `（续传跳过 ${resumedParts} 块）` : ""}`
      : "";
    logInfo(
      `  🗜️ 数据库已压缩：${(rawBuf.length / 1048576).toFixed(2)} MB → ${(gzBuf.length / 1048576).toFixed(2)} MB（节省 ${Math.max(0, Math.round((1 - gzBuf.length / rawBuf.length) * 100))}%${chunkNote}），正在上传...`,
      "info"
    );

    if (stagedParts > 0) {
      await backend.copyDirToRemote(gzDir, "db", { verbose: true });
    }

    // Write db-manifest.json LAST so partial uploads never corrupt remote state
    const dbManifest = {
      version: 2,
      format: "gzip-parts",
      rawBytes: rawBuf.length,
      totalBytes: split.totalBytes,
      fullSha256: split.fullSha256,
      chunked: split.chunked,
      maxPackBytes,
      parts: split.parts.map((p) => ({ index: p.index, filename: p.filename, sizeBytes: p.sizeBytes, sha256: p.sha256 })),
      updatedAtUtc: new Date().toISOString(),
    };
    const manifestPath = path.join(stage, `db-manifest-${crypto.randomBytes(3).toString("hex")}.json`);
    writeJsonUtf8(manifestPath, dbManifest);
    await backend.uploadFile(manifestPath, "db/db-manifest.json", { quiet: true });
  } else {
    await backend.syncDirToRemote(dbStage, "db", { verbose: true });
  }
}

async function downloadDatabaseSmart(backend, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  const rawPath = path.join(dstDir, "statev2.sqlite");

  // 1. Check v1.4 chunked/verified db-manifest.json first
  const tmpManifest = path.join(dstDir, "db-manifest.json");
  const gotManifest = await backend.downloadFile("db/db-manifest.json", tmpManifest, { optional: true, quiet: true });
  if (gotManifest && fs.existsSync(tmpManifest)) {
    const manifest = readJsonIfExists(tmpManifest);
    if (manifest && Array.isArray(manifest.parts) && manifest.parts.length > 0) {
      const partFiles = manifest.parts.map((p) => p.filename);
      const partsDir = path.join(dstDir, "parts");
      fs.mkdirSync(partsDir, { recursive: true });
      if (partFiles.length === 1) {
        await backend.downloadFile(`db/${partFiles[0]}`, path.join(partsDir, partFiles[0]));
      } else {
        logInfo(`  📦 正在并发拉取数据库 ${partFiles.length} 个分块并校验 SHA-256...`, "info");
        await backend.copyDirFromRemote("db", partsDir, { filter: { includeFiles: partFiles }, verbose: true });
      }
      const gzBuf = reassembleVerifiedParts(partsDir, manifest.parts, manifest.fullSha256 || "");
      const rawBuf = zlib.gunzipSync(gzBuf);
      fs.writeFileSync(rawPath, rawBuf);
      fs.rmSync(partsDir, { recursive: true, force: true });
      fs.rmSync(tmpManifest, { force: true });
      logInfo(
        `  🗜️ 数据库分块 SHA-256 校验通过并解压：${(gzBuf.length / 1048576).toFixed(2)} MB → ${(rawBuf.length / 1048576).toFixed(2)} MB`,
        "ok"
      );
      return rawPath;
    }
  }

  // 2. Fallback to v1.3 single statev2.sqlite.gz
  const gzPath = path.join(dstDir, "statev2.sqlite.gz");
  const gotGz = await backend.downloadFile("db/statev2.sqlite.gz", gzPath, { optional: true, quiet: true });
  if (gotGz && fs.existsSync(gzPath) && fs.statSync(gzPath).size > 0) {
    const gzBuf = fs.readFileSync(gzPath);
    const rawBuf = zlib.gunzipSync(gzBuf);
    fs.writeFileSync(rawPath, rawBuf);
    fs.rmSync(gzPath, { force: true });
    logInfo(
      `  🗜️ 已拉取压缩数据库并解压：${(gzBuf.length / 1048576).toFixed(2)} MB → ${(rawBuf.length / 1048576).toFixed(2)} MB`,
      "ok"
    );
    return rawPath;
  }

  // 3. Fallback to legacy uncompressed db/statev2.sqlite
  await backend.copyDirFromRemote("db", dstDir, { verbose: true });
  return rawPath;
}

async function syncDirSmart({
  mode,
  localDir,
  legacyRemotePath,
  bundleRemotePath,
  backend,
  cfg,
  filter = undefined,
  strategy = "sharded",
  sinceMs = 0,
  label = "",
  stage,
}) {
  const useBundle = cfg.fastBundleAll !== false;
  const maxPackBytes = getMaxPackBytes(cfg);
  if (useBundle) {
    if (mode === "push") {
      if (!fs.existsSync(localDir)) return;
      await syncBundledDir({
        mode: "push",
        localDir,
        remoteBundleSubpath: bundleRemotePath,
        backend,
        filter,
        strategy,
        maxPackBytes,
        sinceMs,
        stageDir: stage,
        label,
        log: logInfo,
      });
      return;
    }
    if (mode === "pull") {
      const bRes = await syncBundledDir({
        mode: "pull",
        localDir,
        remoteBundleSubpath: bundleRemotePath,
        backend,
        filter,
        strategy,
        maxPackBytes,
        sinceMs,
        stageDir: stage,
        label,
        log: logInfo,
      });
      if (bRes.fallbackLegacy && (await backend.pathExists(legacyRemotePath))) {
        logInfo(`  ℹ️ [${label || legacyRemotePath}] 远端尚未生成压缩包，自动兼容拉取旧版目录...`, "info");
        fs.mkdirSync(localDir, { recursive: true });
        await backend.copyDirFromRemote(legacyRemotePath, localDir, { updateOnly: true, filter, verbose: true });
      }
      return;
    }
    if (mode === "merge") {
      fs.mkdirSync(localDir, { recursive: true });
      const mRes = await syncBundledDir({
        mode: "merge",
        localDir,
        remoteBundleSubpath: bundleRemotePath,
        backend,
        filter,
        strategy,
        maxPackBytes,
        sinceMs,
        stageDir: stage,
        label,
        log: logInfo,
      });
      if (mRes.fallbackLegacy) {
        if (await backend.pathExists(legacyRemotePath)) {
          logInfo(`  ℹ️ [${label || legacyRemotePath}] 首次升级压缩归档：先合并旧版远端文件，再生成归档快照...`, "info");
          await backend.copyDirFromRemote(legacyRemotePath, localDir, { updateOnly: true, filter, verbose: true });
        }
        await syncBundledDir({
          mode: "push",
          localDir,
          remoteBundleSubpath: bundleRemotePath,
          backend,
          filter,
          strategy,
          maxPackBytes,
          sinceMs,
          stageDir: stage,
          label,
          log: logInfo,
        });
      }
      return;
    }
  }

  // Legacy per-file mode (when fastBundleAll === false)
  if (mode === "push") {
    if (fs.existsSync(localDir)) {
      await backend.syncDirToRemote(localDir, legacyRemotePath, { filter, verbose: true });
    }
  } else if (mode === "pull") {
    if (await backend.pathExists(legacyRemotePath)) {
      fs.mkdirSync(localDir, { recursive: true });
      await backend.syncDirFromRemote(legacyRemotePath, localDir, { filter, verbose: true });
    }
  } else if (mode === "merge") {
    fs.mkdirSync(localDir, { recursive: true });
    if (await backend.pathExists(legacyRemotePath)) {
      await backend.copyDirFromRemote(legacyRemotePath, localDir, { updateOnly: true, filter, verbose: true });
    }
    await backend.copyDirToRemote(localDir, legacyRemotePath, { updateOnly: true, filter, verbose: true });
  }
}

function agentExcludeFilterSpec(spec) {
  return {
    rules: (spec.excludes || []).map((pattern) => ({ action: "exclude", pattern })),
  };
}

function settingsFilesList(cfg) {
  const list = ["settings.json", "keybindings.json"];
  if (cfg.syncClientUiSettings) list.push("client-settings.json");
  return list;
}

function buildBackend(cfg, rcloneExe = findRcloneExe()) {
  return createStorageBackend(cfg, { rcloneExe, runRcloneAsync, log: logInfo });
}

// ---------------------------------------------------------------------------
// Generic Multi-Agent Sync Helpers (Push / Pull / Merge across All Backends)
// ---------------------------------------------------------------------------

async function syncAllAgents(mode, backend, cfg, stage, { sinceMs = 0 } = {}) {
  // 1. Antigravity (special handling for brain exclusions + conversation_summaries.db)
  if (cfg.agents && cfg.agents.antigravity) {
    logInfo("  ✨ 同步 Antigravity 会话数据...", "info");
    const agSubs = [
      { sub: "conversations", strategy: "sharded" },
      { sub: "brain", strategy: "per-folder" },
      { sub: "annotations", strategy: "sharded" },
    ];
    if (mode === "push") {
      const agRoot = path.join(T3_USERDATA, "providers", "antigravity");
      if (fs.existsSync(agRoot)) {
        for (const hd of fs.readdirSync(agRoot, { withFileTypes: true }).filter((e) => e.isDirectory())) {
          const acp = path.join(agRoot, hd.name, "antigravity-acp");
          if (!fs.existsSync(acp)) continue;
          const rAcp = `providers/antigravity/${hd.name}/antigravity-acp`;
          for (const { sub, strategy } of agSubs) {
            const sDir = path.join(acp, sub);
            if (fs.existsSync(sDir)) {
              const filter = sub === "brain" ? brainFilterSpec(cfg) : undefined;
              await syncDirSmart({
                mode: "push",
                localDir: sDir,
                legacyRemotePath: `${rAcp}/${sub}`,
                bundleRemotePath: `${rAcp}/${sub}-bundles`,
                backend,
                cfg,
                filter,
                strategy,
                sinceMs,
                label: `Antigravity/${sub}`,
                stage,
              });
            }
          }
          const sumDb = path.join(acp, "conversation_summaries.db");
          if (fs.existsSync(sumDb)) {
            const sumStage = path.join(stage, `sum-${hd.name}`);
            copySqliteTriplet(acp, sumStage, "conversation_summaries.db");
            runMergeHelper(["checkpoint", path.join(sumStage, "conversation_summaries.db")]);
            await backend.syncDirToRemote(sumStage, `${rAcp}/summaries-db`);
          }
        }
      }
    } else if (mode === "pull") {
      if (await backend.pathExists("providers/antigravity")) {
        for (const h of await backend.listDirs("providers/antigravity")) {
          const rAcp = `providers/antigravity/${h}/antigravity-acp`;
          const lAcp = path.join(T3_USERDATA, "providers", "antigravity", h, "antigravity-acp");
          fs.mkdirSync(lAcp, { recursive: true });
          for (const { sub, strategy } of agSubs) {
            const lSub = path.join(lAcp, sub);
            const filter = sub === "brain" ? brainFilterSpec(cfg) : undefined;
            await syncDirSmart({
              mode: "pull",
              localDir: lSub,
              legacyRemotePath: `${rAcp}/${sub}`,
              bundleRemotePath: `${rAcp}/${sub}-bundles`,
              backend,
              cfg,
              filter,
              strategy,
              sinceMs,
              label: `Antigravity/${sub}`,
              stage,
            });
          }
          if (await backend.pathExists(`${rAcp}/summaries-db`)) {
            const sumStage = path.join(stage, `sum-${h}`);
            fs.mkdirSync(sumStage, { recursive: true });
            await backend.copyDirFromRemote(`${rAcp}/summaries-db`, sumStage);
            if (fs.existsSync(path.join(sumStage, "conversation_summaries.db"))) {
              copySqliteTriplet(sumStage, lAcp, "conversation_summaries.db");
            }
          }
        }
      }
    } else if (mode === "merge") {
      const hashes = new Set();
      const localAg = path.join(T3_USERDATA, "providers", "antigravity");
      if (fs.existsSync(localAg)) {
        for (const e of fs.readdirSync(localAg, { withFileTypes: true })) if (e.isDirectory()) hashes.add(e.name);
      }
      if (await backend.pathExists("providers/antigravity")) {
        for (const h of await backend.listDirs("providers/antigravity")) hashes.add(h);
      }
      for (const h of hashes) {
        const lAcp = path.join(T3_USERDATA, "providers", "antigravity", h, "antigravity-acp");
        const rAcp = `providers/antigravity/${h}/antigravity-acp`;
        fs.mkdirSync(lAcp, { recursive: true });
        for (const { sub, strategy } of agSubs) {
          const lSub = path.join(lAcp, sub);
          const filter = sub === "brain" ? brainFilterSpec(cfg) : undefined;
          await syncDirSmart({
            mode: "merge",
            localDir: lSub,
            legacyRemotePath: `${rAcp}/${sub}`,
            bundleRemotePath: `${rAcp}/${sub}-bundles`,
            backend,
            cfg,
            filter,
            strategy,
            sinceMs,
            label: `Antigravity/${sub}`,
            stage,
          });
        }
        const lSum = path.join(lAcp, "conversation_summaries.db");
        const sumCloud = path.join(stage, `sum-cloud-${h}`);
        const sumOut = path.join(stage, `sum-out-${h}`);
        fs.mkdirSync(sumCloud, { recursive: true });
        fs.mkdirSync(sumOut, { recursive: true });
        if (await backend.pathExists(`${rAcp}/summaries-db`)) {
          await backend.copyDirFromRemote(`${rAcp}/summaries-db`, sumCloud);
        }
        const rSum = path.join(sumCloud, "conversation_summaries.db");
        if (fs.existsSync(lSum) && fs.existsSync(rSum)) {
          runMergeHelper(["merge-summaries", lSum, rSum, path.join(sumOut, "conversation_summaries.db")]);
          copySqliteTriplet(sumOut, lAcp, "conversation_summaries.db");
          await backend.syncDirToRemote(sumOut, `${rAcp}/summaries-db`);
        } else if (fs.existsSync(rSum)) {
          copySqliteTriplet(sumCloud, lAcp, "conversation_summaries.db");
        } else if (fs.existsSync(lSum)) {
          copySqliteTriplet(lAcp, sumOut, "conversation_summaries.db");
          runMergeHelper(["checkpoint", path.join(sumOut, "conversation_summaries.db")]);
          await backend.syncDirToRemote(sumOut, `${rAcp}/summaries-db`);
        }
      }
    }
  }

  // 2. Other Coding Agents (Claude Code, Codex, Cursor, OpenCode, Kiro)
  for (const spec of AGENT_SPECS) {
    if (spec.id === "antigravity") continue;
    if (!cfg.agents || !cfg.agents[spec.id]) continue;

    const filter = agentExcludeFilterSpec(spec);

    let anyFound = false;
    for (const d of spec.dirs || []) {
      const rPath = d.remoteSub;
      const bPath = `${d.remoteSub}-bundles`;
      const hasLocal = fs.existsSync(d.local);
      if (mode === "push") {
        if (hasLocal) {
          if (!anyFound) { logInfo(`  ${spec.icon} 同步 ${spec.name} 会话...`, "info"); anyFound = true; }
          await syncDirSmart({ mode: "push", localDir: d.local, legacyRemotePath: rPath, bundleRemotePath: bPath, backend, cfg, filter, strategy: "per-folder", sinceMs, label: spec.name, stage });
        }
      } else if (mode === "pull") {
        const hasRemote = (await backend.pathExists(bPath)) || (await backend.pathExists(rPath));
        if (hasRemote) {
          if (!anyFound) { logInfo(`  ${spec.icon} 拉取 ${spec.name} 会话...`, "info"); anyFound = true; }
          await syncDirSmart({ mode: "pull", localDir: d.local, legacyRemotePath: rPath, bundleRemotePath: bPath, backend, cfg, filter, strategy: "per-folder", sinceMs, label: spec.name, stage });
        }
      } else if (mode === "merge") {
        const hasRemote = (await backend.pathExists(bPath)) || (await backend.pathExists(rPath));
        if (hasRemote || hasLocal) {
          if (!anyFound) { logInfo(`  ${spec.icon} 双向合并 ${spec.name} 会话...`, "info"); anyFound = true; }
          await syncDirSmart({ mode: "merge", localDir: d.local, legacyRemotePath: rPath, bundleRemotePath: bPath, backend, cfg, filter, strategy: "per-folder", sinceMs, label: spec.name, stage });
        }
      }
    }

    for (const f of spec.files || []) {
      const rFile = f.remoteSub;
      if (mode === "push") {
        if (fs.existsSync(f.local)) {
          if (!anyFound) { logInfo(`  ${spec.icon} 同步 ${spec.name} 历史...`, "info"); anyFound = true; }
          await backend.uploadFile(f.local, rFile);
        }
      } else if (mode === "pull") {
        if (await backend.pathExists(rFile)) {
          if (!anyFound) { logInfo(`  ${spec.icon} 拉取 ${spec.name} 历史...`, "info"); anyFound = true; }
          fs.mkdirSync(path.dirname(f.local), { recursive: true });
          await backend.downloadFile(rFile, f.local);
        }
      } else if (mode === "merge") {
        const hasRemote = await backend.pathExists(rFile);
        const hasLocal = fs.existsSync(f.local);
        if (hasRemote || hasLocal) {
          if (!anyFound) { logInfo(`  ${spec.icon} 合并 ${spec.name} 历史...`, "info"); anyFound = true; }
          const tmpFile = path.join(stage, `${spec.id}-${path.basename(f.local)}`);
          if (hasRemote) await backend.downloadFile(rFile, tmpFile, { optional: true });
          // Merge JSONL lines uniquely if both exist
          if (hasLocal && fs.existsSync(tmpFile)) {
            const seen = new Set();
            const mergedLines = [];
            for (const srcPath of [f.local, tmpFile]) {
              for (const line of fs.readFileSync(srcPath, "utf8").split(/\r?\n/)) {
                if (!line.trim() || seen.has(line)) continue;
                seen.add(line);
                mergedLines.push(line);
              }
            }
            fs.writeFileSync(f.local, mergedLines.join("\n") + "\n", "utf8");
            await backend.uploadFile(f.local, rFile);
          } else if (fs.existsSync(tmpFile)) {
            fs.mkdirSync(path.dirname(f.local), { recursive: true });
            fs.copyFileSync(tmpFile, f.local);
          } else if (hasLocal) {
            await backend.uploadFile(f.local, rFile);
          }
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Core Status & Sync Jobs
// ---------------------------------------------------------------------------

async function buildStatusAsync() {
  const cfg = loadConfig();
  const vInfo = readVersionInfo();
  const rcloneExe = findRcloneExe();
  const backend = buildBackend(cfg, rcloneExe);
  const localDbPath = path.join(T3_USERDATA, "statev2.sqlite");
  const local = inspectLocalDb(localDbPath);
  const localState = readJsonIfExists(LOCAL_STATE_FILE);

  const t3Promise = getRunningT3ProcessesAsync();
  const gitPromise = checkGitReposAsync(local.projects);

  let backendOk = false;
  let backendError = "";
  let remote = null;

  const remotePromise = (async () => {
    const conn = await backend.testConnection();
    backendOk = !!conn.ok;
    backendError = conn.error || "";

    if (backendOk) {
      const tmpMeta = path.join(os.tmpdir(), `t3-ui-meta-${crypto.randomBytes(4).toString("hex")}.json`);
      try {
        const ok = await backend.downloadFile("sync-meta.json", tmpMeta, { optional: true, quiet: true });
        if (ok && fs.existsSync(tmpMeta)) remote = readJsonIfExists(tmpMeta);
      } catch {
      } finally {
        if (fs.existsSync(tmpMeta)) fs.rmSync(tmpMeta, { force: true });
      }
    }
  })();

  const [t3Processes, gitRepos] = await Promise.all([t3Promise, gitPromise, remotePromise]);

  let localChanged = false;
  if (local.exists) {
    if (t3Processes.length === 0) {
      const fp = getDbFingerprint(T3_USERDATA);
      localChanged = !localState || !localState.LastDbFingerprint || fp !== localState.LastDbFingerprint;
    } else {
      localChanged = true;
    }
  }

  let remoteChanged = false;
  if (remote) {
    remoteChanged = !localState || !localState.LastSyncId || remote.SyncId !== localState.LastSyncId;
  }

  let scenario = "BOTH_EMPTY";
  if (!remote && local.exists) scenario = "FIRST_PUSH";
  else if (!local.exists && remote) scenario = "FIRST_PULL";
  else if (local.exists && remote) {
    if (!remoteChanged && !localChanged) scenario = "UP_TO_DATE";
    else if (!remoteChanged && localChanged) scenario = "PUSH";
    else if (remoteChanged && !localChanged) scenario = "PULL";
    else scenario = "CONFLICT";
  }

  return {
    appName: vInfo.name,
    appVersion: vInfo.version,
    websiteUrl: vInfo.websiteUrl,
    repoUrl: vInfo.repoUrl,
    machineName: os.hostname(),
    userName: os.userInfo().username,
    userProfile: USER_PROFILE,
    backendType: backend.type,
    backendLabel: backend.label,
    backendTarget: backend.displayTarget,
    backendOk,
    backendError,
    requiresRclone: !!backend.requiresRclone,
    remoteRoot: backend.displayTarget,
    nodeVersion: process.version,
    rcloneOk: !!rcloneExe,
    gdriveOk: backendOk,
    s3Secrets: getMaskedS3Secrets(),
    suggestedLocalSyncDir: suggestDefaultLocalSyncDir(),
    t3Processes,
    local: {
      exists: local.exists,
      sizeMB: local.sizeMB,
      updatedLocal: local.updatedLocal || "N/A",
      projectCount: local.projectCount,
      threadCount: local.threadCount,
      maxMigrationId: local.maxMigrationId,
    },
    remote,
    localChanged,
    remoteChanged,
    scenario,
    gitRepos,
    agentsInfo: detectAgentsInfo(cfg),
    prefs: cfg,
  };
}

function runAutoPathRemap(cfg, remoteMeta) {
  const localDb = path.join(T3_USERDATA, "statev2.sqlite");
  if (!fs.existsSync(localDb)) return;
  const rulesFile = path.join(os.tmpdir(), `t3-ui-rules-${crypto.randomBytes(4).toString("hex")}.json`);
  try {
    writeJsonUtf8(rulesFile, {
      sourceUserProfile: remoteMeta && remoteMeta.UserProfile ? String(remoteMeta.UserProfile) : "",
      targetUserProfile: USER_PROFILE,
      equivalentRoots: cfg.equivalentPathRoots || [],
    });
    const res = runMergeHelper(["remap-paths", localDb, rulesFile]);
    if (res.remappedProjects && res.remappedProjects.length > 0) {
      logInfo(`[路径适配] 已自动调整 ${res.remappedProjects.length} 个项目路径:`, "info");
      for (const p of res.remappedProjects) logInfo(`  * ${p.title}: ${p.from} -> ${p.to}`, "info");
    }
    if (res.missingProjects && res.missingProjects.length > 0) {
      logInfo(`[提示] 以下项目文件夹在本机尚未创建（聊天记录正常可读）:`, "warn");
      for (const m of res.missingProjects) logInfo(`  - ${m.title}: ${m.workspaceRoot}`, "warn");
    }
  } finally {
    if (fs.existsSync(rulesFile)) fs.rmSync(rulesFile, { force: true });
  }
}

function buildPartitionsInfo(cfg = loadConfig(), remoteMeta = null) {
  const sinceMs = getEffectiveSinceMs(cfg, false);
  const sinceSec = sinceMs > 0 ? Math.floor(sinceMs / 1000) : 0;
  const maxPackBytes = getMaxPackBytes(cfg);
  const remoteParts = (remoteMeta && remoteMeta.Partitions && typeof remoteMeta.Partitions === "object")
    ? remoteMeta.Partitions
    : {};

  const sumEntries = (entriesMap) => {
    let files = 0;
    let bytes = 0;
    let maxM = 0;
    for (const e of entriesMap.values()) {
      files += e.fileCount || 0;
      bytes += e.rawBytes || 0;
      const m = e.latestMtimeSec || 0;
      if (m > maxM) maxM = m;
    }
    return { files, mb: Number((bytes / 1048576).toFixed(2)), latestMtimeSec: maxM };
  };

  // 1. DB
  const dbPath = path.join(T3_USERDATA, "statev2.sqlite");
  const dbExists = fs.existsSync(dbPath);
  const dbBytes = dbExists ? fs.statSync(dbPath).size : 0;
  const dbMtime = dbExists ? getLatestDbWriteTime(T3_USERDATA) : null;

  // 2. Attachments + browser-artifacts
  let attTotalF = 0, attTotalB = 0, attScopedF = 0, attScopedB = 0;
  for (const f of ["attachments", "browser-artifacts"]) {
    const dir = path.join(T3_USERDATA, f);
    if (!fs.existsSync(dir)) continue;
    const allM = scanUniversalBundleEntries(dir, { strategy: "sharded", maxPackBytes, sinceMs: 0 });
    const scM = sinceMs > 0 ? scanUniversalBundleEntries(dir, { strategy: "sharded", maxPackBytes, sinceMs }) : allM;
    for (const e of allM.values()) { attTotalF += e.fileCount; attTotalB += e.rawBytes; }
    for (const e of scM.values()) { attScopedF += e.fileCount; attScopedB += e.rawBytes; }
  }

  // 3. Settings
  const setFiles = settingsFilesList(cfg).filter((f) => fs.existsSync(path.join(T3_USERDATA, f)));
  let setBytes = 0;
  for (const f of setFiles) setBytes += fs.statSync(path.join(T3_USERDATA, f)).size;

  // 4. Agents
  let agTotalF = 0, agTotalB = 0, agScopedF = 0, agScopedB = 0;
  if (cfg.agents && cfg.agents.antigravity) {
    const agRoot = path.join(T3_USERDATA, "providers", "antigravity");
    if (fs.existsSync(agRoot)) {
      for (const hd of fs.readdirSync(agRoot, { withFileTypes: true }).filter((e) => e.isDirectory())) {
        const acp = path.join(agRoot, hd.name, "antigravity-acp");
        if (!fs.existsSync(acp)) continue;
        for (const [sub, strategy] of [["conversations", "sharded"], ["brain", "per-folder"], ["annotations", "sharded"]]) {
          const d = path.join(acp, sub);
          if (!fs.existsSync(d)) continue;
          const filter = sub === "brain" ? brainFilterSpec(cfg) : undefined;
          const allM = scanUniversalBundleEntries(d, { filter, strategy, maxPackBytes, sinceMs: 0 });
          const scM = sinceMs > 0 ? scanUniversalBundleEntries(d, { filter, strategy, maxPackBytes, sinceMs }) : allM;
          for (const e of allM.values()) { agTotalF += e.fileCount; agTotalB += e.rawBytes; }
          for (const e of scM.values()) { agScopedF += e.fileCount; agScopedB += e.rawBytes; }
        }
      }
    }
  }
  for (const spec of AGENT_SPECS) {
    if (spec.id === "antigravity" || !cfg.agents || !cfg.agents[spec.id]) continue;
    const filter = agentExcludeFilterSpec(spec);
    for (const d of spec.dirs || []) {
      if (!fs.existsSync(d.local)) continue;
      const allM = scanUniversalBundleEntries(d.local, { filter, strategy: "per-folder", maxPackBytes, sinceMs: 0 });
      const scM = sinceMs > 0 ? scanUniversalBundleEntries(d.local, { filter, strategy: "per-folder", maxPackBytes, sinceMs }) : allM;
      for (const e of allM.values()) { agTotalF += e.fileCount; agTotalB += e.rawBytes; }
      for (const e of scM.values()) { agScopedF += e.fileCount; agScopedB += e.rawBytes; }
    }
  }

  // 5. Scratch folders (individual folder list for selective checklist)
  const scratchMap = scanScratchEntries(T3_SCRATCH, {
    scratchMaxFileSize: cfg.scratchMaxFileSize,
    scratchExtraExcludes: cfg.scratchExtraExcludes,
  });
  const selSet = Array.isArray(cfg.scratchSelectedFolders) ? new Set(cfg.scratchSelectedFolders) : null;
  const scratchFolders = [];
  let scrTotalF = 0, scrTotalB = 0, scrScopedF = 0, scrScopedB = 0;

  for (const [key, entry] of scratchMap.entries()) {
    let maxM = 0;
    for (const f of entry.files) if (f.mtimeSec > maxM) maxM = f.mtimeSec;
    const inWindow = sinceSec <= 0 || maxM >= sinceSec;
    const selected = selSet === null ? true : selSet.has(key);
    scrTotalF += entry.fileCount;
    scrTotalB += entry.rawBytes;
    if (inWindow && selected) {
      scrScopedF += entry.fileCount;
      scrScopedB += entry.rawBytes;
    }
    scratchFolders.push({
      key,
      name: key === "__root_files__" ? "(Scratch Root Files)" : entry.name,
      fileCount: entry.fileCount,
      sizeMB: Number((entry.rawBytes / 1048576).toFixed(2)),
      updatedMs: maxM * 1000,
      updatedLocal: maxM > 0 ? formatLocalTime(new Date(maxM * 1000)) : "-",
      inWindow,
      selected,
    });
  }
  scratchFolders.sort((a, b) => b.updatedMs - a.updatedMs);

  const partitions = [
    {
      id: "db",
      enabled: true,
      alwaysFull: true,
      totalFiles: dbExists ? 1 : 0,
      totalMB: Number((dbBytes / 1048576).toFixed(2)),
      scopedFiles: dbExists ? 1 : 0,
      scopedMB: Number((dbBytes / 1048576).toFixed(2)),
      updatedLocal: dbMtime ? formatLocalTime(dbMtime) : "-",
      remoteSyncedAt: (remoteParts.db && remoteParts.db.syncedAtLocal) || (remoteMeta && remoteMeta.PushedAtLocal) || "",
    },
    {
      id: "attachments",
      enabled: !!cfg.syncAttachments,
      totalFiles: attTotalF,
      totalMB: Number((attTotalB / 1048576).toFixed(2)),
      scopedFiles: attScopedF,
      scopedMB: Number((attScopedB / 1048576).toFixed(2)),
      remoteSyncedAt: (remoteParts.attachments && remoteParts.attachments.syncedAtLocal) || "",
    },
    {
      id: "settings",
      enabled: !!cfg.syncSettings,
      totalFiles: setFiles.length,
      totalMB: Number((setBytes / 1048576).toFixed(3)),
      scopedFiles: setFiles.length,
      scopedMB: Number((setBytes / 1048576).toFixed(3)),
      remoteSyncedAt: (remoteParts.settings && remoteParts.settings.syncedAtLocal) || "",
    },
    {
      id: "agents",
      enabled: Object.values(cfg.agents || {}).some(Boolean),
      totalFiles: agTotalF,
      totalMB: Number((agTotalB / 1048576).toFixed(2)),
      scopedFiles: agScopedF,
      scopedMB: Number((agScopedB / 1048576).toFixed(2)),
      remoteSyncedAt: (remoteParts.agents && remoteParts.agents.syncedAtLocal) || "",
    },
    {
      id: "scratch",
      enabled: !!cfg.syncScratch,
      totalFiles: scrTotalF,
      totalMB: Number((scrTotalB / 1048576).toFixed(2)),
      scopedFiles: scrScopedF,
      scopedMB: Number((scrScopedB / 1048576).toFixed(2)),
      remoteSyncedAt: (remoteParts.scratch && remoteParts.scratch.syncedAtLocal) || "",
    },
  ];

  return {
    syncTimeWindowDays: cfg.syncTimeWindowDays || 0,
    maxPackSizeMB: cfg.maxPackSizeMB || 30,
    partitions,
    scratchFolders,
  };
}

async function publishSyncMeta(backend, stageDir, actionLabel, { remoteMeta = null, syncedPartitions = ["db"], dbUpdated = true } = {}) {
  const now = new Date();
  const nowLocal = formatLocalTime(now);
  const nowIso = now.toISOString();
  const prevParts = (remoteMeta && remoteMeta.Partitions && typeof remoteMeta.Partitions === "object")
    ? { ...remoteMeta.Partitions }
    : {};
  for (const pId of syncedPartitions) {
    prevParts[pId] = {
      syncedAtUtc: nowIso,
      syncedAtLocal: nowLocal,
      machineName: os.hostname(),
      action: actionLabel,
    };
  }

  let meta;
  let syncId;
  if (dbUpdated) {
    const fp = getDbFingerprint(T3_USERDATA);
    const localInfo = inspectLocalDb(path.join(T3_USERDATA, "statev2.sqlite"));
    syncId = `${nowIso.replace(/[-:]/g, "").slice(0, 15)}Z_${os.hostname()}_${crypto.randomBytes(4).toString("hex")}`;
    meta = {
      ...(remoteMeta && typeof remoteMeta === "object" ? remoteMeta : {}),
      SyncId: syncId,
      MachineName: os.hostname(),
      UserName: os.userInfo().username,
      UserProfile: USER_PROFILE,
      BackendType: backend.type,
      LastAction: actionLabel,
      PushedAtUtc: nowIso,
      PushedAtLocal: nowLocal,
      DbLastWriteUtc: (getLatestDbWriteTime(T3_USERDATA) || now).toISOString(),
      DbFingerprint: fp,
      DbSizeBytes: fs.statSync(path.join(T3_USERDATA, "statev2.sqlite")).size,
      DbMaxMigrationId: localInfo.maxMigrationId,
      Partitions: prevParts,
    };
    writeJsonUtf8(LOCAL_STATE_FILE, {
      LastSyncId: syncId,
      LastDbFingerprint: fp,
      LastAction: actionLabel,
      LastActionAt: nowLocal,
      RemoteRoot: backend.displayTarget,
      BackendType: backend.type,
    });
  } else {
    // Non-DB single-partition sync: preserve existing DB SyncId & DbFingerprint untouched!
    syncId = (remoteMeta && remoteMeta.SyncId) || "";
    meta = {
      ...(remoteMeta && typeof remoteMeta === "object" ? remoteMeta : {}),
      BackendType: backend.type,
      Partitions: prevParts,
    };
  }

  const metaStage = path.join(stageDir, `sync-meta-${crypto.randomBytes(3).toString("hex")}.json`);
  writeJsonUtf8(metaStage, meta);
  await backend.uploadFile(metaStage, "sync-meta.json", { quiet: true });
  return syncId || nowLocal;
}

async function executeJob(action, { partition = "all", forceAll = false } = {}) {
  const cfg = loadConfig();
  const rcloneExe = findRcloneExe();
  const backend = buildBackend(cfg, rcloneExe);
  const targetPartition = ["all", "db", "attachments", "settings", "agents", "scratch"].includes(partition) ? partition : "all";
  const want = (p) => targetPartition === "all" || targetPartition === p;
  const maxPackBytes = getMaxPackBytes(cfg);
  const sinceMs = getEffectiveSinceMs(cfg, forceAll);
  const selectedScratch = forceAll ? null : cfg.scratchSelectedFolders;
  const scopeLabel = forceAll
    ? "全量模式（忽略时间/目录筛选）"
    : (sinceMs > 0 ? `最近 ${cfg.syncTimeWindowDays} 天` : "全部时间");

  if (action === "reconnect") {
    if (backend.type !== "gdrive") {
      setProgress(100, "无需 Google Drive 授权");
      return `当前后端为「${backend.label}」，不需要刷新 Google Drive 授权。`;
    }
    if (!rcloneExe) throw new Error("未找到 rclone.exe");
    setProgress(25, "正在打开浏览器刷新 Google Drive 授权...");
    logInfo("正在调用 rclone config reconnect，请在弹出的浏览器中完成登录授权...", "info");
    await backend.reconnect();
    setProgress(100, "授权已刷新");
    return "Google Drive 授权已成功刷新！";
  }

  if (backend.requiresRclone && !rcloneExe) {
    throw new Error("未找到 rclone.exe（Google Drive 模式需要 rclone，或可在设定页切换为「本地同步文件夹」/「Cloudflare R2」免装 rclone 使用）。");
  }

  const running = getRunningT3Processes();
  if (running.length > 0 && (want("db") || want("agents"))) {
    throw new Error(`T3 Code 正在运行（${running.map((p) => p.name).join(", ")}），请先彻底关闭后再同步数据库或 Agent。`);
  }

  const stage = path.join(os.tmpdir(), `t3-ui-${action}-${crypto.randomBytes(4).toString("hex")}`);
  fs.mkdirSync(stage, { recursive: true });

  let remoteMeta = null;
  const tmpMeta = path.join(stage, "remote-meta.json");
  try {
    const ok = await backend.downloadFile("sync-meta.json", tmpMeta, { optional: true, quiet: true });
    if (ok && fs.existsSync(tmpMeta)) remoteMeta = readJsonIfExists(tmpMeta);
  } catch {}

  const syncedPartitions = [];
  logInfo(`🧭 同步范围：分区=${targetPartition.toUpperCase()} · ${scopeLabel} · 单包上限=${cfg.maxPackSizeMB || 30} MB`, "info");

  try {
    if (action === "push") {
      if (want("db")) {
        setProgress(10, `[1/6] 压缩 WAL 并分块上传 statev2.sqlite（${backend.label}）...`);
        logInfo(`[1/6] 正在合并 WAL 并上传 statev2.sqlite 到 ${backend.label} (${backend.displayTarget})...`, "info");
        await uploadDatabaseSmart(T3_USERDATA, backend, cfg, stage);
        syncedPartitions.push("db");
      }

      if (want("attachments")) {
        setProgress(28, "[2/6] 同步附件与截图...");
        if (cfg.syncAttachments || targetPartition === "attachments") {
          logInfo("[2/6] 同步 attachments & browser-artifacts...", "info");
          for (const f of ["attachments", "browser-artifacts"]) {
            const d = path.join(T3_USERDATA, f);
            if (fs.existsSync(d)) {
              await syncDirSmart({
                mode: "push",
                localDir: d,
                legacyRemotePath: f,
                bundleRemotePath: `${f}-bundles`,
                backend,
                cfg,
                strategy: "sharded",
                sinceMs,
                label: f,
                stage,
              });
            }
          }
          syncedPartitions.push("attachments");
        } else {
          logInfo("[2/6] 已跳过附件同步。");
        }
      }

      if (want("settings")) {
        setProgress(42, "[3/6] 同步设置文件...");
        if (cfg.syncSettings || targetPartition === "settings") {
          const files = settingsFilesList(cfg);
          logInfo(`[3/6] 上传设置 (${files.join(", ")})...`, "info");
          const cfgStage = path.join(stage, "settings");
          fs.mkdirSync(cfgStage, { recursive: true });
          for (const f of files) {
            const s = path.join(T3_USERDATA, f);
            if (fs.existsSync(s)) fs.copyFileSync(s, path.join(cfgStage, f));
          }
          await backend.syncDirToRemote(cfgStage, "settings");
          syncedPartitions.push("settings");
        } else {
          logInfo("[3/6] 已跳过设置同步。");
        }
      }

      if (want("agents")) {
        setProgress(58, "[4/6] 同步已勾选的 Agent 会话数据...");
        logInfo("[4/6] 正在同步已勾选的 Agent 上下文...", "info");
        await syncAllAgents("push", backend, cfg, stage, { sinceMs });
        syncedPartitions.push("agents");
      }

      if (want("scratch")) {
        setProgress(80, "[5/6] 同步 Scratch 工作文件...");
        if ((cfg.syncScratch || targetPartition === "scratch") && fs.existsSync(T3_SCRATCH)) {
          if (cfg.syncScratchBundle) {
            logInfo(`[5/6] 分区打包同步 Scratch（≤${cfg.maxPackSizeMB || 30}MB 分块 + 指纹增量，过滤依赖/编译产物/>${cfg.scratchMaxFileSize}）...`, "info");
            await syncScratchBundles({
              mode: "push",
              scratchDir: T3_SCRATCH,
              backend,
              scratchConfig: { scratchMaxFileSize: cfg.scratchMaxFileSize, scratchExtraExcludes: cfg.scratchExtraExcludes },
              maxPackBytes,
              sinceMs,
              selectedFolders: selectedScratch,
              stageDir: stage,
              log: logInfo,
            });
          } else {
            logInfo(`[5/6] 逐文件同步 scratch 文件（跳过 node_modules/build/>${cfg.scratchMaxFileSize}）...`, "info");
            await backend.syncDirToRemote(T3_SCRATCH, "scratch", { filter: scratchFilterSpec(cfg), verbose: true });
          }
          syncedPartitions.push("scratch");
        } else {
          logInfo("[5/6] 已跳过 Scratch 文件。");
        }
      }

      setProgress(95, "[6/6] 更新分区同步元数据...");
      const syncId = await publishSyncMeta(backend, stage, "Push", {
        remoteMeta,
        syncedPartitions,
        dbUpdated: syncedPartitions.includes("db"),
      });
      return `PUSH 上传完成！（${backend.label} · 分区: ${syncedPartitions.join(", ")} · ${syncId}）`;
    }

    if (action === "pull") {
      if (want("db")) {
        setProgress(10, `[1/6] 下载云端 statev2.sqlite 到临时区（${backend.label}）...`);
        logInfo(`[1/6] 正在从 ${backend.label} 下载 statev2.sqlite...`, "info");
        const dbStage = path.join(stage, "db");
        const stagedDb = await downloadDatabaseSmart(backend, dbStage);
        if (!fs.existsSync(stagedDb) || fs.statSync(stagedDb).size === 0) {
          throw new Error("下载的 statev2.sqlite 为空或缺失，已中止且未改动本机数据库！");
        }

        setProgress(24, "[2/6] 自动备份本机旧库并应用新库...");
        const bak = backupLocalState(cfg.maxLocalBackups);
        if (bak) logInfo(`[2/6] 已自动备份本机旧库到 ${bak}`, "ok");
        fs.mkdirSync(T3_USERDATA, { recursive: true });
        copySqliteTriplet(dbStage, T3_USERDATA, "statev2.sqlite");
        runAutoPathRemap(cfg, remoteMeta);
        syncedPartitions.push("db");
      }

      if (want("attachments")) {
        setProgress(42, "[3/6] 同步附件与截图...");
        if (cfg.syncAttachments || targetPartition === "attachments") {
          for (const f of ["attachments", "browser-artifacts"]) {
            const d = path.join(T3_USERDATA, f);
            await syncDirSmart({
              mode: "pull",
              localDir: d,
              legacyRemotePath: f,
              bundleRemotePath: `${f}-bundles`,
              backend,
              cfg,
              strategy: "sharded",
              sinceMs,
              label: f,
              stage,
            });
          }
          syncedPartitions.push("attachments");
        }
      }

      if (want("settings")) {
        setProgress(55, "[4/6] 恢复设置文件...");
        if ((cfg.syncSettings || targetPartition === "settings") && (await backend.pathExists("settings"))) {
          const files = settingsFilesList(cfg);
          const cfgStage = path.join(stage, "settings");
          fs.mkdirSync(cfgStage, { recursive: true });
          await backend.copyDirFromRemote("settings", cfgStage);
          for (const f of files) {
            const s = path.join(cfgStage, f);
            if (fs.existsSync(s)) fs.copyFileSync(s, path.join(T3_USERDATA, f));
          }
          syncedPartitions.push("settings");
        }
      }

      if (want("agents")) {
        setProgress(70, "[5/6] 拉取已勾选的 Agent 会话数据...");
        await syncAllAgents("pull", backend, cfg, stage, { sinceMs });
        syncedPartitions.push("agents");
      }

      if (want("scratch")) {
        setProgress(88, "[6/6] 同步 Scratch 工作文件...");
        if (cfg.syncScratch || targetPartition === "scratch") {
          if (cfg.syncScratchBundle) {
            logInfo("[6/6] 极速拉取 Scratch 分区归档（按目录指纹增量解压）...", "info");
            const bRes = await syncScratchBundles({
              mode: "pull",
              scratchDir: T3_SCRATCH,
              backend,
              scratchConfig: { scratchMaxFileSize: cfg.scratchMaxFileSize, scratchExtraExcludes: cfg.scratchExtraExcludes },
              maxPackBytes,
              sinceMs,
              selectedFolders: selectedScratch,
              stageDir: stage,
              log: logInfo,
            });
            if (bRes.fallbackLegacy && (await backend.pathExists("scratch"))) {
              logInfo("  ℹ️ 远端尚未生成归档包，自动兼容拉取旧版 scratch 目录...", "info");
              fs.mkdirSync(T3_SCRATCH, { recursive: true });
              await backend.copyDirFromRemote("scratch", T3_SCRATCH, { updateOnly: true, filter: scratchFilterSpec(cfg), verbose: true });
            }
          } else if (await backend.pathExists("scratch")) {
            fs.mkdirSync(T3_SCRATCH, { recursive: true });
            await backend.copyDirFromRemote("scratch", T3_SCRATCH, { updateOnly: true, filter: scratchFilterSpec(cfg), verbose: true });
          }
          syncedPartitions.push("scratch");
        }
      }

      if (syncedPartitions.includes("db")) {
        const newFp = getDbFingerprint(T3_USERDATA);
        writeJsonUtf8(LOCAL_STATE_FILE, {
          LastSyncId: (remoteMeta && remoteMeta.SyncId) || `ui-pull-${Date.now()}`,
          LastDbFingerprint: newFp,
          LastAction: "Pull",
          LastActionAt: formatLocalTime(new Date()),
          RemoteRoot: backend.displayTarget,
          BackendType: backend.type,
        });
      }
      return `PULL 下载完成！（${backend.label} · 分区: ${syncedPartitions.join(", ")}）`;
    }

    if (action === "merge") {
      if (want("db")) {
        setProgress(10, `[1/7] 下载远端 statev2.sqlite 准备合并（${backend.label}）...`);
        logInfo(`[1/7] 正在从 ${backend.label} 下载 statev2.sqlite...`, "info");
        const cloudDbDir = path.join(stage, "cloud-db");
        const cloudDbPath = await downloadDatabaseSmart(backend, cloudDbDir);
        if (!fs.existsSync(cloudDbPath) || fs.statSync(cloudDbPath).size === 0) {
          throw new Error("远端 statev2.sqlite 缺失，无法合并。");
        }

        setProgress(25, "[2/7] 执行项目与聊天记录智能合并（含真分叉检测 & 同名分组去重）...");
        const mergedDbDir = path.join(stage, "merged-db");
        fs.mkdirSync(mergedDbDir, { recursive: true });
        const mergedDbPath = path.join(mergedDbDir, "statev2.sqlite");
        const rep = runMergeHelper(["merge-state", path.join(T3_USERDATA, "statev2.sqlite"), cloudDbPath, mergedDbPath]);

        logInfo(`  [合并结果] 项目: +${rep.projectsAdded.length} 新增, ~${rep.projectsUpdated.length} 更新, ${rep.projectsKeptLocal} 保留本机`, "ok");
        logInfo(`  [合并结果] 聊天: +${rep.threadsAdded.length} 新增, ~${rep.threadsUpdated.length} 更新, ${rep.threadsKeptLocal} 保留本机`, "ok");
        for (const t of rep.threadsAdded) logInfo(`    + 新增聊天: ${t.title}`, "ok");
        for (const t of rep.threadsUpdated) logInfo(`    ~ 更新聊天: ${t.title}`, "ok");
        if (rep.groupsDeduplicated && rep.groupsDeduplicated.length > 0) {
          logInfo(`  [分组去重] 自动统一了 ${rep.groupsDeduplicated.length} 条对话的同名 Thread Group 分组，避免重复分组。`, "ok");
        }
        if (rep.branchesPreserved && rep.branchesPreserved.length > 0) {
          logInfo(`  [分叉双留] 检测到 ${rep.branchesPreserved.length} 个对话发生双向分叉，已全部保留（零丢失）：`, "warn");
          for (const b of rep.branchesPreserved) logInfo(`    * 保留 ${b.preservedSide} 分支为: ${b.branchTitle}`, "warn");
        }

        setProgress(40, `[3/7] 备份旧库、应用合并结果并分块上传到 ${backend.label}...`);
        const bak = backupLocalState(cfg.maxLocalBackups);
        if (bak) logInfo(`  已自动备份本机旧库到 ${bak}`, "ok");
        copySqliteTriplet(mergedDbDir, T3_USERDATA, "statev2.sqlite");
        runAutoPathRemap(cfg, remoteMeta);

        await uploadDatabaseSmart(T3_USERDATA, backend, cfg, stage);
        syncedPartitions.push("db");
      }

      if (want("attachments")) {
        setProgress(54, "[4/7] 双向并集同步附件与截图...");
        if (cfg.syncAttachments || targetPartition === "attachments") {
          for (const f of ["attachments", "browser-artifacts"]) {
            const d = path.join(T3_USERDATA, f);
            await syncDirSmart({
              mode: "merge",
              localDir: d,
              legacyRemotePath: f,
              bundleRemotePath: `${f}-bundles`,
              backend,
              cfg,
              strategy: "sharded",
              sinceMs,
              label: f,
              stage,
            });
          }
          syncedPartitions.push("attachments");
        }
      }

      if (want("settings")) {
        setProgress(62, "[5/7] 合并设置文件...");
        if (cfg.syncSettings || targetPartition === "settings") {
          const files = settingsFilesList(cfg);
          const cfgStage = path.join(stage, "settings");
          fs.mkdirSync(cfgStage, { recursive: true });
          if (await backend.pathExists("settings")) {
            await backend.copyDirFromRemote("settings", cfgStage);
          }
          for (const f of files) {
            const l = path.join(T3_USERDATA, f);
            const r = path.join(cfgStage, f);
            if (fs.existsSync(r) && (!fs.existsSync(l) || fs.statSync(r).mtimeMs > fs.statSync(l).mtimeMs)) {
              fs.copyFileSync(r, l);
            } else if (fs.existsSync(l)) {
              fs.copyFileSync(l, r);
            }
          }
          await backend.syncDirToRemote(cfgStage, "settings");
          syncedPartitions.push("settings");
        }
      }

      if (want("agents")) {
        setProgress(70, "[5/7] 合并已勾选的 Agent 会话数据...");
        await syncAllAgents("merge", backend, cfg, stage, { sinceMs });
        syncedPartitions.push("agents");
      }

      if (want("scratch")) {
        setProgress(85, "[6/7] 双向并集同步 Scratch 工作文件...");
        if (cfg.syncScratch || targetPartition === "scratch") {
          fs.mkdirSync(T3_SCRATCH, { recursive: true });
          if (cfg.syncScratchBundle) {
            logInfo("[6/7] 归档极速双向合并 Scratch（文件级较新 mtime 并集）...", "info");
            const mRes = await syncScratchBundles({
              mode: "merge",
              scratchDir: T3_SCRATCH,
              backend,
              scratchConfig: { scratchMaxFileSize: cfg.scratchMaxFileSize, scratchExtraExcludes: cfg.scratchExtraExcludes },
              maxPackBytes,
              sinceMs,
              selectedFolders: selectedScratch,
              stageDir: stage,
              log: logInfo,
            });
            if (mRes.fallbackLegacy) {
              if (await backend.pathExists("scratch")) {
                logInfo("  ℹ️ 首次升级归档模式：先合并旧版远端 scratch，再生成归档快照...", "info");
                await backend.copyDirFromRemote("scratch", T3_SCRATCH, { updateOnly: true, filter: scratchFilterSpec(cfg), verbose: true });
              }
              await syncScratchBundles({
                mode: "push",
                scratchDir: T3_SCRATCH,
                backend,
                scratchConfig: { scratchMaxFileSize: cfg.scratchMaxFileSize, scratchExtraExcludes: cfg.scratchExtraExcludes },
                maxPackBytes,
                sinceMs,
                selectedFolders: selectedScratch,
                stageDir: stage,
                log: logInfo,
              });
            }
          } else {
            if (await backend.pathExists("scratch")) {
              await backend.copyDirFromRemote("scratch", T3_SCRATCH, { updateOnly: true, filter: scratchFilterSpec(cfg), verbose: true });
            }
            await backend.copyDirToRemote(T3_SCRATCH, "scratch", { updateOnly: true, filter: scratchFilterSpec(cfg), verbose: true });
          }
          syncedPartitions.push("scratch");
        }
      }

      setProgress(95, "[7/7] 更新分区同步元数据...");
      const syncId = await publishSyncMeta(backend, stage, "Merge", {
        remoteMeta,
        syncedPartitions,
        dbUpdated: syncedPartitions.includes("db"),
      });
      return `SMART MERGE 完成！（${backend.label} · 分区: ${syncedPartitions.join(", ")} · ${syncId}）`;
    }

    throw new Error(`未知操作: ${action}`);
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

function listBackups() {
  if (!fs.existsSync(LOCAL_BACKUP_ROOT)) return [];
  return fs
    .readdirSync(LOCAL_BACKUP_ROOT, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => {
      const dbPath = path.join(LOCAL_BACKUP_ROOT, e.name, "statev2.sqlite");
      if (!fs.existsSync(dbPath)) return null;
      return { name: e.name, sizeMB: Number((fs.statSync(dbPath).size / 1048576).toFixed(2)) };
    })
    .filter(Boolean)
    .sort((a, b) => b.name.localeCompare(a.name));
}

// ---------------------------------------------------------------------------
// Local Swarm Board Monitor (Strictly Read-Only on Disk)
// ---------------------------------------------------------------------------

function readJsonUtf8Safe(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "").trim();
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function readJsonlSafe(filePath) {
  if (!fs.existsSync(filePath)) return [];
  try {
    const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
    const lines = raw.split(/\r?\n/);
    const items = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const obj = JSON.parse(trimmed);
        if (obj && typeof obj === "object") items.push(obj);
      } catch {
        // Gracefully skip partial/incomplete lines while a swarm is actively writing
      }
    }
    return items;
  } catch {
    return [];
  }
}

function normalizeSwarmMemberStatus(info) {
  if (!info || typeof info !== "object") return "waiting";
  if (info.killed) return "killed";
  if (info.wake_mode === "working") return "working";
  if (info.desired_state === "STOPPED" || info.phase === "STOPPED") return "stopped";
  return "waiting";
}

function discoverLocalSwarmEntries() {
  const agRoot = path.join(T3_USERDATA, "providers", "antigravity");
  if (!fs.existsSync(agRoot)) return [];

  const entries = [];
  let hashDirs = [];
  try {
    hashDirs = fs.readdirSync(agRoot, { withFileTypes: true }).filter((e) => e.isDirectory());
  } catch {
    return [];
  }

  for (const hd of hashDirs) {
    const brainRoot = path.join(agRoot, hd.name, "antigravity-acp", "brain");
    if (!fs.existsSync(brainRoot)) continue;
    let convDirs = [];
    try {
      convDirs = fs.readdirSync(brainRoot, { withFileTypes: true }).filter((e) => e.isDirectory());
    } catch {
      continue;
    }

    for (const cd of convDirs) {
      const swarmDir = path.join(brainRoot, cd.name, ".system_generated", "swarm");
      if (!fs.existsSync(swarmDir)) continue;

      let maxMtimeMs = 0;
      let hasCoreFile = false;
      const sigParts = [];

      for (const fname of SWARM_FILES) {
        const fpath = path.join(swarmDir, fname);
        try {
          const st = fs.statSync(fpath);
          if (!st.isFile()) continue;
          if (fname !== "plan.json") hasCoreFile = true;
          if (st.mtimeMs > maxMtimeMs) maxMtimeMs = st.mtimeMs;
          sigParts.push(`${fname}:${Math.trunc(st.mtimeMs)}:${st.size}`);
        } catch {
          // File may be optional or transiently absent
        }
      }

      if (!hasCoreFile) continue;
      if (maxMtimeMs <= 0) {
        try { maxMtimeMs = fs.statSync(swarmDir).mtimeMs; } catch { maxMtimeMs = Date.now(); }
      }

      entries.push({
        hash: hd.name,
        convId: cd.name,
        dirPath: swarmDir,
        updatedAtMs: maxMtimeMs,
        sigFragment: `${hd.name}/${cd.name}[${sigParts.join(",")}]`,
      });
    }
  }

  entries.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  return entries;
}

function computeSwarmSignature() {
  const entries = discoverLocalSwarmEntries();
  if (entries.length === 0) return "";
  return entries.map((e) => e.sigFragment).sort().join("|");
}

function stripCodeForSwarmScan(text) {
  return String(text || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`\n]*`/g, " ");
}

function extractSwarmMentions(text, sender, knownLowerMap) {
  const cleaned = stripCodeForSwarmScan(text);
  const found = [];
  const seen = new Set();
  const re = /(?:^|[\s(\[（,:：;；，。！？>])@([a-zA-Z0-9_-]{1,32})\b/g;
  let m;
  while ((m = re.exec(cleaned)) !== null) {
    const raw = m[1];
    const key = raw.toLowerCase();
    const canonical = knownLowerMap.get(key);
    if (!canonical) continue;
    if (canonical === sender) continue;
    // Skip negated mentions like "(NOT @coordinator)" or "不要 @coordinator"
    const prefix = cleaned.slice(Math.max(0, m.index - 12), m.index + 1);
    if (/(?:\bnot|don't|never|不要|勿|非)\s*[(（]?\s*$/i.test(prefix)) continue;
    if (!seen.has(canonical)) {
      seen.add(canonical);
      found.push(canonical);
    }
  }
  return found;
}

function parseSwarmEntry(entry) {
  const swarmJson = readJsonUtf8Safe(path.join(entry.dirPath, "swarm.json"));
  const membersJson = readJsonUtf8Safe(path.join(entry.dirPath, "members.json"));
  const planJson = readJsonUtf8Safe(path.join(entry.dirPath, "plan.json"));
  const rawMessages = readJsonlSafe(path.join(entry.dirPath, "board.jsonl"));

  const swarmId = (swarmJson && typeof swarmJson.swarm_id === "string" && swarmJson.swarm_id.trim())
    ? swarmJson.swarm_id.trim()
    : entry.convId;

  const updatedDate = new Date(entry.updatedAtMs);
  const updatedAt = updatedDate.toISOString();
  const updatedAtLocal = formatLocalTime(updatedDate);
  const createdAt = (swarmJson && typeof swarmJson.created_at === "string" && swarmJson.created_at.trim())
    ? swarmJson.created_at.trim()
    : updatedAt;

  const goalTitle = (planJson && planJson.goal && typeof planJson.goal.title === "string")
    ? planJson.goal.title.trim()
    : "";
  const title = (membersJson && typeof membersJson.title === "string" && membersJson.title.trim())
    || goalTitle
    || swarmId;

  const taskMap = (planJson && planJson.tasks && typeof planJson.tasks === "object") ? planJson.tasks : {};
  const rawMembersObj = (membersJson && membersJson.members && typeof membersJson.members === "object")
    ? membersJson.members
    : {};

  // Build known agent lookup map (for accurate @mention extraction)
  const knownLowerMap = new Map([["all", "all"]]);
  for (const name of Object.keys(rawMembersObj)) {
    knownLowerMap.set(name.toLowerCase(), name);
  }
  for (const rm of rawMessages) {
    if (rm && typeof rm.agent === "string" && rm.agent.trim()) {
      const a = rm.agent.trim();
      if (!knownLowerMap.has(a.toLowerCase())) knownLowerMap.set(a.toLowerCase(), a);
    }
  }

  const messages = rawMessages.map((m, idx) => {
    const agent = typeof m.agent === "string" ? m.agent : "unknown";
    const text = typeof m.text === "string" ? m.text : String(m.text ?? "");
    const kind = typeof m.kind === "string" ? m.kind : "";
    const cleaned = stripCodeForSwarmScan(text).trim();
    const mentions = extractSwarmMentions(text, agent, knownLowerMap);
    const isBrief = kind === "brief";
    const isDone = /^\[done\]/i.test(cleaned) || /@[a-zA-Z0-9_-]+\s+\[done\]/i.test(cleaned) || /(?:^|\s)\[done\](?:\s|$)/i.test(cleaned);
    const isStall = /^\[stall\]/i.test(cleaned) || /(?:^|\s)\[stall\](?:\s|$)/i.test(cleaned);
    return {
      seq: Number.isFinite(Number(m.seq)) ? Number(m.seq) : idx + 1,
      agent,
      text,
      time: typeof m.time === "string" ? m.time : "",
      kind,
      requestId: typeof m.request_id === "string" ? m.request_id : "",
      mentions,
      isBrief,
      isDone,
      isStall,
    };
  }).sort((a, b) => a.seq - b.seq);

  // Per-member posting & mention stats
  const postStats = new Map();
  const mentionInCounts = new Map();
  for (const msg of messages) {
    const prev = postStats.get(msg.agent) || { count: 0, lastSeq: 0, lastTime: "" };
    prev.count += 1;
    if (msg.seq >= prev.lastSeq) {
      prev.lastSeq = msg.seq;
      prev.lastTime = msg.time;
    }
    postStats.set(msg.agent, prev);

    for (const target of msg.mentions) {
      if (target === "all") {
        for (const memberName of Object.keys(rawMembersObj)) {
          if (memberName !== msg.agent) {
            mentionInCounts.set(memberName, (mentionInCounts.get(memberName) || 0) + 1);
          }
        }
      } else {
        mentionInCounts.set(target, (mentionInCounts.get(target) || 0) + 1);
      }
    }
  }

  const statusOrder = { working: 0, waiting: 1, stopped: 2, killed: 3 };
  const members = Object.entries(rawMembersObj).map(([name, info]) => {
    const obj = info && typeof info === "object" ? info : {};
    const status = normalizeSwarmMemberStatus(obj);
    const group = status === "working" ? "active" : (status === "killed" ? "retired" : "standby");
    const role = typeof obj.role === "string" ? obj.role : "worker";
    const isCoordinator = name === "coordinator" || role === "coordinator";
    const ps = postStats.get(name) || { count: 0, lastSeq: 0, lastTime: "" };
    return {
      name,
      conversationId: typeof obj.conversation_id === "string" ? obj.conversation_id : "",
      role,
      isCoordinator,
      desiredState: typeof obj.desired_state === "string" ? obj.desired_state : "",
      model: obj.applied_model || obj.model || obj.desired_model || "",
      phase: typeof obj.phase === "string" ? obj.phase : "",
      wakeMode: typeof obj.wake_mode === "string" ? obj.wake_mode : "",
      lastReadSeq: Number.isFinite(Number(obj.last_read_seq)) ? Number(obj.last_read_seq) : 0,
      killed: !!obj.killed,
      status,
      group,
      task: typeof taskMap[name] === "string" ? taskMap[name] : "",
      postCount: ps.count,
      mentionInCount: mentionInCounts.get(name) || 0,
      lastPostSeq: ps.lastSeq,
      lastPostTime: ps.lastTime,
    };
  }).sort((a, b) => {
    const aCoord = a.isCoordinator ? 0 : 1;
    const bCoord = b.isCoordinator ? 0 : 1;
    if (aCoord !== bCoord) return aCoord - bCoord;
    const aRank = statusOrder[a.status] ?? 9;
    const bRank = statusOrder[b.status] ?? 9;
    if (aRank !== bRank) return aRank - bRank;
    return a.name.localeCompare(b.name);
  });

  // Graph nodes & directed mention edges
  const memberByName = new Map(members.map((m) => [m.name, m]));
  const nodeNames = new Set(members.map((m) => m.name));
  for (const msg of messages) {
    if (msg.agent) nodeNames.add(msg.agent);
  }
  const graphNodes = [...nodeNames].map((name) => {
    const m = memberByName.get(name);
    if (m) {
      return {
        name: m.name,
        role: m.role,
        isCoordinator: m.isCoordinator,
        status: m.status,
        group: m.group,
        model: m.model,
        postCount: m.postCount,
        mentionInCount: m.mentionInCount,
      };
    }
    const ps = postStats.get(name) || { count: 0 };
    return {
      name,
      role: name === "coordinator" ? "coordinator" : "worker",
      isCoordinator: name === "coordinator",
      status: "waiting",
      group: "standby",
      model: "",
      postCount: ps.count,
      mentionInCount: mentionInCounts.get(name) || 0,
    };
  });

  const edgeMap = new Map();
  for (const msg of messages) {
    const targets = [];
    for (const t of msg.mentions) {
      if (t === "all") {
        for (const n of nodeNames) {
          if (n !== msg.agent) targets.push(n);
        }
      } else if (nodeNames.has(t) && t !== msg.agent) {
        targets.push(t);
      }
    }
    const uniqueTargets = [...new Set(targets)];
    for (const to of uniqueTargets) {
      const id = `${msg.agent}->${to}`;
      let edge = edgeMap.get(id);
      if (!edge) {
        edge = { id, from: msg.agent, to, seqs: [], count: 0 };
        edgeMap.set(id, edge);
      }
      edge.seqs.push(msg.seq);
      edge.count += 1;
    }
  }
  const graphEdges = [...edgeMap.values()];

  // Overview stats & per-thread progress
  const rawThreads = (planJson && Array.isArray(planJson.threads)) ? planJson.threads : [];
  const overviewThreads = rawThreads.map((t, idx) => {
    const tId = (t && typeof t.id === "string" && t.id.trim()) ? t.id.trim() : `thread-${idx + 1}`;
    const tTitle = (t && typeof t.title === "string" && t.title.trim()) ? t.title.trim() : tId;
    const tGoal = (t && typeof t.goal === "string") ? t.goal.trim() : "";
    const tasks = Array.isArray(t && t.tasks) ? t.tasks.map((x) => String(x)).filter(Boolean) : [];
    const taskSet = new Set(tasks);
    const memberStates = tasks.map((name) => {
      const m = memberByName.get(name);
      return { name, status: m ? m.status : "waiting", group: m ? m.group : "standby" };
    });
    const activeCount = memberStates.filter((ms) => ms.status === "working").length;
    const relatedMsgs = messages.filter((msg) =>
      taskSet.has(msg.agent) || msg.mentions.some((mn) => taskSet.has(mn))
    );
    const doneSeqs = relatedMsgs.filter((msg) => msg.isDone).map((msg) => msg.seq);
    const lastMsg = relatedMsgs.length > 0 ? relatedMsgs[relatedMsgs.length - 1] : null;
    const status = activeCount > 0 ? "active" : (doneSeqs.length > 0 ? "done" : "standby");
    return {
      id: tId,
      title: tTitle,
      goal: tGoal,
      tasks,
      memberStates,
      activeCount,
      relatedCount: relatedMsgs.length,
      relatedSeqs: relatedMsgs.map((msg) => msg.seq),
      doneSeqs,
      status,
      lastSeq: lastMsg ? lastMsg.seq : 0,
      lastTime: lastMsg ? lastMsg.time : "",
    };
  });

  const workingCount = members.filter((m) => m.status === "working").length;
  const overview = {
    totalMessages: messages.length,
    doneCount: messages.filter((m) => m.isDone).length,
    briefCount: messages.filter((m) => m.isBrief).length,
    stallCount: messages.filter((m) => m.isStall).length,
    activeMemberCount: members.filter((m) => m.group === "active").length,
    standbyMemberCount: members.filter((m) => m.group === "standby").length,
    retiredMemberCount: members.filter((m) => m.group === "retired").length,
    threadCount: overviewThreads.length,
    doneThreadCount: overviewThreads.filter((t) => t.status === "done").length,
    activeThreadCount: overviewThreads.filter((t) => t.status === "active").length,
    threads: overviewThreads,
  };

  const summary = {
    swarmId,
    title,
    createdAt,
    updatedAt,
    updatedAtLocal,
    updatedAtMs: entry.updatedAtMs,
    messageCount: messages.length,
    memberCount: members.length,
    workingCount,
    goalTitle,
  };

  const detail = {
    swarm: {
      ...(swarmJson && typeof swarmJson === "object" ? swarmJson : {}),
      version: swarmJson?.version ?? 1,
      backend: swarmJson?.backend || "local",
      swarm_id: swarmId,
      swarmId,
      created_at: createdAt,
      createdAt,
    },
    title,
    plan: planJson || null,
    members,
    messages,
    graph: { nodes: graphNodes, edges: graphEdges },
    overview,
    updatedAt,
    updatedAtLocal,
    updatedAtMs: entry.updatedAtMs,
    dirPath: entry.dirPath,
  };

  return { summary, detail };
}

function loadAllParsedSwarms() {
  const entries = discoverLocalSwarmEntries();
  const seenIds = new Set();
  const parsedList = [];
  for (const entry of entries) {
    const parsed = parseSwarmEntry(entry);
    if (seenIds.has(parsed.summary.swarmId)) continue;
    seenIds.add(parsed.summary.swarmId);
    parsedList.push(parsed);
  }
  parsedList.sort((a, b) => b.summary.updatedAtMs - a.summary.updatedAtMs);
  return parsedList;
}

function listLocalSwarms() {
  return loadAllParsedSwarms().map((p) => p.summary);
}

function readLocalSwarm(swarmId) {
  const parsedList = loadAllParsedSwarms();
  if (parsedList.length === 0) return null;
  const reqId = String(swarmId || "").trim();
  if (!reqId) return parsedList[0].detail;
  const matched = parsedList.find((p) => p.summary.swarmId === reqId);
  return matched ? matched.detail : null;
}

function getSwarmResponsePayload(swarmId) {
  const parsedList = loadAllParsedSwarms();
  const swarms = parsedList.map((p) => p.summary);
  if (parsedList.length === 0) return { swarm: null, swarms };
  const reqId = String(swarmId || "").trim();
  if (!reqId) return { swarm: parsedList[0].detail, swarms };
  const matched = parsedList.find((p) => p.summary.swarmId === reqId);
  return { swarm: matched ? matched.detail : null, swarms };
}

function startSwarmWatcher() {
  if (swarmWatchTimer) return;
  lastSwarmSignature = computeSwarmSignature();
  swarmWatchTimer = setInterval(() => {
    if (sseClients.size === 0) {
      stopSwarmWatcher();
      return;
    }
    const nextSig = computeSwarmSignature();
    if (nextSig !== lastSwarmSignature) {
      lastSwarmSignature = nextSig;
      broadcast({ type: "swarm_update", updatedAt: new Date().toISOString() });
    }
  }, SWARM_POLL_MS);
}

function stopSwarmWatcher() {
  if (swarmWatchTimer) {
    clearInterval(swarmWatchTimer);
    swarmWatchTimer = null;
  }
  lastSwarmSignature = null;
}

// ---------------------------------------------------------------------------
// In-App Self-Updater (SHA-256 Verified, Strict Allowlist, Zero Config Loss)
// ---------------------------------------------------------------------------

function compareSemver(a, b) {
  const parse = (v) => String(v || "0.0.0").replace(/^v/i, "").split("-")[0].split(".").map((n) => parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

function validateUpdateUrl(rawUrl) {
  const u = new URL(String(rawUrl || "").trim());
  const isHttps = u.protocol === "https:";
  const isLocalHttp = u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost");
  if (!isHttps && !isLocalHttp) {
    throw new Error(`更新源必须使用 HTTPS（或本机测试地址），当前无效：${rawUrl}`);
  }
  return u.toString();
}

async function fetchJsonWithTimeout(url, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      headers: { "Cache-Control": "no-cache", "User-Agent": "T3-Loom-Updater" },
      signal: controller.signal,
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status} ${resp.statusText}`);
    return await resp.json();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchBufferWithTimeout(url, timeoutMs = 60000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      headers: { "Cache-Control": "no-cache", "User-Agent": "T3-Loom-Updater" },
      signal: controller.signal,
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status} ${resp.statusText}`);
    return Buffer.from(await resp.arrayBuffer());
  } finally {
    clearTimeout(timer);
  }
}

async function checkUpdateAsync(manifestUrlOverride = "") {
  const cfg = loadConfig();
  const vInfo = readVersionInfo();
  const manifestUrl = validateUpdateUrl(manifestUrlOverride || cfg.updateManifestUrl || vInfo.updateUrl);
  const manifest = await fetchJsonWithTimeout(manifestUrl, 15000);
  const latestVersion = String(manifest.version || "").trim();
  if (!latestVersion) throw new Error("远端 manifest.json 缺少 version 字段。");

  const pkg = manifest.updatePackage || {};
  const downloadUrl = pkg.url ? new URL(pkg.url, manifestUrl).toString() : "";
  const hasUpdate = compareSemver(latestVersion, vInfo.version) > 0;

  return {
    ok: true,
    currentVersion: vInfo.version,
    latestVersion,
    hasUpdate,
    releaseDate: manifest.releaseDate || "",
    changelog: Array.isArray(manifest.changelog) ? manifest.changelog : [],
    changelogEn: Array.isArray(manifest.changelogEn) ? manifest.changelogEn : [],
    websiteUrl: manifest.websiteUrl || vInfo.websiteUrl,
    manifestUrl,
    downloadUrl,
    sha256: String(pkg.sha256 || "").toUpperCase(),
    sizeBytes: Number(pkg.sizeBytes || 0),
    history: Array.isArray(manifest.history) ? manifest.history : [],
  };
}

function pruneUpdateBackups(keepCount = 3) {
  if (!fs.existsSync(UPDATE_BACKUP_ROOT)) return;
  const dirs = fs.readdirSync(UPDATE_BACKUP_ROOT, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort()
    .reverse();
  for (const old of dirs.slice(keepCount)) {
    fs.rmSync(path.join(UPDATE_BACKUP_ROOT, old), { recursive: true, force: true });
  }
}

async function applyUpdateAsync({ manifestUrlOverride = "", force = false } = {}) {
  const info = await checkUpdateAsync(manifestUrlOverride);
  if (!info.hasUpdate && !force) {
    return { ok: true, alreadyLatest: true, currentVersion: info.currentVersion, latestVersion: info.latestVersion };
  }
  if (!info.downloadUrl || !info.sha256) {
    throw new Error("远端 manifest.json 缺少更新包地址或 SHA-256 校验值，已拒绝更新。");
  }
  const safeDownloadUrl = validateUpdateUrl(info.downloadUrl);

  setProgress(15, `正在下载 v${info.latestVersion} 更新包...`);
  logInfo(`🚀 正在下载 T3 Loom v${info.latestVersion} 更新包 (${safeDownloadUrl})...`, "info");
  const gzBuf = await fetchBufferWithTimeout(safeDownloadUrl, 60000);

  // Strict SHA-256 verification before touching anything on disk
  setProgress(40, "正在验证 SHA-256 数字指纹...");
  const actualSha = crypto.createHash("sha256").update(gzBuf).digest("hex").toUpperCase();
  if (actualSha !== info.sha256.toUpperCase()) {
    throw new Error(`更新包 SHA-256 校验失败！期望 ${info.sha256}，实际 ${actualSha}。已中止且未改动任何本机文件。`);
  }
  logInfo(`  ✅ SHA-256 校验通过：${actualSha.slice(0, 16)}...`, "ok");

  // Parse .tar.gz in memory & validate EVERY entry against strict allowlist
  setProgress(55, "正在校验更新包文件白名单...");
  const entries = parseTarGzBuffer(gzBuf);
  if (entries.length === 0) {
    throw new Error("更新包为空，已中止更新。");
  }
  for (const entry of entries) {
    const cleanRel = String(entry.relPath || "").replace(/\\/g, "/").replace(/^\/+/, "");
    if (cleanRel.includes("/") || !UPDATER_ALLOWED_FILES.has(cleanRel)) {
      throw new Error(`安全拦截：更新包包含非白名单文件「${cleanRel}」，已中止更新！`);
    }
  }

  // Backup existing program files to _update-backups/<timestamp>/
  setProgress(70, "正在备份当前版本程序文件（配置与密钥原封不动）...");
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}_v${info.currentVersion}`;
  const backupDir = path.join(UPDATE_BACKUP_ROOT, stamp);
  fs.mkdirSync(backupDir, { recursive: true });
  for (const entry of entries) {
    const curPath = path.join(__dirname, entry.relPath);
    if (fs.existsSync(curPath)) {
      fs.copyFileSync(curPath, path.join(backupDir, entry.relPath));
    }
  }
  pruneUpdateBackups(3);
  logInfo(`  🛡️ 旧程序文件已备份至 ${backupDir}（你的偏好设置、rclone.conf 与密钥均原封不动）`, "ok");

  // Atomic file replacement for allowlisted program files ONLY
  setProgress(88, "正在写入新版本程序文件...");
  const filesUpdated = [];
  for (const entry of entries) {
    const dstPath = path.join(__dirname, entry.relPath);
    const tmpPath = `${dstPath}.upd-${crypto.randomBytes(4).toString("hex")}`;
    fs.writeFileSync(tmpPath, entry.data);
    fs.renameSync(tmpPath, dstPath);
    filesUpdated.push(entry.relPath);
  }

  setProgress(100, `已更新至 v${info.latestVersion}，正在自动重启服务...`);
  logInfo(`✨ 已成功更新 ${filesUpdated.length} 个程序文件至 v${info.latestVersion}！`, "ok");

  return {
    ok: true,
    alreadyLatest: false,
    previousVersion: info.currentVersion,
    updatedTo: info.latestVersion,
    filesUpdated,
    backupDir,
  };
}

function spawnRestartTrampoline(port) {
  const env = { ...process.env };
  if (process.execPath.toLowerCase().includes("t3 code")) env.ELECTRON_RUN_AS_NODE = "1";
  const trampolineCode = `
    const { spawn } = require("node:child_process");
    const targetPid = Number(process.argv[1]);
    const execPath = process.argv[2];
    const scriptPath = process.argv[3];
    const port = process.argv[4];
    const extraArgs = JSON.parse(process.argv[5] || "[]");
    const start = Date.now();
    function alive(pid) {
      try { process.kill(pid, 0); return true; } catch { return false; }
    }
    const timer = setInterval(() => {
      if (!alive(targetPid) || Date.now() - start > 5000) {
        clearInterval(timer);
        setTimeout(() => {
          const args = [scriptPath, "--no-open", "--port=" + port, ...extraArgs];
          const child = spawn(execPath, args, { detached: true, stdio: "ignore", windowsHide: true, env: process.env });
          child.unref();
          process.exit(0);
        }, 250);
      }
    }, 150);
  `;
  const passThroughArgs = process.argv.slice(2).filter((a) => !a.startsWith("--port=") && a !== "--no-open");
  const child = spawn(
    process.execPath,
    ["-e", trampolineCode, String(process.pid), process.execPath, __filename, String(port), JSON.stringify(passThroughArgs)],
    { detached: true, stdio: "ignore", windowsHide: true, env }
  );
  child.unref();
}

// ---------------------------------------------------------------------------
// HTTP Server & Browser App Window Launcher
// ---------------------------------------------------------------------------

function readBodyJson(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (c) => { raw += c.toString("utf8"); });
    req.on("end", () => {
      try { resolve(raw ? JSON.parse(raw) : {}); } catch (e) { reject(e); }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, obj) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(obj));
}

function openAppWindow(url) {
  const browserCandidates = [
    path.join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Microsoft", "Edge", "Application", "msedge.exe"),
    path.join(process.env.ProgramFiles || "C:\\Program Files", "Microsoft", "Edge", "Application", "msedge.exe"),
    path.join(process.env.ProgramFiles || "C:\\Program Files", "Google", "Chrome", "Application", "chrome.exe"),
    path.join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Google", "Chrome", "Application", "chrome.exe"),
  ];
  for (const exe of browserCandidates) {
    if (fs.existsSync(exe)) {
      const child = spawn(exe, [`--app=${url}`, "--window-size=1040,860"], { detached: true, stdio: "ignore", windowsHide: true });
      child.unref();
      return;
    }
  }
  const fallback = spawn("cmd.exe", ["/c", "start", "", url], { detached: true, stdio: "ignore", windowsHide: true });
  fallback.unref();
}

function cancelShutdownTimers() {
  if (shutdownTimer) { clearTimeout(shutdownTimer); shutdownTimer = null; }
  if (startupGraceTimer) { clearTimeout(startupGraceTimer); startupGraceTimer = null; }
}

function markClientAlive() {
  hasEverConnected = true;
  lastHeartbeatAt = Date.now();
  closedByBeacon = false;
  cancelShutdownTimers();
}

function performGracefulExit() {
  cancelShutdownTimers();
  stopSwarmWatcher();
  try {
    server.close(() => process.exit(0));
    if (typeof server.closeIdleConnections === "function") server.closeIdleConnections();
  } catch {
    process.exit(0);
  }
  setTimeout(() => process.exit(0), 1500).unref();
}

function scheduleShutdownCheck(delayMs = CLOSE_GRACE_MS) {
  if (noAutoExit) return;
  if (shutdownTimer) { clearTimeout(shutdownTimer); shutdownTimer = null; }
  shutdownTimer = setTimeout(() => {
    shutdownTimer = null;
    if (noAutoExit || sseClients.size > 0 || activeJob) return;
    const sinceHb = Date.now() - lastHeartbeatAt;
    if (closedByBeacon || sinceHb > HEARTBEAT_STALE_MS) {
      performGracefulExit();
    } else {
      // No closing beacon and recent heartbeat: re-check once heartbeat would go stale
      const waitMore = Math.max(500, HEARTBEAT_STALE_MS - sinceHb + 500);
      scheduleShutdownCheck(waitMore);
    }
  }, delayMs);
}

const server = http.createServer(async (req, res) => {
  try {
    const reqUrl = new URL(req.url, "http://127.0.0.1");

    if (req.method === "GET" && reqUrl.pathname === "/") {
      markClientAlive();
      if (sseClients.size === 0 && !noAutoExit) {
        scheduleShutdownCheck(HEARTBEAT_STALE_MS + 500);
      }
      const html = fs.readFileSync(UI_HTML_PATH, "utf8");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(html);
      return;
    }

    if (req.method === "GET" && reqUrl.pathname === "/api/events") {
      markClientAlive();
      req.setTimeout(0);
      res.setTimeout(0);
      if (req.socket) {
        req.socket.setTimeout(0);
        try { req.socket.setKeepAlive(true, 30000); } catch {}
      }
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.write(`data: ${JSON.stringify({ type: "log", text: "✨ UI 已连接到本机同步服务（无限待机模式已启用）。", level: "info" })}\n\n`);
      sseClients.add(res);
      startSwarmWatcher();

      const pingTimer = setInterval(() => {
        try {
          if (res.writableEnded || res.destroyed) {
            clearInterval(pingTimer);
            return;
          }
          res.write(": ping\n\n");
        } catch {
          clearInterval(pingTimer);
        }
      }, SSE_PING_MS);

      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        clearInterval(pingTimer);
        sseClients.delete(res);
        if (sseClients.size === 0) {
          stopSwarmWatcher();
          if (!noAutoExit) scheduleShutdownCheck(CLOSE_GRACE_MS);
        }
      };
      req.on("close", cleanup);
      res.on("close", cleanup);
      return;
    }

    if (req.method === "POST" && reqUrl.pathname === "/api/heartbeat") {
      try { await readBodyJson(req); } catch {}
      markClientAlive();
      if (sseClients.size === 0 && !noAutoExit) {
        scheduleShutdownCheck(HEARTBEAT_STALE_MS + 500);
      }
      sendJson(res, 200, { ok: true, standby: true, sseClients: sseClients.size, activeJob });
      return;
    }

    if (req.method === "POST" && reqUrl.pathname === "/api/closing") {
      try { await readBodyJson(req); } catch {}
      closedByBeacon = true;
      if (!noAutoExit) scheduleShutdownCheck(CLOSE_GRACE_MS);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === "POST" && reqUrl.pathname === "/api/stop-t3") {
      if (activeJob) {
        sendJson(res, 409, { error: "已有任务正在运行，请等待完成。" });
        return;
      }
      const body = await readBodyJson(req);
      const dryRun = !!body.dryRun;
      if (dryRun) {
        const result = await stopT3ProcessesAsync({ dryRun: true });
        sendJson(res, 200, result);
        return;
      }
      activeJob = "stop-t3";
      try {
        const result = await stopT3ProcessesAsync({ dryRun: false });
        sendJson(res, 200, result);
      } finally {
        activeJob = null;
        if (sseClients.size === 0 && !noAutoExit) scheduleShutdownCheck(CLOSE_GRACE_MS);
      }
      return;
    }

    if (req.method === "GET" && reqUrl.pathname === "/api/status") {
      sendJson(res, 200, await buildStatusAsync());
      return;
    }

    if (req.method === "GET" && reqUrl.pathname === "/api/t3-status") {
      sendJson(res, 200, { t3Processes: await getRunningT3ProcessesAsync() });
      return;
    }

    if (req.method === "GET" && reqUrl.pathname === "/api/backups") {
      sendJson(res, 200, { backups: listBackups() });
      return;
    }

    if (req.method === "GET" && reqUrl.pathname === "/api/partitions") {
      const cfg = loadConfig();
      const daysParam = reqUrl.searchParams.get("days");
      if (daysParam !== null && Number.isFinite(Number(daysParam))) {
        cfg.syncTimeWindowDays = Math.max(0, Math.floor(Number(daysParam)));
      }
      // Best-effort cached/local remote meta is passed from status on UI side, or fetched quickly if local-folder
      sendJson(res, 200, buildPartitionsInfo(cfg, null));
      return;
    }

    if (req.method === "GET" && reqUrl.pathname === "/api/swarms") {
      sendJson(res, 200, { swarms: listLocalSwarms() });
      return;
    }

    if (req.method === "GET" && reqUrl.pathname === "/api/swarm") {
      const id = reqUrl.searchParams.get("id") || "";
      sendJson(res, 200, getSwarmResponsePayload(id));
      return;
    }

    if (req.method === "POST" && reqUrl.pathname === "/api/prefs") {
      const body = await readBodyJson(req);
      const updated = savePrefs(body);
      sendJson(res, 200, { ok: true, prefs: updated });
      return;
    }

    if (req.method === "POST" && reqUrl.pathname === "/api/prefs/reset") {
      const updated = resetPrefs();
      sendJson(res, 200, { ok: true, prefs: updated });
      return;
    }

    if (req.method === "GET" && reqUrl.pathname === "/api/s3-secrets") {
      sendJson(res, 200, { ok: true, ...getMaskedS3Secrets() });
      return;
    }

    if (req.method === "POST" && reqUrl.pathname === "/api/s3-secrets") {
      const body = await readBodyJson(req);
      const masked = writeS3Secrets({
        accessKeyId: body.accessKeyId,
        secretAccessKey: body.secretAccessKey,
      });
      sendJson(res, 200, { ok: true, ...masked });
      return;
    }

    if (req.method === "POST" && reqUrl.pathname === "/api/test-backend") {
      const body = await readBodyJson(req);
      const mergedCfg = { ...loadConfig(), ...(body || {}) };
      const secretsOverride = (body && (body.s3AccessKeyId || body.s3SecretAccessKey))
        ? {
            accessKeyId: body.s3AccessKeyId || readS3Secrets().accessKeyId,
            secretAccessKey: body.s3SecretAccessKey || readS3Secrets().secretAccessKey,
          }
        : null;
      const b = createStorageBackend(mergedCfg, { rcloneExe: findRcloneExe(), runRcloneAsync, log: () => {}, secretsOverride });
      const resConn = await b.testConnection();
      sendJson(res, 200, { ok: !!resConn.ok, label: b.label, target: b.displayTarget, detail: resConn.detail || "", error: resConn.error || "" });
      return;
    }

    if (req.method === "GET" && reqUrl.pathname === "/api/update/check") {
      const customUrl = reqUrl.searchParams.get("url") || "";
      try {
        const result = await checkUpdateAsync(customUrl);
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, 200, {
          ok: false,
          currentVersion: readVersionInfo().version,
          error: err.message || String(err),
        });
      }
      return;
    }

    if (req.method === "POST" && reqUrl.pathname === "/api/update/apply") {
      if (activeJob) {
        sendJson(res, 409, { error: "已有任务正在运行，请等待完成后再更新。" });
        return;
      }
      const body = await readBodyJson(req);
      activeJob = "update";
      try {
        const result = await applyUpdateAsync({
          manifestUrlOverride: body.manifestUrl || "",
          force: !!body.force,
        });
        const shouldRestart = !result.alreadyLatest && !body.noRestart;
        const curPort = server.address()?.port || 0;
        sendJson(res, 200, { ...result, restarting: shouldRestart, port: curPort });
        if (shouldRestart && curPort > 0) {
          spawnRestartTrampoline(curPort);
          setTimeout(() => performGracefulExit(), 250);
        }
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err.message || String(err) });
      } finally {
        activeJob = null;
      }
      return;
    }

    if (req.method === "POST" && reqUrl.pathname === "/api/open-folder") {
      const body = await readBodyJson(req);
      const map = { backups: LOCAL_BACKUP_ROOT, rclone: RCLONE_CONF_DIR, userdata: T3_USERDATA, script: __dirname };
      const target = map[body.which];
      if (!target) { sendJson(res, 400, { error: "Unknown folder" }); return; }
      fs.mkdirSync(target, { recursive: true });
      const child = spawn("explorer.exe", [target], { detached: true, stdio: "ignore" });
      child.unref();
      sendJson(res, 200, { ok: true, path: target });
      return;
    }

    if (req.method === "POST" && reqUrl.pathname === "/api/run") {
      if (activeJob) {
        sendJson(res, 409, { error: "已有同步任务正在运行，请等待完成。" });
        return;
      }
      const body = await readBodyJson(req);
      const action = String(body.action || "");
      const partition = String(body.partition || "all");
      const forceAll = !!body.forceAll;
      activeJob = action;
      sendJson(res, 202, { ok: true, action, partition, forceAll });

      executeJob(action, { partition, forceAll })
        .then((message) => {
          activeJob = null;
          broadcast({ type: "done", ok: true, message });
          if (sseClients.size === 0 && !noAutoExit) scheduleShutdownCheck(CLOSE_GRACE_MS);
        })
        .catch((err) => {
          activeJob = null;
          broadcast({ type: "done", ok: false, message: `[FAILED] ${err.message || err}` });
          if (sseClients.size === 0 && !noAutoExit) scheduleShutdownCheck(CLOSE_GRACE_MS);
        });
      return;
    }

    if (req.method === "POST" && reqUrl.pathname === "/api/restore") {
      if (activeJob) { sendJson(res, 409, { error: "已有同步任务正在运行。" }); return; }
      const running = getRunningT3Processes();
      if (running.length > 0) { sendJson(res, 400, { error: "T3 Code 正在运行，请先关闭再恢复备份。" }); return; }
      const body = await readBodyJson(req);
      const name = path.basename(String(body.name || ""));
      const srcDir = path.join(LOCAL_BACKUP_ROOT, name);
      if (!name || !fs.existsSync(path.join(srcDir, "statev2.sqlite"))) {
        sendJson(res, 404, { error: "备份不存在。" });
        return;
      }
      const cfg = loadConfig();
      backupLocalState(cfg.maxLocalBackups);
      copySqliteTriplet(srcDir, T3_USERDATA, "statev2.sqlite");
      const st = readJsonIfExists(LOCAL_STATE_FILE) || {};
      st.LastDbFingerprint = "";
      writeJsonUtf8(LOCAL_STATE_FILE, st);
      sendJson(res, 200, { ok: true });
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  } catch (err) {
    sendJson(res, 500, { error: err.message || String(err) });
  }
});

// Disable Node.js HTTP timeouts so idle SSE streams stay alive indefinitely
server.requestTimeout = 0;
server.headersTimeout = 0;
server.keepAliveTimeout = 0;

const noOpen = process.argv.includes("--no-open");
const noAutoExit = process.argv.includes("--no-auto-exit");
const portArg = process.argv.find((a) => a.startsWith("--port="));
const requestedPort = portArg ? Math.max(0, Math.min(65535, parseInt(portArg.slice(7), 10) || 0)) : 0;

function onServerListening() {
  const addr = server.address();
  const url = `http://127.0.0.1:${addr.port}/`;
  console.log(`T3 Loom UI listening at ${url}`);
  if (!noOpen) openAppWindow(url);
  if (!noAutoExit) {
    startupGraceTimer = setTimeout(() => {
      startupGraceTimer = null;
      if (!hasEverConnected && sseClients.size === 0 && !activeJob) {
        performGracefulExit();
      }
    }, STARTUP_GRACE_MS);
  }
}

server.on("error", (err) => {
  if (err && err.code === "EADDRINUSE" && requestedPort > 0) {
    server.listen(0, "127.0.0.1", onServerListening);
    return;
  }
  console.error(err);
  process.exit(1);
});

server.listen(requestedPort, "127.0.0.1", onServerListening);
