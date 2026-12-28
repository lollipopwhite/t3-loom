// T3 Loom 1-Command Release Builder & Cloudflare Pages Publisher
// Usage:
//   node scripts/publish-release.mjs --build-only
//   node scripts/publish-release.mjs --deploy
//   node scripts/publish-release.mjs --bump=1.1.1 --deploy

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createTarGzBuffer } from "../app/t3-sync-ui-server.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const APP_DIR = path.join(REPO_ROOT, "app");
const SITE_SRC_DIR = path.join(REPO_ROOT, "site-src");
const SITE_OUT_DIR = path.join(REPO_ROOT, "site");
const RELEASES_DIR = path.join(SITE_OUT_DIR, "releases");
const VERSION_PATH = path.join(APP_DIR, "version.json");
const HISTORY_PATH = path.join(REPO_ROOT, "release-history.json");

// Strict allowlist for in-place update package (ONLY 5 slim core files; NEVER overwrites user config or secrets!)
const UPDATE_ALLOWLIST = [
  "version.json",
  "t3-sync-ui-server.mjs",
  "t3-sync-ui.html",
  "t3-merge-db.mjs",
  "T3-Loom.bat",
];

// Full fresh-install ZIP ships the exact same 5 clean files
const FULL_PACKAGE_FILES = [...UPDATE_ALLOWLIST];

// Obsolete pre-v1.5.0 program files safely cleaned up after upgrade (user prefs/secrets/rclone.conf untouched!)
const OBSOLETE_LEGACY_FILES = [
  "t3-gdrive-sync.ps1",
  "t3-gdrive-config.ps1",
  "T3-Sync-GDrive.bat",
  "Reconnect-GDrive-Token.bat",
  "T3-Sync-UI.bat",
  "t3-scratch-bundle.mjs",
  "t3-storage-backend.mjs",
  "README.md",
];

// Hard security guard: fail build immediately if any personal/secret file is present in app/
const FORBIDDEN_PATTERNS = [
  /^client_secret_.*\.json$/i,
  /secret.*\.json$/i,
  /token.*\.json$/i,
  /^rclone\.conf$/i,
  /^t3-sync-ui-prefs\.json$/i,
  /\.sqlite(-wal|-shm)?$/i,
];

function sha256Buffer(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex").toUpperCase();
}

function assertCleanAppDir() {
  const entries = fs.readdirSync(APP_DIR);
  for (const name of entries) {
    for (const pat of FORBIDDEN_PATTERNS) {
      if (pat.test(name)) {
        throw new Error(`SECURITY ABORT: Forbidden personal/secret file found in app/: ${name}`);
      }
    }
  }
  for (const reqFile of FULL_PACKAGE_FILES) {
    if (!fs.existsSync(path.join(APP_DIR, reqFile))) {
      throw new Error(`Missing required release file in app/: ${reqFile}`);
    }
  }
}

function buildUpdatePs1Content(manifestUrl, allowedFiles) {
  const allowPs = allowedFiles.map((f) => `'${f}'`).join(", ");
  const obsoletePs = OBSOLETE_LEGACY_FILES.map((f) => `'${f}'`).join(", ");
  return `# T3 Loom Zero-Config-Loss In-Place Updater (PowerShell)
# Usage: irm https://t3-loom.pages.dev/update.ps1 | iex
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$ManifestUrl = if ($env:T3_LOOM_MANIFEST_URL) { $env:T3_LOOM_MANIFEST_URL } else { '${manifestUrl}' }
$NonInteractive = ($env:T3_LOOM_NONINTERACTIVE -eq '1')
$AllowedFiles = @(${allowPs})
$ObsoleteFiles = @(${obsoletePs})

function Find-TargetDir {
  if ($env:T3_LOOM_TARGET_DIR -and $env:T3_LOOM_TARGET_DIR.Trim()) {
    return $env:T3_LOOM_TARGET_DIR.Trim()
  }
  $candidates = @(
    $PSScriptRoot,
    (Join-Path $env:USERPROFILE 'Downloads\\t3-gdrive-sync'),
    (Join-Path $env:USERPROFILE 'Downloads\\t3-loom'),
    (Join-Path $env:USERPROFILE 'Downloads\\t3-sync'),
    'C:\\Tools\\t3-gdrive-sync',
    'C:\\Tools\\t3-loom',
    'C:\\Tools\\t3-sync',
    (Join-Path $env:USERPROFILE 'Desktop\\t3-gdrive-sync'),
    (Join-Path $env:USERPROFILE 'Desktop\\t3-loom')
  ) | Where-Object { $_ -and $_.Trim() -ne '' }

  foreach ($dir in $candidates) {
    if (Test-Path (Join-Path $dir 't3-sync-ui-server.mjs')) {
      return $dir
    }
  }

  if ($NonInteractive) {
    return (Join-Path $env:USERPROFILE 'Downloads\\t3-loom')
  }

  Write-Host ''
  Write-Host '未在常见位置自动检测到已安装的 T3 Loom / t3-gdrive-sync 目录。' -ForegroundColor Yellow
  $defaultNew = Join-Path $env:USERPROFILE 'Downloads\\t3-loom'
  $entered = Read-Host "请输入现有安装目录路径（直接按回车将安装到 $defaultNew）"
  if ([string]::IsNullOrWhiteSpace($entered)) { return $defaultNew }
  return $entered.Trim().Trim('"')
}

Write-Host '============================================================' -ForegroundColor Cyan
Write-Host '   T3 Loom 一键原地更新器（100% 保留设定与密钥）' -ForegroundColor Cyan
Write-Host '============================================================' -ForegroundColor Cyan

$TargetDir = Find-TargetDir
if (-not (Test-Path $TargetDir)) {
  New-Item -ItemType Directory -Path $TargetDir -Force | Out-Null
}
Write-Host "[1/6] 目标目录: $TargetDir" -ForegroundColor Gray

Write-Host "[2/6] 正在获取最新版本清单 ($ManifestUrl)..." -ForegroundColor Gray
$manifest = Invoke-RestMethod -Uri $ManifestUrl -Headers @{ 'Cache-Control' = 'no-cache' } -TimeoutSec 20
$ver = [string]$manifest.version
$pkg = $manifest.updatePackage
if (-not $ver -or -not $pkg -or -not $pkg.url -or -not $pkg.sha256) {
  throw 'manifest.json 缺少必要的版本、下载地址或 SHA-256 校验值。'
}

$baseUri = [System.Uri]$ManifestUrl
$dlUri = [System.Uri]::new($baseUri, [string]$pkg.url)
$expectedSha = ([string]$pkg.sha256).ToUpperInvariant()

$stage = Join-Path $env:TEMP ("t3-loom-upd-" + [guid]::NewGuid().ToString('N').Substring(0,8))
New-Item -ItemType Directory -Path $stage -Force | Out-Null

try {
  $tarPath = Join-Path $stage 'update.tar.gz'
  Write-Host "[3/6] 正在下载 T3 Loom v$ver 更新包..." -ForegroundColor Gray
  Invoke-WebRequest -Uri $dlUri.AbsoluteUri -OutFile $tarPath -UseBasicParsing -TimeoutSec 60

  $actualSha = (Get-FileHash -Path $tarPath -Algorithm SHA256).Hash.ToUpperInvariant()
  if ($actualSha -ne $expectedSha) {
    throw "SHA-256 校验失败！期望 $expectedSha，实际 $actualSha。已中止且未改动任何文件。"
  }
  Write-Host "      SHA-256 校验通过: $($actualSha.Substring(0,16))..." -ForegroundColor Green

  Write-Host '[4/6] 正在检查并停止运行中的 T3 Loom UI 后台服务...' -ForegroundColor Gray
  $uiProcs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
    $_.CommandLine -and $_.CommandLine -like '*t3-sync-ui-server.mjs*'
  }
  foreach ($p in $uiProcs) {
    Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
  }
  if ($uiProcs) { Start-Sleep -Milliseconds 500 }

  $extractDir = Join-Path $stage 'extracted'
  New-Item -ItemType Directory -Path $extractDir -Force | Out-Null
  & tar.exe -xzf $tarPath -C $extractDir
  if ($LASTEXITCODE -ne 0) { throw "tar.exe 解压失败（退出码 $LASTEXITCODE）" }

  # Strict allowlist verification before touching TargetDir
  $extractedItems = Get-ChildItem -Path $extractDir -Recurse -File
  if ($extractedItems.Count -eq 0) { throw '更新包为空！' }
  foreach ($item in $extractedItems) {
    $rel = $item.FullName.Substring($extractDir.Length).TrimStart('\\', '/').Replace('\\', '/')
    if ($rel.Contains('/') -or ($AllowedFiles -notcontains $rel)) {
      throw "安全拦截：更新包包含非白名单文件 '$rel'，已中止更新！"
    }
  }

  Write-Host '[5/6] 正在备份旧版程序文件（你的偏好设定、rclone.conf 与密钥原封不动）...' -ForegroundColor Gray
  $stamp = (Get-Date -Format 'yyyyMMdd-HHmmss')
  $bakDir = Join-Path (Join-Path $TargetDir '_update-backups') $stamp
  New-Item -ItemType Directory -Path $bakDir -Force | Out-Null
  foreach ($item in $extractedItems) {
    $curFile = Join-Path $TargetDir $item.Name
    if (Test-Path $curFile) {
      Copy-Item -Path $curFile -Destination (Join-Path $bakDir $item.Name) -Force
    }
  }

  Write-Host "[6/6] 正在写入 $($extractedItems.Count) 个新版程序文件并清理旧版冗余程序..." -ForegroundColor Gray
  foreach ($item in $extractedItems) {
    Copy-Item -Path $item.FullName -Destination (Join-Path $TargetDir $item.Name) -Force
  }
  $cleaned = @()
  $hasPrefs = Test-Path (Join-Path $TargetDir 't3-sync-ui-prefs.json')
  foreach ($oldName in $ObsoleteFiles) {
    if ($oldName -eq 't3-gdrive-config.ps1' -and -not $hasPrefs) { continue }
    $oldPath = Join-Path $TargetDir $oldName
    if (Test-Path $oldPath) {
      Remove-Item -Path $oldPath -Force -ErrorAction SilentlyContinue
      $cleaned += $oldName
    }
  }
  if ($cleaned.Count -gt 0) {
    Write-Host "      已自动清理 $($cleaned.Count) 个旧版冗余程序文件: $($cleaned -join ', ')" -ForegroundColor DarkGray
  }

  Write-Host ''
  Write-Host "更新完成！T3 Loom 已升级至 v$ver" -ForegroundColor Green
  Write-Host "旧程序备份: $bakDir" -ForegroundColor DarkGray
  Write-Host '你的 t3-sync-ui-prefs.json、rclone.conf、密钥与本地数据库均 100% 保留。' -ForegroundColor Green

  if (-not $NonInteractive) {
    Write-Host ''
    $launch = Read-Host '现在启动 T3 Loom 桌面窗口吗？(Y/n)'
    if ([string]::IsNullOrWhiteSpace($launch) -or $launch -match '^[Yy]') {
      $launcher = Join-Path $TargetDir 'T3-Loom.bat'
      if (-not (Test-Path $launcher)) { $launcher = Join-Path $TargetDir 'T3-Sync-UI.bat' }
      Start-Process -FilePath 'cmd.exe' -ArgumentList '/c', ('"' + $launcher + '"') -WorkingDirectory $TargetDir
    }
  }
} finally {
  if (Test-Path $stage) { Remove-Item -Path $stage -Recurse -Force -ErrorAction SilentlyContinue }
}
`;
}

function buildUpdaterBatContent(ps1ScriptContent) {
  // Embed UTF-8 (with BOM) PowerShell script as Base64 comments so cmd.exe codepage never mangles Chinese
  const b64 = Buffer.from("\uFEFF" + ps1ScriptContent, "utf8").toString("base64");
  const lines = [];
  for (let i = 0; i < b64.length; i += 100) {
    lines.push(b64.slice(i, i + 100));
  }
  const batLines = [
    "@echo off",
    "setlocal EnableExtensions",
    "chcp 65001 >nul 2>nul",
    "title T3 Loom One-Click Updater",
    "",
    'set "PS1FILE=%TEMP%\\t3-loom-updater-%RANDOM%.ps1"',
    'set "BATSELF=%~f0"',
    "",
    `powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "$self = [IO.File]::ReadAllText($env:BATSELF); $beg = '-----BEGIN_' + 'T3_LOOM_UPDATER_B64-----'; $end = '-----END_' + 'T3_LOOM_UPDATER_B64-----'; $i = $self.IndexOf($beg); $j = $self.IndexOf($end); if ($i -lt 0 -or $j -le $i) { throw 'Corrupted updater payload' }; $b64 = ($self.Substring($i + $beg.Length, $j - $i - $beg.Length) -replace '[^A-Za-z0-9+/=]', ''); [IO.File]::WriteAllBytes($env:PS1FILE, [Convert]::FromBase64String($b64))"`,
    "",
    "if errorlevel 1 (",
    "  echo [ERROR] Failed to decode updater script.",
    '  if not "%T3_LOOM_NONINTERACTIVE%"=="1" pause',
    "  exit /b 1",
    ")",
    "",
    'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%PS1FILE%"',
    'set "RC=%ERRORLEVEL%"',
    'del /f /q "%PS1FILE%" >nul 2>nul',
    "",
    'if not "%RC%"=="0" (',
    "  echo.",
    "  echo [ERROR] Update failed with exit code %RC%.",
    '  if not "%T3_LOOM_NONINTERACTIVE%"=="1" pause',
    "  exit /b %RC%",
    ")",
    "",
    "exit /b 0",
    "",
    ":: -----BEGIN_T3_LOOM_UPDATER_B64-----",
    ...lines.map((l) => `:: ${l}`),
    ":: -----END_T3_LOOM_UPDATER_B64-----",
    "",
  ];
  return batLines.join("\r\n");
}

function buildZipViaPowerShell(files, outZipPath) {
  const tmpDir = path.join(SITE_OUT_DIR, "_zip-stage-" + crypto.randomBytes(4).toString("hex"));
  const innerDir = path.join(tmpDir, "t3-loom");
  fs.mkdirSync(innerDir, { recursive: true });
  try {
    for (const f of files) {
      fs.copyFileSync(path.join(APP_DIR, f), path.join(innerDir, f));
    }
    if (fs.existsSync(outZipPath)) fs.rmSync(outZipPath, { force: true });
    const r = spawnSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-Command",
        `Compress-Archive -Path '${innerDir.replace(/'/g, "''")}' -DestinationPath '${outZipPath.replace(/'/g, "''")}' -CompressionLevel Optimal -Force`,
      ],
      { encoding: "utf8", windowsHide: true }
    );
    if (r.status !== 0) {
      throw new Error(`Compress-Archive failed: ${r.stderr || r.stdout}`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function main() {
  const args = process.argv.slice(2);
  const shouldDeploy = args.includes("--deploy");
  const bumpArg = args.find((a) => a.startsWith("--bump="));

  assertCleanAppDir();

  const versionInfo = JSON.parse(fs.readFileSync(VERSION_PATH, "utf8"));
  if (bumpArg) {
    const nextVer = bumpArg.slice(7).trim();
    if (!/^\d+\.\d+\.\d+$/.test(nextVer)) throw new Error(`Invalid semver: ${nextVer}`);
    versionInfo.version = nextVer;
    versionInfo.releaseDate = new Date().toISOString().slice(0, 10);
    fs.writeFileSync(VERSION_PATH, JSON.stringify(versionInfo, null, 2) + "\n", "utf8");
    console.log(`Bumped app/version.json to v${nextVer}`);
  }

  const ver = versionInfo.version;
  fs.mkdirSync(RELEASES_DIR, { recursive: true });

  // 1. Pack allowlisted update .tar.gz
  const tarItems = UPDATE_ALLOWLIST.map((relPath) => {
    const full = path.join(APP_DIR, relPath);
    const st = fs.statSync(full);
    return {
      relPath,
      data: fs.readFileSync(full),
      mtimeSec: Math.floor(st.mtimeMs / 1000),
    };
  });
  const updateTarName = `t3-loom-v${ver}-update.tar.gz`;
  const updateTarPath = path.join(RELEASES_DIR, updateTarName);
  const tarGzBuf = createTarGzBuffer(tarItems);
  fs.writeFileSync(updateTarPath, tarGzBuf);
  const updateTarSha = sha256Buffer(tarGzBuf);

  // 2. Pack full fresh-install .zip
  const fullZipName = `t3-loom-v${ver}-full.zip`;
  const fullZipPath = path.join(RELEASES_DIR, fullZipName);
  buildZipViaPowerShell(FULL_PACKAGE_FILES, fullZipPath);
  const fullZipBuf = fs.readFileSync(fullZipPath);
  const fullZipSha = sha256Buffer(fullZipBuf);

  // 3. Generate update.ps1 and standalone Update-T3-Loom.bat
  const ps1Content = buildUpdatePs1Content(versionInfo.updateUrl, UPDATE_ALLOWLIST);
  const ps1Path = path.join(SITE_OUT_DIR, "update.ps1");
  fs.writeFileSync(ps1Path, "\uFEFF" + ps1Content, "utf8");

  const batContent = buildUpdaterBatContent(ps1Content);
  const batPath = path.join(SITE_OUT_DIR, "Update-T3-Loom.bat");
  fs.writeFileSync(batPath, batContent, "utf8");
  const batBuf = fs.readFileSync(batPath);
  const batSha = sha256Buffer(batBuf);

  // 4. Maintain release history
  let history = [];
  if (fs.existsSync(HISTORY_PATH)) {
    try { history = JSON.parse(fs.readFileSync(HISTORY_PATH, "utf8")); } catch {}
  }
  const existingIdx = history.findIndex((h) => h.version === ver);
  const histEntry = {
    version: ver,
    releaseDate: versionInfo.releaseDate,
    changelog: versionInfo.changelog || [],
    changelogEn: versionInfo.changelogEn || [],
  };
  if (existingIdx >= 0) history[existingIdx] = histEntry;
  else history.unshift(histEntry);
  fs.writeFileSync(HISTORY_PATH, JSON.stringify(history, null, 2) + "\n", "utf8");

  // 5. Write site/manifest.json
  const manifest = {
    name: versionInfo.name,
    slug: versionInfo.slug,
    version: ver,
    releaseDate: versionInfo.releaseDate,
    websiteUrl: versionInfo.websiteUrl,
    repoUrl: versionInfo.repoUrl,
    changelog: versionInfo.changelog || [],
    changelogEn: versionInfo.changelogEn || [],
    updatePackage: {
      filename: updateTarName,
      url: `./releases/${updateTarName}`,
      sha256: updateTarSha,
      sizeBytes: tarGzBuf.length,
      files: UPDATE_ALLOWLIST,
    },
    fullPackage: {
      filename: fullZipName,
      url: `./releases/${fullZipName}`,
      sha256: fullZipSha,
      sizeBytes: fullZipBuf.length,
    },
    updaterScript: {
      filename: "Update-T3-Loom.bat",
      url: "./Update-T3-Loom.bat",
      sha256: batSha,
      sizeBytes: batBuf.length,
    },
    history,
  };
  fs.writeFileSync(path.join(SITE_OUT_DIR, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");

  // 6. Copy static site HTML + Cloudflare Pages _headers (no-cache on manifest & updaters)
  fs.copyFileSync(path.join(SITE_SRC_DIR, "index.html"), path.join(SITE_OUT_DIR, "index.html"));
  fs.writeFileSync(
    path.join(SITE_OUT_DIR, "_headers"),
    `/manifest.json\n  Cache-Control: no-cache, must-revalidate\n\n/Update-T3-Loom.bat\n  Cache-Control: no-cache, must-revalidate\n  Content-Type: application/octet-stream\n\n/update.ps1\n  Cache-Control: no-cache, must-revalidate\n  Content-Type: text/plain; charset=utf-8\n`,
    "utf8"
  );

  console.log(`✅ Built T3 Loom v${ver} release site into ${SITE_OUT_DIR}`);
  console.log(`   - Update TAR.GZ : ${updateTarName} (${(tarGzBuf.length / 1024).toFixed(1)} KB, SHA256=${updateTarSha.slice(0, 16)}...)`);
  console.log(`   - Full ZIP      : ${fullZipName} (${(fullZipBuf.length / 1024).toFixed(1)} KB, SHA256=${fullZipSha.slice(0, 16)}...)`);
  console.log(`   - One-Click BAT : Update-T3-Loom.bat (${(batBuf.length / 1024).toFixed(1)} KB)`);

  if (shouldDeploy) {
    console.log("🚀 Deploying site/ to Cloudflare Pages project 't3-loom'...");
    const env = { ...process.env, WRANGLER_HIDE_BANNER: "true" };
    const r = spawnSync("cmd.exe", ["/c", "npx wrangler pages deploy site --project-name t3-loom --branch main"], {
      cwd: REPO_ROOT,
      stdio: "inherit",
      env,
    });
    if (r.status !== 0) {
      throw new Error(`wrangler pages deploy failed with exit code ${r.status}`);
    }
    console.log("🎉 Deployed successfully to https://t3-loom.pages.dev");
  }
}

main();
