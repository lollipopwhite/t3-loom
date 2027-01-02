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
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const USER_PROFILE = process.env.USERPROFILE || os.homedir();
const APPDATA = process.env.APPDATA || path.join(USER_PROFILE, "AppData", "Roaming");
const LOCAL_APPDATA = process.env.LOCALAPPDATA || path.join(USER_PROFILE, "AppData", "Local");
const T3_ROOT = path.join(USER_PROFILE, ".t3");

// ===========================================================================
// Embedded Multi-Backend Storage Layer
// ===========================================================================
// T3 Sync Multi-Backend Storage Abstraction (Zero External Dependencies)
// Backends:
//   1. "local-folder" : Pure Node.js fs incremental sync (OneDrive / Dropbox / Syncthing / iCloud / NAS / USB)
//   2. "s3"           : Pure Node.js AWS SigV4 + fetch (Cloudflare R2 / AWS S3 / Backblaze B2 / MinIO)
//   3. "gdrive"       : rclone-backed Google Drive (100% backwards-compatible with existing setups)


export const S3_SECRETS_PATH = path.join(T3_ROOT, "sync-secrets.json");

// ---------------------------------------------------------------------------
// S3 Secret Management (Stored strictly outside app folder in ~/.t3/sync-secrets.json)
// ---------------------------------------------------------------------------

export function readS3Secrets() {
  if (!fs.existsSync(S3_SECRETS_PATH)) {
    return { accessKeyId: "", secretAccessKey: "" };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(S3_SECRETS_PATH, "utf8"));
    return {
      accessKeyId: typeof parsed.accessKeyId === "string" ? parsed.accessKeyId.trim() : "",
      secretAccessKey: typeof parsed.secretAccessKey === "string" ? parsed.secretAccessKey.trim() : "",
    };
  } catch {
    return { accessKeyId: "", secretAccessKey: "" };
  }
}

export function writeS3Secrets({ accessKeyId, secretAccessKey }) {
  const cur = readS3Secrets();
  const next = {
    accessKeyId: accessKeyId !== undefined ? String(accessKeyId).trim() : cur.accessKeyId,
    secretAccessKey: secretAccessKey !== undefined ? String(secretAccessKey).trim() : cur.secretAccessKey,
  };
  fs.mkdirSync(path.dirname(S3_SECRETS_PATH), { recursive: true });
  fs.writeFileSync(S3_SECRETS_PATH, JSON.stringify(next, null, 2), "utf8");
  return getMaskedS3Secrets(next);
}

export function getMaskedS3Secrets(secrets = readS3Secrets()) {
  const mask = (s) => {
    if (!s) return "";
    if (s.length <= 6) return "•".repeat(s.length);
    return `${s.slice(0, 4)}••••${s.slice(-4)}`;
  };
  return {
    hasAccessKeyId: !!secrets.accessKeyId,
    hasSecretAccessKey: !!secrets.secretAccessKey,
    accessKeyIdMasked: mask(secrets.accessKeyId),
    secretAccessKeyMasked: mask(secrets.secretAccessKey),
    secretsPath: S3_SECRETS_PATH,
  };
}

export function suggestDefaultLocalSyncDir() {
  const candidates = [
    process.env.OneDriveCommercial,
    process.env.OneDriveConsumer,
    process.env.OneDrive,
    path.join(USER_PROFILE, "OneDrive"),
    path.join(USER_PROFILE, "Dropbox"),
    path.join(USER_PROFILE, "iCloudDrive"),
  ].filter(Boolean);
  for (const base of candidates) {
    if (fs.existsSync(base)) {
      return path.join(base, "T3-Code-Sync");
    }
  }
  return path.join(USER_PROFILE, "T3-Code-Sync");
}

// ---------------------------------------------------------------------------
// Shared Filter / Glob Matcher (Full Parity across Local Folder, S3, and rclone)
// ---------------------------------------------------------------------------

export function parseSizeLimitBytes(spec) {
  if (spec == null) return Infinity;
  const s = String(spec).trim().toLowerCase();
  if (!s || s === "unlimited" || s === "0") return Infinity;
  const m = s.match(/^(\d+(?:\.\d+)?)\s*([kmgt])?i?b?$/i);
  if (!m) return Infinity;
  const num = Number(m[1]);
  const unit = (m[2] || "").toLowerCase();
  const mult = unit === "k" ? 1024
    : unit === "m" ? 1024 * 1024
    : unit === "g" ? 1024 * 1024 * 1024
    : unit === "t" ? 1024 * 1024 * 1024 * 1024
    : 1;
  return Math.floor(num * mult);
}

function globToRegExp(glob) {
  let pat = String(glob || "").trim().replace(/\\/g, "/");
  if (!pat) return null;
  const isAnchored = pat.startsWith("/");
  if (isAnchored) pat = pat.slice(1);
  const isDirOnly = pat.endsWith("/");
  if (isDirOnly) pat = pat + "**";

  let re = "";
  for (let i = 0; i < pat.length; i++) {
    const ch = pat[i];
    if (ch === "*") {
      if (pat[i + 1] === "*") {
        if (pat[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else if (".+^$()|[]{}".includes(ch)) {
      re += "\\" + ch;
    } else {
      re += ch;
    }
  }

  const prefix = isAnchored ? "^" : "(?:^|/)";
  return new RegExp(`${prefix}${re}$`, "i");
}

function extractStaticPrefix(pattern) {
  let p = String(pattern || "").trim().replace(/\\/g, "/");
  if (p.startsWith("/")) p = p.slice(1);
  const parts = p.split("/");
  const staticParts = [];
  for (const part of parts) {
    if (part.includes("*") || part.includes("?") || part.includes("[")) break;
    staticParts.push(part.toLowerCase());
  }
  return staticParts.join("/");
}

export function compileFilter(filter = {}) {
  const rawRules = Array.isArray(filter.rules) ? filter.rules : [];
  const compiledRules = [];
  for (const r of rawRules) {
    if (!r || !r.pattern) continue;
    const action = r.action === "include" ? "include" : "exclude";
    const norm = String(r.pattern).trim().replace(/\\/g, "/");
    const fileRe = globToRegExp(norm);
    if (!fileRe) continue;
    let dirRe = null;
    if (norm.endsWith("/**")) dirRe = globToRegExp(norm.slice(0, -3));
    else if (norm.endsWith("/")) dirRe = globToRegExp(norm.slice(0, -1));
    compiledRules.push({
      action,
      pattern: norm,
      isAnchored: norm.startsWith("/"),
      fileRe,
      dirRe,
      staticPrefix: extractStaticPrefix(norm),
    });
  }

  const maxBytes = filter.maxSizeSpec
    ? parseSizeLimitBytes(filter.maxSizeSpec)
    : (Number.isFinite(filter.maxBytes) ? filter.maxBytes : Infinity);

  const includeFiles = Array.isArray(filter.includeFiles) && filter.includeFiles.length > 0
    ? new Set(filter.includeFiles.map((f) => String(f).replace(/\\/g, "/").toLowerCase()))
    : null;

  function prefixCouldMatch(candidateLower, staticPrefix) {
    return (
      staticPrefix === candidateLower ||
      staticPrefix.startsWith(candidateLower + "/") ||
      candidateLower.startsWith(staticPrefix + "/")
    );
  }

  function canAnyPriorIncludeMatchUnderDir(dirRelLower, upToIndex) {
    const segs = dirRelLower.split("/");
    for (let i = 0; i < upToIndex; i++) {
      const rule = compiledRules[i];
      if (rule.action !== "include") continue;
      if (!rule.staticPrefix) return true; // wildcard include could match anything
      if (rule.isAnchored) {
        if (prefixCouldMatch(dirRelLower, rule.staticPrefix)) return true;
      } else {
        for (let s = 0; s < segs.length; s++) {
          const suffix = segs.slice(s).join("/");
          if (prefixCouldMatch(suffix, rule.staticPrefix)) return true;
        }
      }
    }
    return false;
  }

  return {
    rawRules,
    maxBytes,
    maxSizeSpec: filter.maxSizeSpec || "",
    includeFiles,
    shouldSkipDir(dirRel) {
      const norm = String(dirRel || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
      if (!norm) return false;
      const lower = norm.toLowerCase();
      for (let i = 0; i < compiledRules.length; i++) {
        const r = compiledRules[i];
        const matched = (r.dirRe && r.dirRe.test(norm)) || r.fileRe.test(norm + "/");
        if (!matched) continue;
        if (r.action === "include") return false;
        // Exclude matched: only prune early if no earlier include rule can match inside this dir
        return !canAnyPriorIncludeMatchUnderDir(lower, i);
      }
      return false;
    },
    shouldIncludeFile(relPath, sizeBytes = 0) {
      const norm = String(relPath || "").replace(/\\/g, "/").replace(/^\/+/, "");
      if (!norm) return false;
      if (includeFiles) {
        return includeFiles.has(norm.toLowerCase());
      }
      if (sizeBytes > maxBytes) return false;
      for (const r of compiledRules) {
        if (r.fileRe.test(norm)) {
          return r.action === "include";
        }
      }
      return true;
    },
  };
}

function normalizeRelPath(relPath) {
  const s = String(relPath || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!s) return "";
  for (const seg of s.split("/")) {
    if (seg === "..") throw new Error(`Invalid relative remote path (contains '..'): ${relPath}`);
  }
  return s;
}

function walkLocalDir(rootDir, compiledFilter) {
  const files = new Map();
  if (!rootDir || !fs.existsSync(rootDir)) return files;

  const walk = (absDir, relPrefix) => {
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const de of entries) {
      const full = path.join(absDir, de.name);
      let lst;
      try {
        lst = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) continue;
      const rel = relPrefix ? `${relPrefix}/${de.name}` : de.name;
      if (lst.isDirectory()) {
        if (compiledFilter.shouldSkipDir(rel)) continue;
        walk(full, rel);
      } else if (lst.isFile()) {
        if (!compiledFilter.shouldIncludeFile(rel, lst.size)) continue;
        files.set(rel, {
          relPath: rel,
          fullPath: full,
          size: lst.size,
          mtimeSec: Math.max(0, Math.floor(lst.mtimeMs / 1000)),
        });
      }
    }
  };

  walk(rootDir, "");
  return files;
}

function pruneEmptyDirs(dirPath, stopAtRoot) {
  if (!fs.existsSync(dirPath)) return;
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    for (const e of entries) {
      if (e.isDirectory()) {
        pruneEmptyDirs(path.join(dirPath, e.name), stopAtRoot);
      }
    }
    if (path.resolve(dirPath) !== path.resolve(stopAtRoot)) {
      if (fs.readdirSync(dirPath).length === 0) {
        fs.rmdirSync(dirPath);
      }
    }
  } catch {}
}

function atomicCopyFile(srcPath, dstPath, mtimeSec = null) {
  fs.mkdirSync(path.dirname(dstPath), { recursive: true });
  const tmpPath = `${dstPath}.t3tmp-${crypto.randomBytes(4).toString("hex")}`;
  try {
    fs.copyFileSync(srcPath, tmpPath);
    if (mtimeSec != null && Number.isFinite(mtimeSec)) {
      try { fs.utimesSync(tmpPath, mtimeSec, mtimeSec); } catch {}
    } else {
      try {
        const st = fs.statSync(srcPath);
        fs.utimesSync(tmpPath, st.atime, st.mtime);
      } catch {}
    }
    fs.renameSync(tmpPath, dstPath);
  } catch (err) {
    try { if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true }); } catch {}
    throw err;
  }
}

async function runPool(items, concurrency, worker) {
  const limit = Math.max(1, Math.min(concurrency || 6, items.length || 1));
  let idx = 0;
  const runners = [];
  for (let i = 0; i < limit; i++) {
    runners.push((async () => {
      while (idx < items.length) {
        const cur = idx++;
        await worker(items[cur], cur);
      }
    })());
  }
  await Promise.all(runners);
}

// ---------------------------------------------------------------------------
// Backend 1: Local Sync Folder (OneDrive / Dropbox / Syncthing / iCloud / NAS / USB)
// ---------------------------------------------------------------------------

function createLocalFolderBackend(cfg, { log = () => {} } = {}) {
  const rootDir = path.resolve(String(cfg.localSyncDir || suggestDefaultLocalSyncDir()).trim());

  const resolveRemote = (relPath) => {
    const norm = normalizeRelPath(relPath);
    if (!norm) return rootDir;
    const full = path.resolve(rootDir, ...norm.split("/"));
    if (full !== rootDir && !full.startsWith(rootDir + path.sep)) {
      throw new Error(`Path escapes local sync root: ${relPath}`);
    }
    return full;
  };

  function syncDirsLocal(srcRoot, dstRoot, opts = {}) {
    const mirror = !!opts.mirror;
    const updateOnly = !!opts.updateOnly;
    const compiled = compileFilter(opts.filter || {});
    const srcFiles = walkLocalDir(srcRoot, compiled);
    fs.mkdirSync(dstRoot, { recursive: true });
    const dstFiles = walkLocalDir(dstRoot, compiled);

    let copied = 0;
    let skipped = 0;
    let deleted = 0;

    for (const [rel, sf] of srcFiles.entries()) {
      const df = dstFiles.get(rel);
      if (df) {
        if (updateOnly) {
          if (sf.mtimeSec <= df.mtimeSec) {
            skipped += 1;
            continue;
          }
        } else if (sf.size === df.size && sf.mtimeSec === df.mtimeSec) {
          skipped += 1;
          continue;
        }
      }
      const dstPath = path.join(dstRoot, ...rel.split("/"));
      atomicCopyFile(sf.fullPath, dstPath, sf.mtimeSec);
      copied += 1;
    }

    if (mirror) {
      for (const [rel, df] of dstFiles.entries()) {
        if (!srcFiles.has(rel)) {
          try {
            fs.rmSync(df.fullPath, { force: true });
            deleted += 1;
          } catch {}
        }
      }
      if (deleted > 0) pruneEmptyDirs(dstRoot, dstRoot);
    }

    return { copied, skipped, deleted };
  }

  return {
    type: "local-folder",
    label: "本地同步文件夹",
    requiresRclone: false,
    displayTarget: rootDir,

    async testConnection() {
      if (!cfg.localSyncDir || !String(cfg.localSyncDir).trim()) {
        return { ok: false, error: "尚未配置本地同步目录路径。" };
      }
      try {
        if (fs.existsSync(rootDir)) {
          const st = fs.statSync(rootDir);
          if (!st.isDirectory()) return { ok: false, error: "目标路径不是文件夹。" };
          fs.accessSync(rootDir, fs.constants.R_OK | fs.constants.W_OK);
          return { ok: true, detail: rootDir };
        }
        // Check nearest existing ancestor is writable
        let cur = path.dirname(rootDir);
        while (cur && cur !== path.dirname(cur) && !fs.existsSync(cur)) {
          cur = path.dirname(cur);
        }
        if (!cur || !fs.existsSync(cur)) {
          return { ok: false, error: `磁盘或父目录不存在：${rootDir}` };
        }
        fs.accessSync(cur, fs.constants.W_OK);
        return { ok: true, detail: `${rootDir}（首次同步将自动创建）` };
      } catch (err) {
        return { ok: false, error: err.message || String(err) };
      }
    },

    async pathExists(relPath) {
      return fs.existsSync(resolveRemote(relPath));
    },

    async listDirs(relPath) {
      const target = resolveRemote(relPath);
      if (!fs.existsSync(target)) return [];
      try {
        return fs.readdirSync(target, { withFileTypes: true })
          .filter((e) => e.isDirectory())
          .map((e) => e.name);
      } catch {
        return [];
      }
    },

    async downloadFile(relPath, localDest, opts = {}) {
      const src = resolveRemote(relPath);
      if (!fs.existsSync(src)) {
        if (opts.optional) return false;
        throw new Error(`本地同步目录中缺少文件：${relPath}`);
      }
      atomicCopyFile(src, localDest);
      return true;
    },

    async uploadFile(localSrc, relPath) {
      const dst = resolveRemote(relPath);
      atomicCopyFile(localSrc, dst);
      return true;
    },

    async deleteFile(relPath) {
      const target = resolveRemote(relPath);
      if (fs.existsSync(target)) fs.rmSync(target, { force: true });
      return true;
    },

    async syncDirToRemote(localDir, relPath, opts = {}) {
      const dst = resolveRemote(relPath);
      const res = syncDirsLocal(localDir, dst, { ...opts, mirror: true, updateOnly: false });
      if (!opts.quiet && (res.copied > 0 || res.deleted > 0)) {
        log(`  📁 本地目录同步 [${relPath}]: 更新 ${res.copied}、跳过一致 ${res.skipped}${res.deleted ? `、清理 ${res.deleted}` : ""}`, "");
      }
      return res;
    },

    async syncDirFromRemote(relPath, localDir, opts = {}) {
      const src = resolveRemote(relPath);
      if (!fs.existsSync(src)) return { copied: 0, skipped: 0, deleted: 0 };
      const res = syncDirsLocal(src, localDir, { ...opts, mirror: true, updateOnly: false });
      if (!opts.quiet && (res.copied > 0 || res.deleted > 0)) {
        log(`  📁 本地目录还原 [${relPath}]: 更新 ${res.copied}、跳过一致 ${res.skipped}${res.deleted ? `、清理 ${res.deleted}` : ""}`, "");
      }
      return res;
    },

    async copyDirToRemote(localDir, relPath, opts = {}) {
      const dst = resolveRemote(relPath);
      return syncDirsLocal(localDir, dst, { ...opts, mirror: false });
    },

    async copyDirFromRemote(relPath, localDir, opts = {}) {
      const src = resolveRemote(relPath);
      if (!fs.existsSync(src)) return { copied: 0, skipped: 0, deleted: 0 };
      return syncDirsLocal(src, localDir, { ...opts, mirror: false });
    },
  };
}

// ---------------------------------------------------------------------------
// Backend 2: Pure Node.js AWS Signature V4 S3 / Cloudflare R2 Client
// ---------------------------------------------------------------------------

function encodeS3UriSegment(seg) {
  return encodeURIComponent(seg).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}

function encodeS3Path(key) {
  return String(key || "").split("/").map(encodeS3UriSegment).join("/");
}

function sha256Hex(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function hmacSha256(key, data) {
  return crypto.createHmac("sha256", key).update(data, "utf8").digest();
}

function unescapeXml(s) {
  return String(s || "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function parseListObjectsV2Xml(xml) {
  const contents = [];
  for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
    const block = m[1];
    const keyM = block.match(/<Key>([\s\S]*?)<\/Key>/);
    if (!keyM) continue;
    const sizeM = block.match(/<Size>(\d+)<\/Size>/);
    const lmM = block.match(/<LastModified>([\s\S]*?)<\/LastModified>/);
    const etagM = block.match(/<ETag>([\s\S]*?)<\/ETag>/);
    const key = unescapeXml(keyM[1]);
    const size = sizeM ? Number(sizeM[1]) : 0;
    const lastModMs = lmM ? Date.parse(unescapeXml(lmM[1])) : 0;
    const etag = etagM ? unescapeXml(etagM[1]).replace(/^"|"$/g, "") : "";
    contents.push({
      key,
      size,
      mtimeSec: Number.isFinite(lastModMs) && lastModMs > 0 ? Math.floor(lastModMs / 1000) : 0,
      etag,
    });
  }

  const commonPrefixes = [];
  for (const m of xml.matchAll(/<CommonPrefixes>[\s\S]*?<Prefix>([\s\S]*?)<\/Prefix>[\s\S]*?<\/CommonPrefixes>/g)) {
    commonPrefixes.push(unescapeXml(m[1]));
  }

  const truncM = xml.match(/<IsTruncated>(true|false)<\/IsTruncated>/i);
  const nextM = xml.match(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/);
  return {
    contents,
    commonPrefixes,
    isTruncated: !!(truncM && truncM[1].toLowerCase() === "true"),
    nextContinuationToken: nextM ? unescapeXml(nextM[1]) : null,
  };
}

export function signAwsV4Request({
  method,
  url,
  region,
  service = "s3",
  accessKeyId,
  secretAccessKey,
  headers = {},
  body = Buffer.alloc(0),
  now = new Date(),
}) {
  const parsedUrl = new URL(url);
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = sha256Hex(body);

  const normalizedHeaders = {
    host: parsedUrl.host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
  };
  for (const [k, v] of Object.entries(headers)) {
    if (v !== undefined && v !== null) {
      normalizedHeaders[k.toLowerCase()] = String(v).trim();
    }
  }

  const sortedHeaderKeys = Object.keys(normalizedHeaders).sort();
  const canonicalHeaders = sortedHeaderKeys.map((k) => `${k}:${normalizedHeaders[k]}\n`).join("");
  const signedHeaders = sortedHeaderKeys.join(";");

  const queryEntries = [];
  for (const [k, v] of parsedUrl.searchParams.entries()) {
    queryEntries.push([encodeS3UriSegment(k), encodeS3UriSegment(v)]);
  }
  queryEntries.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : (a[0] < b[0] ? -1 : 1)));
  const canonicalQuery = queryEntries.map(([k, v]) => `${k}=${v}`).join("&");

  // parsedUrl.pathname is already percent-encoded for S3 paths we construct
  const canonicalUri = parsedUrl.pathname || "/";
  const canonicalRequest = [
    method.toUpperCase(),
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(Buffer.from(canonicalRequest, "utf8")),
  ].join("\n");

  const kDate = hmacSha256("AWS4" + secretAccessKey, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  const kSigning = hmacSha256(kService, "aws4_request");
  const signature = crypto.createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");

  const authHeader = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  const outHeaders = {};
  for (const k of sortedHeaderKeys) {
    if (k === "host") continue;
    outHeaders[k] = normalizedHeaders[k];
  }
  outHeaders.authorization = authHeader;
  return outHeaders;
}

function createS3Backend(cfg, { log = () => {}, secretsOverride = null } = {}) {
  const endpointRaw = String(cfg.s3Endpoint || "").trim().replace(/\/+$/, "");
  const bucket = String(cfg.s3Bucket || "").trim();
  const region = String(cfg.s3Region || "auto").trim() || "auto";
  const prefix = normalizeRelPath(cfg.s3Prefix || cfg.remoteFolder || "T3-Code-Sync");
  const concurrency = Math.max(1, Math.min(12, Number(cfg.rcloneTransfers) || 8));

  const getCreds = () => secretsOverride || readS3Secrets();

  const keyFor = (relPath) => {
    const norm = normalizeRelPath(relPath);
    if (!prefix) return norm;
    return norm ? `${prefix}/${norm}` : prefix;
  };

  const buildUrl = (key = "", query = {}) => {
    if (!endpointRaw || !bucket) throw new Error("请先在设定页填写 S3 / R2 Endpoint 和 Bucket 名称。");
    const basePath = key ? `/${encodeS3UriSegment(bucket)}/${encodeS3Path(key)}` : `/${encodeS3UriSegment(bucket)}`;
    const u = new URL(endpointRaw + basePath);
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null) u.searchParams.set(k, String(v));
    }
    return u.toString();
  };

  async function s3Request(method, key, { query = {}, headers = {}, body = Buffer.alloc(0), timeoutMs = 45000 } = {}) {
    const creds = getCreds();
    if (!creds.accessKeyId || !creds.secretAccessKey) {
      throw new Error("尚未配置 S3 / R2 Access Key ID 或 Secret Access Key。");
    }
    const url = buildUrl(key, query);
    const signedHeaders = signAwsV4Request({
      method,
      url,
      region,
      service: "s3",
      accessKeyId: creds.accessKeyId,
      secretAccessKey: creds.secretAccessKey,
      headers,
      body,
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await fetch(url, {
        method,
        headers: signedHeaders,
        body: method === "GET" || method === "HEAD" || method === "DELETE" ? undefined : body,
        signal: controller.signal,
      });
      return resp;
    } finally {
      clearTimeout(timer);
    }
  }

  async function listObjectsUnder(relPrefix, { delimiter = "" } = {}) {
    const fullPrefix = keyFor(relPrefix);
    const searchPrefix = fullPrefix ? (fullPrefix.endsWith("/") ? fullPrefix : fullPrefix + "/") : "";
    const objects = [];
    const prefixes = [];
    let continuationToken = null;

    while (true) {
      const query = { "list-type": "2", prefix: searchPrefix, "max-keys": "1000" };
      if (delimiter) query.delimiter = delimiter;
      if (continuationToken) query["continuation-token"] = continuationToken;

      const resp = await s3Request("GET", "", { query });
      if (!resp.ok) {
        const txt = await resp.text().catch(() => "");
        throw new Error(`S3 ListObjectsV2 failed (${resp.status}): ${txt.slice(0, 240)}`);
      }
      const xml = await resp.text();
      const parsed = parseListObjectsV2Xml(xml);
      objects.push(...parsed.contents);
      prefixes.push(...parsed.commonPrefixes);
      if (!parsed.isTruncated || !parsed.nextContinuationToken) break;
      continuationToken = parsed.nextContinuationToken;
    }

    return { searchPrefix, objects, prefixes };
  }

  async function putLocalFileToKey(localSrc, key, mtimeSec = null) {
    const buf = fs.readFileSync(localSrc);
    const st = fs.statSync(localSrc);
    const mtime = mtimeSec != null ? Math.floor(mtimeSec) : Math.floor(st.mtimeMs / 1000);
    const resp = await s3Request("PUT", key, {
      headers: {
        "content-type": "application/octet-stream",
        "x-amz-meta-mtime": String(mtime),
      },
      body: buf,
      timeoutMs: 180000,
    });
    if (!resp.ok) {
      const txt = await resp.text().catch(() => "");
      throw new Error(`S3 PutObject failed (${resp.status}) for ${key}: ${txt.slice(0, 240)}`);
    }
    return true;
  }

  async function getKeyToLocalFile(key, localDest, { optional = false } = {}) {
    const resp = await s3Request("GET", key, { timeoutMs: 180000 });
    if (resp.status === 404) {
      if (optional) return false;
      throw new Error(`S3 对象不存在：${key}`);
    }
    if (!resp.ok) {
      const txt = await resp.text().catch(() => "");
      throw new Error(`S3 GetObject failed (${resp.status}) for ${key}: ${txt.slice(0, 240)}`);
    }
    const arrBuf = await resp.arrayBuffer();
    const buf = Buffer.from(arrBuf);
    fs.mkdirSync(path.dirname(localDest), { recursive: true });
    const tmpPath = `${localDest}.t3tmp-${crypto.randomBytes(4).toString("hex")}`;
    try {
      fs.writeFileSync(tmpPath, buf);
      const metaMtime = Number(resp.headers.get("x-amz-meta-mtime"));
      const lmHeader = resp.headers.get("last-modified");
      const mtimeSec = Number.isFinite(metaMtime) && metaMtime > 0
        ? metaMtime
        : (lmHeader ? Math.floor(Date.parse(lmHeader) / 1000) : null);
      if (mtimeSec && Number.isFinite(mtimeSec)) {
        try { fs.utimesSync(tmpPath, mtimeSec, mtimeSec); } catch {}
      }
      fs.renameSync(tmpPath, localDest);
    } catch (err) {
      try { if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true }); } catch {}
      throw err;
    }
    return true;
  }

  async function deleteKey(key) {
    const resp = await s3Request("DELETE", key);
    if (!resp.ok && resp.status !== 404) {
      const txt = await resp.text().catch(() => "");
      throw new Error(`S3 DeleteObject failed (${resp.status}) for ${key}: ${txt.slice(0, 200)}`);
    }
  }

  async function syncLocalToS3(localDir, relPath, opts = {}) {
    const mirror = !!opts.mirror;
    const updateOnly = !!opts.updateOnly;
    const compiled = compileFilter(opts.filter || {});
    const localFiles = walkLocalDir(localDir, compiled);
    const { searchPrefix, objects } = await listObjectsUnder(relPath);

    const remoteMap = new Map();
    for (const obj of objects) {
      if (!obj.key.startsWith(searchPrefix)) continue;
      const rel = obj.key.slice(searchPrefix.length);
      if (!rel || rel.endsWith("/")) continue;
      if (!compiled.shouldIncludeFile(rel, obj.size)) continue;
      remoteMap.set(rel, obj);
    }

    const toUpload = [];
    let skipped = 0;

    for (const [rel, lf] of localFiles.entries()) {
      const rf = remoteMap.get(rel);
      if (rf) {
        if (updateOnly) {
          if (lf.mtimeSec <= rf.mtimeSec) {
            skipped += 1;
            continue;
          }
        } else if (lf.size === rf.size && Math.abs(lf.mtimeSec - rf.mtimeSec) <= 2) {
          skipped += 1;
          continue;
        }
      }
      toUpload.push([rel, lf]);
    }

    await runPool(toUpload, concurrency, async ([rel, lf]) => {
      await putLocalFileToKey(lf.fullPath, searchPrefix + rel, lf.mtimeSec);
    });

    let deleted = 0;
    if (mirror) {
      const toDelete = [];
      for (const [rel, rf] of remoteMap.entries()) {
        if (!localFiles.has(rel)) toDelete.push(rf.key);
      }
      await runPool(toDelete, concurrency, async (k) => {
        await deleteKey(k);
        deleted += 1;
      });
    }

    if (!opts.quiet && (toUpload.length > 0 || deleted > 0)) {
      log(`  ☁️ S3/R2 上传 [${relPath}]: 更新 ${toUpload.length}、跳过一致 ${skipped}${deleted ? `、清理 ${deleted}` : ""}`, "");
    }
    return { copied: toUpload.length, skipped, deleted };
  }

  async function syncS3ToLocal(relPath, localDir, opts = {}) {
    const mirror = !!opts.mirror;
    const updateOnly = !!opts.updateOnly;
    const compiled = compileFilter(opts.filter || {});
    fs.mkdirSync(localDir, { recursive: true });
    const localFiles = walkLocalDir(localDir, compiled);
    const { searchPrefix, objects } = await listObjectsUnder(relPath);

    const remoteMap = new Map();
    for (const obj of objects) {
      if (!obj.key.startsWith(searchPrefix)) continue;
      const rel = obj.key.slice(searchPrefix.length);
      if (!rel || rel.endsWith("/")) continue;
      if (!compiled.shouldIncludeFile(rel, obj.size)) continue;
      remoteMap.set(rel, obj);
    }

    const toDownload = [];
    let skipped = 0;
    for (const [rel, rf] of remoteMap.entries()) {
      const lf = localFiles.get(rel);
      if (lf) {
        if (updateOnly) {
          if (rf.mtimeSec <= lf.mtimeSec) {
            skipped += 1;
            continue;
          }
        } else if (rf.size === lf.size && Math.abs(rf.mtimeSec - lf.mtimeSec) <= 2) {
          skipped += 1;
          continue;
        }
      }
      toDownload.push([rel, rf]);
    }

    await runPool(toDownload, concurrency, async ([rel, rf]) => {
      const dst = path.join(localDir, ...rel.split("/"));
      await getKeyToLocalFile(rf.key, dst);
    });

    let deleted = 0;
    if (mirror) {
      for (const [rel, lf] of localFiles.entries()) {
        if (!remoteMap.has(rel)) {
          try {
            fs.rmSync(lf.fullPath, { force: true });
            deleted += 1;
          } catch {}
        }
      }
      if (deleted > 0) pruneEmptyDirs(localDir, localDir);
    }

    if (!opts.quiet && (toDownload.length > 0 || deleted > 0)) {
      log(`  ☁️ S3/R2 下载 [${relPath}]: 更新 ${toDownload.length}、跳过一致 ${skipped}${deleted ? `、清理 ${deleted}` : ""}`, "");
    }
    return { copied: toDownload.length, skipped, deleted };
  }

  return {
    type: "s3",
    label: "Cloudflare R2 / S3",
    requiresRclone: false,
    displayTarget: bucket ? `s3://${bucket}/${prefix}` : "S3/R2（未配置）",

    async testConnection() {
      if (!endpointRaw || !bucket) {
        return { ok: false, error: "请在设定页填写 S3 / R2 Endpoint 与 Bucket 名称。" };
      }
      const creds = getCreds();
      if (!creds.accessKeyId || !creds.secretAccessKey) {
        return { ok: false, error: "请在设定页填写 Access Key ID 与 Secret Access Key。" };
      }
      try {
        const resp = await s3Request("GET", "", {
          query: { "list-type": "2", prefix: prefix ? `${prefix}/` : "", "max-keys": "1" },
          timeoutMs: 12000,
        });
        if (!resp.ok) {
          const txt = await resp.text().catch(() => "");
          return { ok: false, error: `HTTP ${resp.status}: ${txt.slice(0, 160)}` };
        }
        return { ok: true, detail: `s3://${bucket}/${prefix}` };
      } catch (err) {
        return { ok: false, error: err.message || String(err) };
      }
    },

    async pathExists(relPath) {
      const k = keyFor(relPath);
      try {
        const head = await s3Request("HEAD", k, { timeoutMs: 10000 });
        if (head.ok) return true;
      } catch {}
      try {
        const resp = await s3Request("GET", "", {
          query: { "list-type": "2", prefix: `${k}/`, "max-keys": "1" },
          timeoutMs: 10000,
        });
        if (!resp.ok) return false;
        const parsed = parseListObjectsV2Xml(await resp.text());
        return parsed.contents.length > 0 || parsed.commonPrefixes.length > 0;
      } catch {
        return false;
      }
    },

    async listDirs(relPath) {
      const { searchPrefix, prefixes } = await listObjectsUnder(relPath, { delimiter: "/" });
      return prefixes
        .map((p) => (p.startsWith(searchPrefix) ? p.slice(searchPrefix.length) : p).replace(/\/$/, ""))
        .filter(Boolean);
    },

    async downloadFile(relPath, localDest, opts = {}) {
      return getKeyToLocalFile(keyFor(relPath), localDest, opts);
    },

    async uploadFile(localSrc, relPath) {
      return putLocalFileToKey(localSrc, keyFor(relPath));
    },

    async deleteFile(relPath) {
      await deleteKey(keyFor(relPath));
      return true;
    },

    async syncDirToRemote(localDir, relPath, opts = {}) {
      return syncLocalToS3(localDir, relPath, { ...opts, mirror: true, updateOnly: false });
    },

    async syncDirFromRemote(relPath, localDir, opts = {}) {
      return syncS3ToLocal(relPath, localDir, { ...opts, mirror: true, updateOnly: false });
    },

    async copyDirToRemote(localDir, relPath, opts = {}) {
      return syncLocalToS3(localDir, relPath, { ...opts, mirror: false });
    },

    async copyDirFromRemote(relPath, localDir, opts = {}) {
      return syncS3ToLocal(relPath, localDir, { ...opts, mirror: false });
    },
  };
}

// ---------------------------------------------------------------------------
// Backend 3: Google Drive via rclone (100% Backwards-Compatible)
// ---------------------------------------------------------------------------

function buildRcloneFilterArgs(filter = {}) {
  const args = [];
  if (Array.isArray(filter.includeFiles) && filter.includeFiles.length > 0) {
    for (const f of filter.includeFiles) args.push("--include", f);
    return args;
  }
  for (const r of filter.rules || []) {
    if (!r || !r.pattern) continue;
    args.push("--filter", `${r.action === "include" ? "+" : "-"} ${r.pattern}`);
  }
  if (filter.maxSizeSpec && String(filter.maxSizeSpec).toLowerCase() !== "unlimited") {
    args.push("--max-size", String(filter.maxSizeSpec));
  }
  return args;
}

function defaultRunRclone(rcloneExe, args, { quiet = false, log = () => {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(rcloneExe, args, { windowsHide: true });
    let stdout = "";
    let stderr = "";
    const emit = (chunk, isErr) => {
      if (quiet) return;
      for (const line of chunk.toString("utf8").split(/\r?\n/)) {
        const t = line.trim();
        if (!t) continue;
        log("  " + t, isErr && /error|failed/i.test(t) ? "warn" : "");
      }
    };
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); emit(d, false); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); emit(d, true); });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`rclone exited with code ${code}: ${stderr.trim() || stdout.trim()}`));
    });
  });
}

function execRcloneQuickAsync(rcloneExe, args, timeoutMs = 15000) {
  return new Promise((resolve) => {
    const child = spawn(rcloneExe, args, { windowsHide: true });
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

function createGDriveBackend(cfg, { rcloneExe, runRcloneAsync, log = () => {} } = {}) {
  const remoteName = String(cfg.remoteName || "gdrive").trim();
  const remoteFolder = String(cfg.remoteFolder || "T3-Code-Sync").trim();
  const remoteRoot = `${remoteName}:${remoteFolder}`;

  const perfArgs = [
    "--fast-list",
    "--transfers", String(cfg.rcloneTransfers ?? 8),
    "--checkers", String(cfg.rcloneCheckers ?? 16),
    "--drive-chunk-size", String(cfg.driveChunkSize || "64M"),
    "--drive-pacer-min-sleep", "10ms",
    "--drive-pacer-burst", "200",
    "--skip-links",
  ];

  const runRc = (args, opts = {}) => {
    if (!rcloneExe) throw new Error("未找到 rclone.exe");
    if (runRcloneAsync) return runRcloneAsync(rcloneExe, args, opts);
    return defaultRunRclone(rcloneExe, args, { ...opts, log });
  };

  const remotePathOf = (relPath) => {
    const norm = normalizeRelPath(relPath);
    return norm ? `${remoteRoot}/${norm}` : remoteRoot;
  };

  return {
    type: "gdrive",
    label: "Google Drive",
    requiresRclone: true,
    displayTarget: remoteRoot,
    rcloneExe,
    remoteRoot,
    perfArgs,

    async testConnection() {
      if (!rcloneExe) return { ok: false, error: "未检测到 rclone.exe" };
      const ping = await execRcloneQuickAsync(
        rcloneExe,
        ["lsd", `${remoteName}:`, "--contimeout", "8s", "--timeout", "12s", "--retries", "1", "--max-depth", "1"],
        15000
      );
      if (ping.status !== 0) {
        return { ok: false, error: ping.stderr.trim() || "Google Drive 未连接或授权已过期" };
      }
      return { ok: true, detail: remoteRoot };
    },

    async pathExists(relPath) {
      if (!rcloneExe) return false;
      const r = await execRcloneQuickAsync(
        rcloneExe,
        ["lsf", remotePathOf(relPath), "--max-depth", "1", "--retries", "1"],
        15000
      );
      return r.status === 0;
    },

    async listDirs(relPath) {
      if (!rcloneExe) return [];
      const r = await execRcloneQuickAsync(
        rcloneExe,
        ["lsf", remotePathOf(relPath), "--dirs-only", "--retries", "1"],
        15000
      );
      if (r.status !== 0) return [];
      return r.stdout.split(/\r?\n/).map((l) => l.trim().replace(/\/$/, "")).filter(Boolean);
    },

    async downloadFile(relPath, localDest, opts = {}) {
      fs.mkdirSync(path.dirname(localDest), { recursive: true });
      const args = ["copyto", remotePathOf(relPath), localDest];
      if (opts.optional) args.push("--retries", "1");
      else args.push(...perfArgs);
      try {
        await runRc(args, { quiet: !!opts.quiet || !!opts.optional });
        return fs.existsSync(localDest);
      } catch (err) {
        if (opts.optional) return false;
        throw err;
      }
    },

    async uploadFile(localSrc, relPath, opts = {}) {
      await runRc(["copyto", localSrc, remotePathOf(relPath), ...perfArgs], { quiet: !!opts.quiet });
      return true;
    },

    async deleteFile(relPath) {
      await runRc(["deletefile", remotePathOf(relPath), "--retries", "1"], { quiet: true });
      return true;
    },

    async syncDirToRemote(localDir, relPath, opts = {}) {
      const extra = [];
      if (opts.verbose) extra.push("--stats", "5s", "--stats-one-line", "-v");
      await runRc(["sync", localDir, remotePathOf(relPath), ...extra, ...perfArgs, ...buildRcloneFilterArgs(opts.filter)], {
        quiet: !!opts.quiet,
      });
      return true;
    },

    async syncDirFromRemote(relPath, localDir, opts = {}) {
      fs.mkdirSync(localDir, { recursive: true });
      const extra = [];
      if (opts.verbose) extra.push("--stats", "5s", "--stats-one-line", "-v");
      await runRc(["sync", remotePathOf(relPath), localDir, ...extra, ...perfArgs, ...buildRcloneFilterArgs(opts.filter)], {
        quiet: !!opts.quiet,
      });
      return true;
    },

    async copyDirToRemote(localDir, relPath, opts = {}) {
      const extra = [];
      if (opts.updateOnly) extra.push("--update");
      if (opts.verbose) extra.push("--stats", "5s", "--stats-one-line", "-v");
      await runRc(["copy", localDir, remotePathOf(relPath), ...extra, ...perfArgs, ...buildRcloneFilterArgs(opts.filter)], {
        quiet: !!opts.quiet,
      });
      return true;
    },

    async copyDirFromRemote(relPath, localDir, opts = {}) {
      fs.mkdirSync(localDir, { recursive: true });
      const extra = [];
      if (opts.updateOnly) extra.push("--update");
      if (opts.verbose) extra.push("--stats", "5s", "--stats-one-line", "-v");
      await runRc(["copy", remotePathOf(relPath), localDir, ...extra, ...perfArgs, ...buildRcloneFilterArgs(opts.filter)], {
        quiet: !!opts.quiet,
      });
      return true;
    },

    async reconnect() {
      await runRc(["config", "reconnect", `${remoteName}:`], { quiet: false });
      return true;
    },
  };
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createStorageBackend(cfg, deps = {}) {
  const mode = String(cfg.storageBackend || "gdrive").trim().toLowerCase();
  if (mode === "local-folder") {
    return createLocalFolderBackend(cfg, deps);
  }
  if (mode === "s3" || mode === "r2") {
    return createS3Backend(cfg, deps);
  }
  return createGDriveBackend(cfg, deps);
}

// ===========================================================================
// Embedded Streaming Bundler & Chunking Engine
// ===========================================================================
// Zero-Dependency Scratch Per-Folder .tar.gz Bundler & Two-Way Merger
// Pure Node.js built-ins only (fs, path, crypto, zlib, child_process) — works on Node 22+ & Electron ELECTRON_RUN_AS_NODE=1.
// Packs each top-level ~/.t3/scratch/<folder> into a deterministic .tar.gz archive with a lightweight scratch-manifest.json
// so Google Drive uploads ~8 large archives at full bandwidth instead of 500+ tiny files throttled at ~2 files/sec.


export const DEFAULT_EXCLUDED_DIRS = [
  "node_modules",
  ".git",
  "dist",
  "build",
  ".wrangler",
  ".gradle",
  ".next",
  ".venv",
  "__pycache__",
  "target",
  "release-builds",
  ".cache",
  ".idea",
  "t3-gdrive-sync",
  "slprj",
  ".cxx",
];

export const DEFAULT_EXCLUDED_EXTS = [".apk", ".aab", ".dex"];

const EXCLUDED_DIRS_LOWER = new Set(DEFAULT_EXCLUDED_DIRS.map((d) => d.toLowerCase()));
const EXCLUDED_EXTS_LOWER = new Set(DEFAULT_EXCLUDED_EXTS.map((e) => e.toLowerCase()));

export const ROOT_FILES_KEY = "__root_files__";
export const ROOT_FILES_ARCHIVE = "_root_files_.tar.gz";
export const MANIFEST_FILENAME = "scratch-manifest.json";
export const DEFAULT_MAX_PACK_BYTES = 30 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Content-Addressed Chunk Splitter & Verified Reassembler (Strictly <= maxPackBytes)
// ---------------------------------------------------------------------------

export function sha256HexBuffer(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex").toUpperCase();
}

/**
 * Split a Buffer into deterministic content-addressed parts, each strictly <= maxPackBytes.
 * Returns { fullSha256, totalBytes, parts: [{ index, filename, sizeBytes, sha256, data }] }.
 */
export function splitBufferIntoParts(buf, baseName, maxPackBytes = DEFAULT_MAX_PACK_BYTES) {
  const cap = Math.max(1024, Math.floor(Number(maxPackBytes) || DEFAULT_MAX_PACK_BYTES));
  const fullSha256 = sha256HexBuffer(buf);
  const parts = [];
  if (buf.length <= cap) {
    return {
      chunked: false,
      fullSha256,
      totalBytes: buf.length,
      parts: [{ index: 1, filename: baseName, sizeBytes: buf.length, sha256: fullSha256, data: buf }],
    };
  }
  const stem = baseName.replace(/\.tar\.gz$/i, "").replace(/\.gz$/i, "");
  let offset = 0;
  let idx = 1;
  while (offset < buf.length) {
    const slice = buf.subarray(offset, Math.min(buf.length, offset + cap));
    const pSha = sha256HexBuffer(slice);
    const pName = `${stem}.p${String(idx).padStart(3, "0")}_${pSha.slice(0, 8).toLowerCase()}.part`;
    parts.push({ index: idx, filename: pName, sizeBytes: slice.length, sha256: pSha, data: slice });
    offset += slice.length;
    idx += 1;
  }
  return { chunked: true, fullSha256, totalBytes: buf.length, parts };
}

/**
 * Reassemble downloaded part files from downloadDir into a single verified Buffer.
 * Strictly verifies every part's SHA-256 and the full reassembled SHA-256.
 */
export function reassembleVerifiedParts(downloadDir, partSpecs, expectedFullSha256 = "") {
  const chunks = [];
  for (const spec of partSpecs) {
    const safeName = validateSafeArchiveFilename(spec.filename);
    const pPath = path.join(downloadDir, safeName);
    if (!fs.existsSync(pPath)) {
      throw new Error(`Missing downloaded chunk: ${safeName}`);
    }
    const data = fs.readFileSync(pPath);
    if (spec.sha256) {
      const actual = sha256HexBuffer(data);
      if (actual !== String(spec.sha256).toUpperCase()) {
        throw new Error(`Chunk SHA-256 mismatch for ${safeName}: expected ${spec.sha256}, got ${actual}`);
      }
    }
    chunks.push(data);
  }
  const full = Buffer.concat(chunks);
  if (expectedFullSha256) {
    const actualFull = sha256HexBuffer(full);
    if (actualFull !== String(expectedFullSha256).toUpperCase()) {
      throw new Error(`Reassembled archive SHA-256 mismatch: expected ${expectedFullSha256}, got ${actualFull}`);
    }
  }
  return full;
}

/**
 * Return all remote archive/part filenames referenced by a manifest entry (supports both legacy single archiveFile and chunked parts[]).
 */
function getEntryRemoteFilenames(entryMeta) {
  if (!entryMeta || typeof entryMeta !== "object") return [];
  if (Array.isArray(entryMeta.parts) && entryMeta.parts.length > 0) {
    return entryMeta.parts.map((p) => validateSafeArchiveFilename(p.filename));
  }
  if (entryMeta.archiveFile) {
    return [validateSafeArchiveFilename(entryMeta.archiveFile)];
  }
  return [];
}

/**
 * Materialize an entry's downloaded single archive or chunked parts into a single verified .tar.gz path on disk.
 */
function materializeEntryArchivePath(downloadDir, cEntry, workDir) {
  if (Array.isArray(cEntry.parts) && cEntry.parts.length > 0) {
    const fullBuf = reassembleVerifiedParts(downloadDir, cEntry.parts, cEntry.archiveSha256 || "");
    const assembledPath = path.join(workDir, `assembled-${validateSafeArchiveFilename(cEntry.archiveFile || "bundle.tar.gz")}`);
    fs.writeFileSync(assembledPath, fullBuf);
    return assembledPath;
  }
  const safeAf = validateSafeArchiveFilename(cEntry.archiveFile);
  const dstArchive = path.join(downloadDir, safeAf);
  if (cEntry.archiveSha256 && fs.existsSync(dstArchive)) {
    const actual = sha256HexBuffer(fs.readFileSync(dstArchive));
    if (actual !== String(cEntry.archiveSha256).toUpperCase()) {
      throw new Error(`Archive SHA-256 mismatch for ${safeAf}: expected ${cEntry.archiveSha256}, got ${actual}`);
    }
  }
  return dstArchive;
}

// ---------------------------------------------------------------------------
// Filter & Size Parsing (Full Parity with rclone ScratchFilterArgs)
// ---------------------------------------------------------------------------

export function parseSizeLimit(spec) {
  if (spec == null) return Infinity;
  const s = String(spec).trim().toLowerCase();
  if (!s || s === "unlimited" || s === "0") return Infinity;
  const m = s.match(/^(\d+(?:\.\d+)?)\s*([kmgt])?i?b?$/i);
  if (!m) return Infinity;
  const num = Number(m[1]);
  const unit = (m[2] || "").toLowerCase();
  const mult = unit === "k" ? 1024
    : unit === "m" ? 1024 * 1024
    : unit === "g" ? 1024 * 1024 * 1024
    : unit === "t" ? 1024 * 1024 * 1024 * 1024
    : 1;
  return Math.floor(num * mult);
}


export function compileExtraExcludes(rawExcludes) {
  if (!rawExcludes) return [];
  const rawList = Array.isArray(rawExcludes)
    ? rawExcludes
    : String(rawExcludes).split(/[,;\r\n]+/);
  const matchers = [];
  for (const item of rawList) {
    const pat = String(item || "").trim();
    if (!pat) continue;
    const fileRe = globToRegExp(pat);
    if (!fileRe) continue;
    let dirRe = null;
    const norm = pat.replace(/\\/g, "/");
    if (norm.endsWith("/**")) {
      dirRe = globToRegExp(norm.slice(0, -3));
    } else if (norm.endsWith("/")) {
      dirRe = globToRegExp(norm.slice(0, -1));
    }
    matchers.push({ pat, fileRe, dirRe });
  }
  return matchers;
}

export function isDirExcluded(dirName, relPathFromScratch, extraMatchers) {
  const lower = dirName.toLowerCase();
  if (EXCLUDED_DIRS_LOWER.has(lower)) return true;
  const normRel = relPathFromScratch.replace(/\\/g, "/");
  for (const m of extraMatchers) {
    if (m.dirRe && (m.dirRe.test(normRel) || m.dirRe.test(dirName))) return true;
    if (m.fileRe.test(normRel + "/")) return true;
  }
  return false;
}

export function isFileExcluded(fileName, relPathFromScratch, sizeBytes, maxBytes, extraMatchers) {
  if (sizeBytes > maxBytes) return true;
  const ext = path.extname(fileName).toLowerCase();
  if (ext && EXCLUDED_EXTS_LOWER.has(ext)) return true;
  const normRel = relPathFromScratch.replace(/\\/g, "/");
  for (const m of extraMatchers) {
    if (m.fileRe.test(normRel) || m.fileRe.test(fileName)) return true;
  }
  return false;
}

export function makeSafeArchiveName(folderName) {
  const hash = crypto.createHash("sha256").update(String(folderName), "utf8").digest("hex").slice(0, 8);
  const clean = String(folderName)
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 64) || "folder";
  return `${clean}_${hash}.tar.gz`;
}

// ---------------------------------------------------------------------------
// Directory Walker & Fingerprint Computation
// ---------------------------------------------------------------------------

function walkIncludedFiles(baseDir, scratchRelPrefix, maxBytes, extraMatchers, out) {
  let dirEntries;
  try {
    dirEntries = fs.readdirSync(baseDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const de of dirEntries) {
    const full = path.join(baseDir, de.name);
    let lst;
    try {
      lst = fs.lstatSync(full);
    } catch {
      continue;
    }
    // Strictly skip symlinks / junctions to prevent symlink crashes or node_modules loops
    if (lst.isSymbolicLink()) continue;

    const scratchRel = scratchRelPrefix ? `${scratchRelPrefix}/${de.name}` : de.name;
    if (lst.isDirectory()) {
      if (isDirExcluded(de.name, scratchRel, extraMatchers)) continue;
      walkIncludedFiles(full, scratchRel, maxBytes, extraMatchers, out);
    } else if (lst.isFile()) {
      if (isFileExcluded(de.name, scratchRel, lst.size, maxBytes, extraMatchers)) continue;
      out.push({
        fullPath: full,
        scratchRel,
        size: lst.size,
        mtimeSec: Math.max(0, Math.floor(lst.mtimeMs / 1000)),
      });
    }
  }
}

function computeFilesFingerprint(files) {
  const hash = crypto.createHash("sha256");
  for (const f of files) {
    hash.update(`${f.relPath}|${f.size}|${f.mtimeSec}\n`, "utf8");
  }
  return hash.digest("hex");
}

function codepointSort(a, b) {
  return a.relPath < b.relPath ? -1 : (a.relPath > b.relPath ? 1 : 0);
}

/**
 * Scan scratchDir and return a Map<key, entryDescriptor> for all non-empty top-level entries.
 * Each entry has: { key, kind: "dir"|"root-files", name, archiveFile, baseDir, files: [{ fullPath, relPath, size, mtimeSec }], fileCount, rawBytes, fingerprint }.
 */
export function scanScratchEntries(scratchDir, options = {}) {
  const maxBytes = parseSizeLimit(options.maxFileSize ?? options.scratchMaxFileSize ?? "25M");
  const extraMatchers = compileExtraExcludes(options.extraExcludes ?? options.scratchExtraExcludes ?? "");
  const entries = new Map();

  if (!scratchDir || !fs.existsSync(scratchDir)) return entries;

  let topItems;
  try {
    topItems = fs.readdirSync(scratchDir, { withFileTypes: true });
  } catch {
    return entries;
  }

  const looseRootFiles = [];

  for (const item of topItems) {
    const full = path.join(scratchDir, item.name);
    let lst;
    try {
      lst = fs.lstatSync(full);
    } catch {
      continue;
    }
    if (lst.isSymbolicLink()) continue;

    if (lst.isDirectory()) {
      if (isDirExcluded(item.name, item.name, extraMatchers)) continue;
      const walked = [];
      walkIncludedFiles(full, item.name, maxBytes, extraMatchers, walked);
      if (walked.length === 0) continue;

      const prefixLen = item.name.length + 1;
      const files = walked.map((w) => ({
        fullPath: w.fullPath,
        relPath: w.scratchRel.slice(prefixLen),
        size: w.size,
        mtimeSec: w.mtimeSec,
      })).sort(codepointSort);

      let rawBytes = 0;
      for (const f of files) rawBytes += f.size;

      entries.set(item.name, {
        key: item.name,
        kind: "dir",
        name: item.name,
        archiveFile: makeSafeArchiveName(item.name),
        baseDir: full,
        files,
        fileCount: files.length,
        rawBytes,
        fingerprint: computeFilesFingerprint(files),
      });
    } else if (lst.isFile()) {
      if (isFileExcluded(item.name, item.name, lst.size, maxBytes, extraMatchers)) continue;
      looseRootFiles.push({
        fullPath: full,
        relPath: item.name,
        size: lst.size,
        mtimeSec: Math.max(0, Math.floor(lst.mtimeMs / 1000)),
      });
    }
  }

  if (looseRootFiles.length > 0) {
    looseRootFiles.sort(codepointSort);
    let rawBytes = 0;
    for (const f of looseRootFiles) rawBytes += f.size;
    entries.set(ROOT_FILES_KEY, {
      key: ROOT_FILES_KEY,
      kind: "root-files",
      name: "",
      archiveFile: ROOT_FILES_ARCHIVE,
      baseDir: scratchDir,
      files: looseRootFiles,
      fileCount: looseRootFiles.length,
      rawBytes,
      fingerprint: computeFilesFingerprint(looseRootFiles),
    });
  }

  return entries;
}

// ---------------------------------------------------------------------------
// Pure-Node POSIX USTAR + PAX .tar.gz Writer & Reader (UTF-8 & Long Paths)
// ---------------------------------------------------------------------------

function makePaxRecord(key, value) {
  const body = ` ${key}=${value}\n`;
  const bodyLen = Buffer.byteLength(body, "utf8");
  let len = bodyLen + String(bodyLen).length;
  while (len !== bodyLen + String(len).length) {
    len = bodyLen + String(len).length;
  }
  return Buffer.from(`${len}${body}`, "utf8");
}

function writeOctal(buf, offset, length, value) {
  const maxVal = Math.pow(8, length - 1) - 1;
  const clamped = Math.max(0, Math.min(maxVal, Math.floor(value)));
  const str = clamped.toString(8).padStart(length - 1, "0");
  buf.write(str, offset, length - 1, "ascii");
  buf[offset + length - 1] = 0;
}

function createTarHeader({ name, size, mtimeSec, typeflag = "0", mode = 0o644 }) {
  const hdr = Buffer.alloc(512, 0);
  const nameBuf = Buffer.from(name, "utf8");
  nameBuf.copy(hdr, 0, 0, Math.min(100, nameBuf.length));
  writeOctal(hdr, 100, 8, mode);
  writeOctal(hdr, 108, 8, 0);
  writeOctal(hdr, 116, 8, 0);
  writeOctal(hdr, 124, 12, size);
  writeOctal(hdr, 136, 12, mtimeSec);
  // Checksum field filled with ASCII spaces during calculation
  hdr.fill(0x20, 148, 156);
  hdr.write(typeflag, 156, 1, "ascii");
  hdr.write("ustar\0", 257, 6, "ascii");
  hdr.write("00", 263, 2, "ascii");

  let sum = 0;
  for (let i = 0; i < 512; i++) sum += hdr[i];
  const chk = sum.toString(8).padStart(6, "0");
  hdr.write(chk, 148, 6, "ascii");
  hdr[154] = 0;
  hdr[155] = 0x20;
  return hdr;
}

function padTo512(len) {
  const rem = len % 512;
  return rem === 0 ? 0 : 512 - rem;
}

/**
 * Pack an array of { relPath, data: Buffer, mtimeSec } into a .tar.gz Buffer.
 */
export function createTarGzBuffer(fileItems, { level = 3 } = {}) {
  const chunks = [];
  for (let i = 0; i < fileItems.length; i++) {
    const item = fileItems[i];
    const rel = String(item.relPath).replace(/\\/g, "/");
    const data = item.data;
    const size = data.length;
    const mtimeSec = Math.max(0, Math.floor(Number(item.mtimeSec) || 0));

    const nameBytes = Buffer.byteLength(rel, "utf8");
    const needsPax = nameBytes > 99 || /[^\x20-\x7e]/.test(rel) || size > 0o77777777777;
    if (needsPax) {
      const paxParts = [makePaxRecord("path", rel)];
      if (size > 0o77777777777) paxParts.push(makePaxRecord("size", String(size)));
      paxParts.push(makePaxRecord("mtime", String(mtimeSec)));
      const paxPayload = Buffer.concat(paxParts);
      const paxHdr = createTarHeader({
        name: `PaxHeaders.0/entry_${i}`,
        size: paxPayload.length,
        mtimeSec,
        typeflag: "x",
        mode: 0o644,
      });
      chunks.push(paxHdr, paxPayload);
      const pPad = padTo512(paxPayload.length);
      if (pPad > 0) chunks.push(Buffer.alloc(pPad, 0));
    }

    const safeShortName = needsPax ? `entry_${i}` : rel;
    const hdr = createTarHeader({
      name: safeShortName,
      size,
      mtimeSec,
      typeflag: "0",
      mode: 0o644,
    });
    chunks.push(hdr, data);
    const dPad = padTo512(size);
    if (dPad > 0) chunks.push(Buffer.alloc(dPad, 0));
  }

  // Two 512-byte zero blocks mark end-of-archive
  chunks.push(Buffer.alloc(1024, 0));
  const tarBuf = Buffer.concat(chunks);
  return zlib.gzipSync(tarBuf, { level });
}

function readTarString(buf, start, len) {
  let end = start + len;
  for (let i = start; i < start + len; i++) {
    if (buf[i] === 0) { end = i; break; }
  }
  return buf.subarray(start, end).toString("utf8");
}

function readTarOctal(buf, start, len) {
  const s = readTarString(buf, start, len).trim();
  if (!s) return 0;
  return parseInt(s, 8) || 0;
}

function parsePaxRecords(buf) {
  const meta = {};
  let off = 0;
  while (off < buf.length) {
    const sp = buf.indexOf(0x20, off);
    if (sp < 0) break;
    const recLen = parseInt(buf.subarray(off, sp).toString("ascii"), 10);
    if (!Number.isFinite(recLen) || recLen <= 0 || off + recLen > buf.length) break;
    const rec = buf.subarray(sp + 1, off + recLen).toString("utf8").replace(/\n$/, "");
    const eq = rec.indexOf("=");
    if (eq > 0) {
      meta[rec.slice(0, eq)] = rec.slice(eq + 1);
    }
    off += recLen;
  }
  return meta;
}

export function validateSafeRelPath(rawPath) {
  let p = String(rawPath || "").replace(/\\/g, "/");
  while (p.startsWith("./")) p = p.slice(2);
  if (!p || p.includes("\0")) {
    throw new Error(`Unsafe archive path (empty or NUL): ${rawPath}`);
  }
  if (p.startsWith("/") || /^[a-zA-Z]:/.test(p)) {
    throw new Error(`Unsafe archive path (absolute or drive-qualified): ${rawPath}`);
  }
  const segs = p.split("/");
  const cleanSegs = [];
  for (const s of segs) {
    if (!s || s === ".") continue;
    if (s === "..") {
      throw new Error(`Unsafe archive path (directory traversal '..'): ${rawPath}`);
    }
    cleanSegs.push(s);
  }
  if (cleanSegs.length === 0) {
    throw new Error(`Unsafe archive path (empty after normalization): ${rawPath}`);
  }
  return cleanSegs.join("/");
}

/**
 * Parse a .tar.gz Buffer into an array of { relPath, data: Buffer, mtimeSec }.
 * Strictly rejects corrupt headers and path traversal attempts.
 */
export function parseTarGzBuffer(gzBuf) {
  const tarBuf = zlib.gunzipSync(gzBuf);
  const files = [];
  let off = 0;
  let pendingPax = null;
  let pendingGnuLongName = null;

  while (off + 512 <= tarBuf.length) {
    const hdr = tarBuf.subarray(off, off + 512);
    // Check all-zero end-of-archive block
    let allZero = true;
    for (let i = 0; i < 512; i++) {
      if (hdr[i] !== 0) { allZero = false; break; }
    }
    if (allZero) break;

    // Verify header checksum
    const expectedSum = readTarOctal(hdr, 148, 8);
    let actualSum = 0;
    for (let i = 0; i < 512; i++) {
      actualSum += (i >= 148 && i < 156) ? 0x20 : hdr[i];
    }
    if (expectedSum !== actualSum) {
      throw new Error(`Corrupt tar header checksum at offset ${off} (expected ${expectedSum}, got ${actualSum})`);
    }

    const typeflag = String.fromCharCode(hdr[156] || 0x30);
    let size = readTarOctal(hdr, 124, 12);
    let mtimeSec = readTarOctal(hdr, 136, 12);
    const nameField = readTarString(hdr, 0, 100);
    const prefixField = readTarString(hdr, 345, 155);
    let entryName = prefixField ? `${prefixField}/${nameField}` : nameField;

    if (pendingPax) {
      if (typeof pendingPax.path === "string" && pendingPax.path) entryName = pendingPax.path;
      if (pendingPax.size != null && Number.isFinite(Number(pendingPax.size))) size = Number(pendingPax.size);
      if (pendingPax.mtime != null && Number.isFinite(Number(pendingPax.mtime))) mtimeSec = Math.floor(Number(pendingPax.mtime));
    }
    if (pendingGnuLongName) {
      entryName = pendingGnuLongName;
    }

    off += 512;
    if (off + size > tarBuf.length) {
      throw new Error(`Truncated tar entry '${entryName}' at offset ${off}`);
    }
    const payload = tarBuf.subarray(off, off + size);
    off += size + padTo512(size);

    if (typeflag === "x") {
      pendingPax = parsePaxRecords(payload);
      continue;
    }
    if (typeflag === "L") {
      pendingGnuLongName = payload.toString("utf8").replace(/\0+$/, "");
      continue;
    }

    // Consume pending extended metadata
    pendingPax = null;
    pendingGnuLongName = null;

    // Regular file only ('0' or '\0'); ignore dirs ('5') and symlinks ('1','2')
    if (typeflag === "0" || typeflag === "\0") {
      const safeRel = validateSafeRelPath(entryName);
      files.push({
        relPath: safeRel,
        data: Buffer.from(payload),
        mtimeSec: Math.max(0, Math.floor(mtimeSec)),
      });
    }
  }

  return files;
}

// ---------------------------------------------------------------------------
// Pack / Extract / Merge Operations on Disk
// ---------------------------------------------------------------------------

export function packEntryToArchive(entry, destArchivePath) {
  const fileItems = entry.files.map((f) => ({
    relPath: f.relPath,
    data: fs.readFileSync(f.fullPath),
    mtimeSec: f.mtimeSec,
  }));
  const gz = createTarGzBuffer(fileItems);
  fs.mkdirSync(path.dirname(destArchivePath), { recursive: true });
  fs.writeFileSync(destArchivePath, gz);
  return { archiveBytes: gz.length, fileCount: fileItems.length };
}

export function extractArchiveToDir(archivePath, targetDir) {
  const gz = fs.readFileSync(archivePath);
  const files = parseTarGzBuffer(gz);
  const rootResolved = path.resolve(targetDir);
  fs.mkdirSync(rootResolved, { recursive: true });

  let written = 0;
  for (const f of files) {
    const safeRel = validateSafeRelPath(f.relPath);
    const destPath = path.resolve(rootResolved, ...safeRel.split("/"));
    if (destPath !== rootResolved && !destPath.startsWith(rootResolved + path.sep)) {
      throw new Error(`Blocked path traversal outside target dir: ${f.relPath}`);
    }
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    // Never overwrite a symlink
    try {
      if (fs.lstatSync(destPath).isSymbolicLink()) continue;
    } catch {}
    fs.writeFileSync(destPath, f.data);
    try {
      fs.utimesSync(destPath, f.mtimeSec, f.mtimeSec);
    } catch {}
    written += 1;
  }
  return { fileCount: written };
}

/**
 * File-level two-way union merge: unpacks cloudArchivePath and merges files into localTargetDir.
 * - Never deletes local-only files or excluded directories (node_modules, .git, etc.).
 * - If a file exists only in cloud -> writes it locally with cloud mtime.
 * - If a file exists in both -> newer mtime (1-second precision) wins!
 */
export function mergeDirWithArchive(localTargetDir, cloudArchivePath) {
  const gz = fs.readFileSync(cloudArchivePath);
  const cloudFiles = parseTarGzBuffer(gz);
  const rootResolved = path.resolve(localTargetDir);
  fs.mkdirSync(rootResolved, { recursive: true });

  let addedFromCloud = 0;
  let updatedFromCloud = 0;
  let keptLocal = 0;

  for (const cf of cloudFiles) {
    const safeRel = validateSafeRelPath(cf.relPath);
    const localPath = path.resolve(rootResolved, ...safeRel.split("/"));
    if (localPath !== rootResolved && !localPath.startsWith(rootResolved + path.sep)) {
      throw new Error(`Blocked path traversal outside target dir: ${cf.relPath}`);
    }

    let localStat = null;
    try {
      localStat = fs.lstatSync(localPath);
    } catch {}

    if (localStat && localStat.isSymbolicLink()) {
      keptLocal += 1;
      continue;
    }

    if (!localStat || !localStat.isFile()) {
      fs.mkdirSync(path.dirname(localPath), { recursive: true });
      fs.writeFileSync(localPath, cf.data);
      try { fs.utimesSync(localPath, cf.mtimeSec, cf.mtimeSec); } catch {}
      addedFromCloud += 1;
    } else {
      const localMtimeSec = Math.max(0, Math.floor(localStat.mtimeMs / 1000));
      if (cf.mtimeSec > localMtimeSec) {
        fs.writeFileSync(localPath, cf.data);
        try { fs.utimesSync(localPath, cf.mtimeSec, cf.mtimeSec); } catch {}
        updatedFromCloud += 1;
      } else {
        keptLocal += 1;
      }
    }
  }

  return { addedFromCloud, updatedFromCloud, keptLocal };
}

// ---------------------------------------------------------------------------
// High-Level Cloud Sync Orchestrator (PUSH / PULL / MERGE via rclone)
// ---------------------------------------------------------------------------


async function tryDownloadManifest({ backend, rcloneExe, remoteBundlesRoot, stageDir, runRclone }) {
  const tmpPath = path.join(stageDir, `cloud-${MANIFEST_FILENAME}`);
  try {
    if (backend) {
      const ok = await backend.downloadFile(`scratch-bundles/${MANIFEST_FILENAME}`, tmpPath, { optional: true, quiet: true });
      if (!ok) return null;
    } else {
      await runRclone(
        rcloneExe,
        ["copyto", `${remoteBundlesRoot}/${MANIFEST_FILENAME}`, tmpPath, "--retries", "1"],
        { quiet: true }
      );
    }
    if (fs.existsSync(tmpPath)) {
      const parsed = JSON.parse(fs.readFileSync(tmpPath, "utf8"));
      if (parsed && typeof parsed === "object" && parsed.entries && typeof parsed.entries === "object") {
        return parsed;
      }
    }
  } catch {
    // Manifest doesn't exist yet on cloud (normal on first bundle push)
  }
  return null;
}

export function validateSafeArchiveFilename(archiveFile) {
  const s = String(archiveFile || "").trim();
  if (!s || s === "." || s === ".." || s.includes("\0")) {
    throw new Error(`Unsafe archive filename: ${archiveFile}`);
  }
  if (/[\/\\*?\[\]{}]/.test(s) || s.includes("..")) {
    throw new Error(`Unsafe archive filename (path/glob characters): ${archiveFile}`);
  }
  return s;
}

function resolveSafeEntryTargetDir(scratchDir, cEntry) {
  if (cEntry.kind === "root-files") return scratchDir;
  const safeName = validateSafeRelPath(cEntry.name);
  if (safeName.includes("/")) {
    throw new Error(`Unsafe top-level scratch entry name: ${cEntry.name}`);
  }
  const rootResolved = path.resolve(scratchDir);
  const target = path.resolve(rootResolved, safeName);
  if (!target.startsWith(rootResolved + path.sep)) {
    throw new Error(`Blocked scratch entry path outside scratch root: ${cEntry.name}`);
  }
  return target;
}

async function downloadArchivesBatch({ backend, rcloneExe, remoteBundlesRoot, archiveFiles, downloadDir, perfArgs, runRcloneAsync }) {
  if (archiveFiles.length === 0) return;
  const safeFiles = archiveFiles.map(validateSafeArchiveFilename);
  if (backend) {
    if (safeFiles.length === 1) {
      const af = safeFiles[0];
      await backend.downloadFile(`scratch-bundles/${af}`, path.join(downloadDir, af));
      return;
    }
    await backend.copyDirFromRemote("scratch-bundles", downloadDir, { filter: { includeFiles: safeFiles } });
    return;
  }
  if (safeFiles.length === 1) {
    const af = safeFiles[0];
    await runRcloneAsync(rcloneExe, ["copyto", `${remoteBundlesRoot}/${af}`, path.join(downloadDir, af), ...perfArgs]);
    return;
  }
  const incArgs = [];
  for (const af of safeFiles) incArgs.push("--include", af);
  await runRcloneAsync(rcloneExe, ["copy", remoteBundlesRoot, downloadDir, ...incArgs, ...perfArgs]);
}
function buildManifestEntry(entry, packedMeta, nowIso) {
  return {
    kind: entry.kind,
    name: entry.name,
    archiveFile: entry.archiveFile,
    fingerprint: entry.fingerprint,
    fileCount: entry.fileCount,
    rawBytes: entry.rawBytes,
    archiveBytes: packedMeta.archiveBytes,
    archiveSha256: packedMeta.fullSha256 || "",
    parts: packedMeta.chunked ? packedMeta.partsMeta : undefined,
    latestMtimeSec: entry.latestMtimeSec || 0,
    updatedAtUtc: nowIso,
  };
}

/**
 * Compute SHA-256 of a file on disk using streaming I/O (handles > 2 GiB files with constant RAM).
 */
async function sha256FileStreaming(filePath) {
  const hash = crypto.createHash("sha256");
  const rs = fs.createReadStream(filePath, { highWaterMark: 1024 * 1024 });
  for await (const chunk of rs) {
    hash.update(chunk);
  }
  return hash.digest("hex").toUpperCase();
}

/**
 * Verify all downloaded part files on disk using streaming SHA-256 (handles arbitrarily large archives with < 2 MB RAM).
 */
async function verifyPartsStreaming(downloadDir, partSpecs, expectedFullSha256 = "") {
  const fullHash = crypto.createHash("sha256");
  const resolvedPaths = [];
  for (const spec of partSpecs) {
    const safeName = validateSafeArchiveFilename(spec.filename);
    const pPath = path.join(downloadDir, safeName);
    if (!fs.existsSync(pPath)) {
      throw new Error(`Missing downloaded chunk: ${safeName}`);
    }
    const partHash = crypto.createHash("sha256");
    const rs = fs.createReadStream(pPath, { highWaterMark: 1024 * 1024 });
    for await (const chunk of rs) {
      partHash.update(chunk);
      fullHash.update(chunk);
    }
    if (spec.sha256) {
      const actual = partHash.digest("hex").toUpperCase();
      if (actual !== String(spec.sha256).toUpperCase()) {
        throw new Error(`Chunk SHA-256 mismatch for ${safeName}: expected ${spec.sha256}, got ${actual}`);
      }
    }
    resolvedPaths.push(pPath);
  }
  if (expectedFullSha256) {
    const actualFull = fullHash.digest("hex").toUpperCase();
    if (actualFull !== String(expectedFullSha256).toUpperCase()) {
      throw new Error(`Reassembled archive SHA-256 mismatch: expected ${expectedFullSha256}, got ${actualFull}`);
    }
  }
  return resolvedPaths;
}

async function writeChunkWithBackpressure(stream, buf) {
  if (!buf || buf.length === 0) return;
  if (!stream.write(buf)) {
    await once(stream, "drain");
  }
}

/**
 * Streaming TAR + Gzip + Direct-to-Part Chunk Writer.
 * Never buffers full files or full archives in memory — handles 4 GiB / 20 GiB+ files in < 4 MB RAM!
 */
async function stagePackedEntry(entry, uploadDir, { maxPackBytes = DEFAULT_MAX_PACK_BYTES, backend = null, remoteBundlesSubpath = "", level = 3 } = {}) {
  fs.mkdirSync(uploadDir, { recursive: true });
  const cap = Math.max(1024, Math.floor(Number(maxPackBytes) || DEFAULT_MAX_PACK_BYTES));
  const stem = entry.archiveFile.replace(/\.tar\.gz$/i, "").replace(/\.gz$/i, "");
  const tmpPrefix = path.join(uploadDir, `.t3part-${crypto.randomBytes(4).toString("hex")}`);

  const gzip = zlib.createGzip({ level });
  const fullHash = crypto.createHash("sha256");
  let totalBytes = 0;

  // Rolling chunk writer state (writes strictly <= cap bytes per temp part file)
  const completedParts = []; // { index, tmpPath, sizeBytes, sha256 }
  let curIndex = 0;
  let curBytes = 0;
  let curHash = null;
  let curWs = null;
  let curTmpPath = "";

  const openNextPart = () => {
    curIndex += 1;
    curBytes = 0;
    curHash = crypto.createHash("sha256");
    curTmpPath = `${tmpPrefix}-${curIndex}.tmp`;
    curWs = fs.createWriteStream(curTmpPath);
  };

  const closeCurrentPart = async () => {
    if (!curWs) return;
    const ws = curWs;
    curWs = null;
    await new Promise((resolve, reject) => {
      ws.once("error", reject);
      ws.once("finish", resolve);
      ws.end();
    });
    completedParts.push({
      index: curIndex,
      tmpPath: curTmpPath,
      sizeBytes: curBytes,
      sha256: curHash.digest("hex").toUpperCase(),
    });
  };

  // Consumer coroutine reading compressed bytes from gzip and writing rolling <= cap parts
  const consumePromise = (async () => {
    for await (const chunk of gzip) {
      let offset = 0;
      while (offset < chunk.length) {
        if (!curWs) openNextPart();
        const room = cap - curBytes;
        const take = Math.min(room, chunk.length - offset);
        const slice = chunk.subarray(offset, offset + take);
        fullHash.update(slice);
        curHash.update(slice);
        await writeChunkWithBackpressure(curWs, slice);
        curBytes += take;
        totalBytes += take;
        offset += take;
        if (curBytes >= cap) {
          await closeCurrentPart();
        }
      }
    }
    await closeCurrentPart();
  })();

  // Producer: stream every file's TAR headers + body directly into gzip
  const producePromise = (async () => {
    try {
      for (let i = 0; i < entry.files.length; i++) {
        const f = entry.files[i];
        const rel = String(f.relPath).replace(/\\/g, "/");
        const st = fs.statSync(f.fullPath);
        const size = st.size;
        const mtimeSec = Math.max(0, Math.floor(Number(f.mtimeSec) || Math.floor(st.mtimeMs / 1000)));

        const nameBytes = Buffer.byteLength(rel, "utf8");
        const needsPax = nameBytes > 99 || /[^\x20-\x7e]/.test(rel) || size > 0o77777777777;
        if (needsPax) {
          const paxParts = [makePaxRecord("path", rel)];
          if (size > 0o77777777777) paxParts.push(makePaxRecord("size", String(size)));
          paxParts.push(makePaxRecord("mtime", String(mtimeSec)));
          const paxPayload = Buffer.concat(paxParts);
          const paxHdr = createTarHeader({
            name: `PaxHeaders.0/entry_${i}`,
            size: paxPayload.length,
            mtimeSec,
            typeflag: "x",
            mode: 0o644,
          });
          await writeChunkWithBackpressure(gzip, paxHdr);
          await writeChunkWithBackpressure(gzip, paxPayload);
          const pPad = padTo512(paxPayload.length);
          if (pPad > 0) await writeChunkWithBackpressure(gzip, Buffer.alloc(pPad, 0));
        }

        const safeShortName = needsPax ? `entry_${i}` : rel;
        const hdr = createTarHeader({
          name: safeShortName,
          size: size > 0o77777777777 ? 0 : size,
          mtimeSec,
          typeflag: "0",
          mode: 0o644,
        });
        await writeChunkWithBackpressure(gzip, hdr);

        let written = 0;
        if (size > 0) {
          const rs = fs.createReadStream(f.fullPath, { highWaterMark: 1024 * 1024 });
          for await (const chunk of rs) {
            if (written >= size) break;
            const remain = size - written;
            const piece = chunk.length > remain ? chunk.subarray(0, remain) : chunk;
            await writeChunkWithBackpressure(gzip, piece);
            written += piece.length;
          }
          // Safety pad if file shrank mid-read so TAR byte offsets stay valid
          if (written < size) {
            let need = size - written;
            const zeros = Buffer.alloc(Math.min(65536, need), 0);
            while (need > 0) {
              const step = Math.min(zeros.length, need);
              await writeChunkWithBackpressure(gzip, zeros.subarray(0, step));
              need -= step;
            }
          }
        }
        const dPad = padTo512(size);
        if (dPad > 0) await writeChunkWithBackpressure(gzip, Buffer.alloc(dPad, 0));
      }

      // Two 512-byte zero blocks mark end-of-archive
      await writeChunkWithBackpressure(gzip, Buffer.alloc(1024, 0));
      gzip.end();
    } catch (err) {
      gzip.destroy(err);
      throw err;
    }
  })();

  try {
    await Promise.all([producePromise, consumePromise]);
  } catch (err) {
    // Cleanup any partial temp files on error
    for (const p of completedParts) {
      try { if (fs.existsSync(p.tmpPath)) fs.rmSync(p.tmpPath, { force: true }); } catch {}
    }
    try { if (curWs) curWs.destroy(); } catch {}
    try { if (curTmpPath && fs.existsSync(curTmpPath)) fs.rmSync(curTmpPath, { force: true }); } catch {}
    throw err;
  }

  const fullSha256 = fullHash.digest("hex").toUpperCase();
  const chunked = completedParts.length > 1;
  const partsMeta = [];
  let stagedParts = 0;
  let skippedParts = 0;

  for (const p of completedParts) {
    const filename = chunked
      ? `${stem}.p${String(p.index).padStart(3, "0")}_${p.sha256.slice(0, 8).toLowerCase()}.part`
      : entry.archiveFile;
    partsMeta.push({ index: p.index, filename, sizeBytes: p.sizeBytes, sha256: p.sha256 });

    if (chunked && backend && remoteBundlesSubpath) {
      try {
        if (await backend.pathExists(`${remoteBundlesSubpath}/${filename}`)) {
          fs.rmSync(p.tmpPath, { force: true });
          skippedParts += 1;
          continue;
        }
      } catch {}
    }
    const finalPath = path.join(uploadDir, filename);
    if (fs.existsSync(finalPath)) fs.rmSync(finalPath, { force: true });
    fs.renameSync(p.tmpPath, finalPath);
    stagedParts += 1;
  }

  return {
    archiveBytes: totalBytes,
    fullSha256,
    chunked,
    partsMeta,
    stagedParts,
    skippedParts,
  };
}

/**
 * Streaming verified extract OR file-level newer-mtime merge from downloaded single/chunked archive parts.
 * Zero 2 GiB Buffer limit — extracts/merges multi-GB files with < 4 MB RAM!
 */
async function extractOrMergeEntryStreaming(downloadDir, cEntry, targetDir, { mergeMode = false } = {}) {
  const partSpecs = (Array.isArray(cEntry.parts) && cEntry.parts.length > 0)
    ? cEntry.parts
    : [{ filename: cEntry.archiveFile, sha256: cEntry.archiveSha256 || "" }];

  // Step 1: Stream-verify every chunk's SHA-256 and full SHA-256 BEFORE touching targetDir
  const partPaths = await verifyPartsStreaming(downloadDir, partSpecs, cEntry.archiveSha256 || "");

  const rootResolved = path.resolve(targetDir);
  fs.mkdirSync(rootResolved, { recursive: true });

  const gunzip = zlib.createGunzip();

  // Producer: pipe verified part files sequentially into gunzip
  const feedPromise = (async () => {
    try {
      for (const pPath of partPaths) {
        const rs = fs.createReadStream(pPath, { highWaterMark: 1024 * 1024 });
        for await (const chunk of rs) {
          await writeChunkWithBackpressure(gunzip, chunk);
        }
      }
      gunzip.end();
    } catch (err) {
      gunzip.destroy(err);
      throw err;
    }
  })();

  // Consumer: streaming TAR state machine
  let addedFromCloud = 0;
  let updatedFromCloud = 0;
  let keptLocal = 0;
  let fileCount = 0;

  let state = "HEADER"; // HEADER | PAX | GNU_LONG | FILE_DATA | SKIP_DATA | PAD | DONE
  let buf = Buffer.alloc(0);
  let remaining = 0;
  let padAfter = 0;
  let pendingPax = null;
  let pendingGnuLong = null;
  let metaChunks = [];
  let curOutWs = null;
  let curDestPath = "";
  let curMtimeSec = 0;

  const closeCurFile = async () => {
    if (!curOutWs) return;
    const ws = curOutWs;
    const dst = curDestPath;
    const mt = curMtimeSec;
    curOutWs = null;
    curDestPath = "";
    await new Promise((resolve, reject) => {
      ws.once("error", reject);
      ws.once("finish", resolve);
      ws.end();
    });
    try { fs.utimesSync(dst, mt, mt); } catch {}
  };

  const consumePromise = (async () => {
    try {
      for await (const chunk of gunzip) {
        if (state === "DONE") continue;
        buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);

        while (state !== "DONE") {
          if (state === "HEADER") {
            if (buf.length < 512) break;
            const hdr = buf.subarray(0, 512);
            buf = buf.subarray(512);

            let allZero = true;
            for (let i = 0; i < 512; i++) {
              if (hdr[i] !== 0) { allZero = false; break; }
            }
            if (allZero) {
              state = "DONE";
              break;
            }

            const expectedSum = readTarOctal(hdr, 148, 8);
            let actualSum = 0;
            for (let i = 0; i < 512; i++) {
              actualSum += (i >= 148 && i < 156) ? 0x20 : hdr[i];
            }
            if (expectedSum !== actualSum) {
              throw new Error(`Corrupt tar header checksum (expected ${expectedSum}, got ${actualSum})`);
            }

            const typeflag = String.fromCharCode(hdr[156] || 0x30);
            let size = readTarOctal(hdr, 124, 12);
            let mtimeSec = readTarOctal(hdr, 136, 12);
            const nameField = readTarString(hdr, 0, 100);
            const prefixField = readTarString(hdr, 345, 155);
            let entryName = prefixField ? `${prefixField}/${nameField}` : nameField;

            if (pendingPax) {
              if (typeof pendingPax.path === "string" && pendingPax.path) entryName = pendingPax.path;
              if (pendingPax.size != null && Number.isFinite(Number(pendingPax.size))) size = Number(pendingPax.size);
              if (pendingPax.mtime != null && Number.isFinite(Number(pendingPax.mtime))) mtimeSec = Math.floor(Number(pendingPax.mtime));
            }
            if (pendingGnuLong) {
              entryName = pendingGnuLong;
            }

            padAfter = padTo512(size);
            remaining = size;

            if (typeflag === "x") {
              metaChunks = [];
              state = remaining > 0 ? "PAX" : "HEADER";
              continue;
            }
            if (typeflag === "L") {
              metaChunks = [];
              state = remaining > 0 ? "GNU_LONG" : "HEADER";
              continue;
            }

            pendingPax = null;
            pendingGnuLong = null;

            if (typeflag === "0" || typeflag === "\0") {
              const safeRel = validateSafeRelPath(entryName);
              const destPath = path.resolve(rootResolved, ...safeRel.split("/"));
              if (destPath !== rootResolved && !destPath.startsWith(rootResolved + path.sep)) {
                throw new Error(`Blocked path traversal outside target dir: ${entryName}`);
              }

              let localStat = null;
              try { localStat = fs.lstatSync(destPath); } catch {}
              const isSymlink = !!(localStat && localStat.isSymbolicLink());

              let shouldWrite = !isSymlink;
              if (shouldWrite && mergeMode) {
                if (localStat && localStat.isFile()) {
                  const localMtimeSec = Math.max(0, Math.floor(localStat.mtimeMs / 1000));
                  if (mtimeSec > localMtimeSec) {
                    updatedFromCloud += 1;
                  } else {
                    shouldWrite = false;
                    keptLocal += 1;
                  }
                } else {
                  addedFromCloud += 1;
                }
              } else if (isSymlink && mergeMode) {
                keptLocal += 1;
              }

              if (shouldWrite) {
                fs.mkdirSync(path.dirname(destPath), { recursive: true });
                curDestPath = destPath;
                curMtimeSec = Math.max(0, Math.floor(mtimeSec));
                fileCount += 1;
                if (remaining === 0) {
                  fs.writeFileSync(destPath, Buffer.alloc(0));
                  try { fs.utimesSync(destPath, curMtimeSec, curMtimeSec); } catch {}
                  state = "HEADER";
                } else {
                  curOutWs = fs.createWriteStream(destPath);
                  state = "FILE_DATA";
                }
              } else {
                state = remaining > 0 ? "SKIP_DATA" : (padAfter > 0 ? "PAD" : "HEADER");
              }
            } else {
              state = remaining > 0 ? "SKIP_DATA" : (padAfter > 0 ? "PAD" : "HEADER");
            }
            continue;
          }

          if (state === "PAX" || state === "GNU_LONG") {
            if (buf.length === 0) break;
            const take = Math.min(buf.length, remaining);
            metaChunks.push(buf.subarray(0, take));
            buf = buf.subarray(take);
            remaining -= take;
            if (remaining === 0) {
              const payload = Buffer.concat(metaChunks);
              if (state === "PAX") pendingPax = parsePaxRecords(payload);
              else pendingGnuLong = payload.toString("utf8").replace(/\0+$/, "");
              metaChunks = [];
              state = padAfter > 0 ? "PAD" : "HEADER";
            }
            continue;
          }

          if (state === "FILE_DATA") {
            if (buf.length === 0) break;
            const take = Math.min(buf.length, remaining);
            const slice = buf.subarray(0, take);
            buf = buf.subarray(take);
            await writeChunkWithBackpressure(curOutWs, slice);
            remaining -= take;
            if (remaining === 0) {
              await closeCurFile();
              state = padAfter > 0 ? "PAD" : "HEADER";
            }
            continue;
          }

          if (state === "SKIP_DATA") {
            if (buf.length === 0) break;
            const take = Math.min(buf.length, remaining);
            buf = buf.subarray(take);
            remaining -= take;
            if (remaining === 0) {
              state = padAfter > 0 ? "PAD" : "HEADER";
            }
            continue;
          }

          if (state === "PAD") {
            if (buf.length === 0) break;
            const take = Math.min(buf.length, padAfter);
            buf = buf.subarray(take);
            padAfter -= take;
            if (padAfter === 0) {
              state = "HEADER";
            }
            continue;
          }
        }
      }
      await closeCurFile();
    } catch (err) {
      try { if (curOutWs) curOutWs.destroy(); } catch {}
      throw err;
    }
  })();

  await Promise.all([feedPromise, consumePromise]);
  return { fileCount, addedFromCloud, updatedFromCloud, keptLocal };
}

/**
 * Orchestrates per-folder .tar.gz Scratch sync for PUSH / PULL / MERGE.
 * Supports maxPackBytes chunking, sinceMs time-window, and selectedFolders selective sync
 * (with strict zero-deletion of out-of-scope remote entries).
 */
export async function syncScratchBundles({
  mode,
  scratchDir,
  backend = null,
  rcloneExe,
  remoteRoot,
  perfArgs = [],
  scratchConfig = {},
  stageDir,
  maxPackBytes = DEFAULT_MAX_PACK_BYTES,
  sinceMs = 0,
  selectedFolders = null,
  runRcloneAsync = defaultRunRclone,
  log = () => {},
}) {
  const remoteBundlesRoot = `${remoteRoot || ""}/scratch-bundles`;
  const bundleStage = path.join(stageDir, "scratch-bundles-work");
  const uploadDir = path.join(bundleStage, "upload");
  const downloadDir = path.join(bundleStage, "download");
  fs.mkdirSync(uploadDir, { recursive: true });
  fs.mkdirSync(downloadDir, { recursive: true });

  const nowIso = new Date().toISOString();
  const sinceSec = sinceMs > 0 ? Math.floor(sinceMs / 1000) : 0;
  const selectedSet = Array.isArray(selectedFolders) ? new Set(selectedFolders) : null;
  const isPartialScope = sinceSec > 0 || selectedSet !== null;

  const isLocalEntryInScope = (key, entry) => {
    if (selectedSet !== null && !selectedSet.has(key)) return false;
    if (sinceSec > 0) {
      let maxM = 0;
      for (const f of entry.files || []) if (f.mtimeSec > maxM) maxM = f.mtimeSec;
      entry.latestMtimeSec = maxM;
      if (maxM < sinceSec) return false;
    }
    return true;
  };

  const isCloudEntryInScope = (key, cEntry) => {
    if (selectedSet !== null && !selectedSet.has(key)) return false;
    if (sinceSec > 0) {
      const ts = cEntry.latestMtimeSec || (cEntry.updatedAtUtc ? Math.floor(Date.parse(cEntry.updatedAtUtc) / 1000) : 0);
      if (ts > 0 && ts < sinceSec) return false;
    }
    return true;
  };

  const cloudManifest = await tryDownloadManifest({ backend, rcloneExe, remoteBundlesRoot, stageDir: bundleStage, runRclone: runRcloneAsync });
  const cloudEntries = (cloudManifest && cloudManifest.entries) ? cloudManifest.entries : {};

  if (mode === "push") {
    const allLocalEntries = scanScratchEntries(scratchDir, scratchConfig);
    // Zero-deletion rule: when running with a partial scope (time window or folder subset), preserve all untouched cloud entries!
    const nextManifestEntries = isPartialScope ? { ...cloudEntries } : {};
    let uploaded = 0;
    let skipped = 0;
    let totalArchiveBytes = 0;
    let totalStagedFiles = 0;

    for (const [key, entry] of allLocalEntries.entries()) {
      let maxM = 0;
      for (const f of entry.files) if (f.mtimeSec > maxM) maxM = f.mtimeSec;
      entry.latestMtimeSec = maxM;
      if (!isLocalEntryInScope(key, entry)) continue;

      const prev = cloudEntries[key];
      if (prev && prev.fingerprint === entry.fingerprint && prev.archiveFile === entry.archiveFile) {
        nextManifestEntries[key] = prev;
        skipped += 1;
        continue;
      }
      const packed = await stagePackedEntry(entry, uploadDir, {
        maxPackBytes,
        backend,
        remoteBundlesSubpath: "scratch-bundles",
      });
      totalArchiveBytes += packed.archiveBytes;
      totalStagedFiles += packed.stagedParts;
      nextManifestEntries[key] = buildManifestEntry(entry, packed, nowIso);
      uploaded += 1;
    }

    if (uploaded > 0) {
      const mb = (totalArchiveBytes / 1048576).toFixed(2);
      log(`  📦 已打包 ${uploaded} 个变更 Scratch 目录（共 ${mb} MB，${totalStagedFiles} 个上传块，跳过 ${skipped} 个未变目录），正在并发上传...`, "info");
      if (totalStagedFiles > 0) {
        if (backend) {
          await backend.copyDirToRemote(uploadDir, "scratch-bundles", { verbose: true });
        } else {
          await runRcloneAsync(rcloneExe, ["copy", uploadDir, remoteBundlesRoot, ...perfArgs]);
        }
      }
    } else {
      log(`  ✨ 范围内 ${skipped} 个 Scratch 目录指纹与远端一致，跳过上传（0 改动）。`, "ok");
    }

    // Delete stale remote archives/parts no longer referenced by ANY entry in nextManifestEntries
    const keepFiles = new Set();
    for (const e of Object.values(nextManifestEntries)) {
      for (const fn of getEntryRemoteFilenames(e)) keepFiles.add(fn);
    }
    let deleted = 0;
    if (!isPartialScope) {
      for (const prev of Object.values(cloudEntries)) {
        for (const fn of getEntryRemoteFilenames(prev)) {
          if (!keepFiles.has(fn)) {
            try {
              if (backend) await backend.deleteFile(`scratch-bundles/${fn}`);
              else await runRcloneAsync(rcloneExe, ["deletefile", `${remoteBundlesRoot}/${fn}`, "--retries", "1"], { quiet: true });
              deleted += 1;
            } catch {}
          }
        }
      }
    }

    if (uploaded > 0 || deleted > 0 || !cloudManifest) {
      const manifestOut = path.join(bundleStage, MANIFEST_FILENAME);
      fs.writeFileSync(
        manifestOut,
        JSON.stringify({ version: 2, updatedAtUtc: nowIso, entries: nextManifestEntries }, null, 2),
        "utf8"
      );
      if (backend) {
        await backend.uploadFile(manifestOut, `scratch-bundles/${MANIFEST_FILENAME}`, { quiet: true });
      } else {
        await runRcloneAsync(rcloneExe, ["copyto", manifestOut, `${remoteBundlesRoot}/${MANIFEST_FILENAME}`], { quiet: true });
      }
    }

    return { ok: true, mode, uploaded, downloaded: 0, merged: 0, skipped, deleted };
  }

  if (mode === "pull") {
    if (!cloudManifest) {
      return { ok: true, mode, fallbackLegacy: true, uploaded: 0, downloaded: 0, merged: 0, skipped: 0, deleted: 0 };
    }
    fs.mkdirSync(scratchDir, { recursive: true });
    const localEntries = scanScratchEntries(scratchDir, scratchConfig);
    const toDownload = [];
    let skipped = 0;

    for (const [key, cEntry] of Object.entries(cloudEntries)) {
      if (!isCloudEntryInScope(key, cEntry)) continue;
      const lEntry = localEntries.get(key);
      if (lEntry && lEntry.fingerprint === cEntry.fingerprint) {
        skipped += 1;
        continue;
      }
      toDownload.push([key, cEntry]);
    }

    if (toDownload.length > 0) {
      const allRemoteFiles = toDownload.flatMap(([, ce]) => getEntryRemoteFilenames(ce));
      log(`  📦 需要拉取 ${toDownload.length} 个 Scratch 归档（${allRemoteFiles.length} 个块，跳过 ${skipped} 个一致目录）...`, "info");
      await downloadArchivesBatch({
        backend,
        rcloneExe,
        remoteBundlesRoot,
        archiveFiles: allRemoteFiles,
        downloadDir,
        perfArgs,
        runRcloneAsync,
      });
      for (const [, cEntry] of toDownload) {
        const targetDir = resolveSafeEntryTargetDir(scratchDir, cEntry);
        await extractOrMergeEntryStreaming(downloadDir, cEntry, targetDir, { mergeMode: false });
      }
      log(`  ✅ 已校验并解压还原 ${toDownload.length} 个 Scratch 目录（本机 node_modules/.git 与未勾选目录均保持不动）。`, "ok");
    } else {
      log(`  ✨ 范围内 ${skipped} 个 Scratch 目录已与远端完全一致。`, "ok");
    }

    return { ok: true, mode, uploaded: 0, downloaded: toDownload.length, merged: 0, skipped, deleted: 0 };
  }

  if (mode === "merge") {
    fs.mkdirSync(scratchDir, { recursive: true });
    if (!cloudManifest) {
      return { ok: true, mode, fallbackLegacy: true, uploaded: 0, downloaded: 0, merged: 0, skipped: 0, deleted: 0 };
    }

    const localEntries = scanScratchEntries(scratchDir, scratchConfig);
    const allKeys = new Set([...localEntries.keys(), ...Object.keys(cloudEntries)]);
    const mergedManifestEntries = { ...cloudEntries };
    const needDownloadKeys = [];

    for (const key of allKeys) {
      const lEntry = localEntries.get(key) || null;
      const cEntry = cloudEntries[key] || null;
      const inScope = (lEntry && isLocalEntryInScope(key, lEntry)) || (cEntry && isCloudEntryInScope(key, cEntry));
      if (!inScope) continue;
      if (cEntry && (!lEntry || lEntry.fingerprint !== cEntry.fingerprint)) {
        needDownloadKeys.push(key);
      }
    }

    if (needDownloadKeys.length > 0) {
      const allRemoteFiles = needDownloadKeys.flatMap((k) => getEntryRemoteFilenames(cloudEntries[k]));
      log(`  📦 正在并发拉取 ${needDownloadKeys.length} 个远端差异 Scratch 归档（${allRemoteFiles.length} 个块）...`, "info");
      await downloadArchivesBatch({
        backend,
        rcloneExe,
        remoteBundlesRoot,
        archiveFiles: allRemoteFiles,
        downloadDir,
        perfArgs,
        runRcloneAsync,
      });
    }

    let uploaded = 0;
    let downloaded = 0;
    let merged = 0;
    let skipped = 0;
    let totalStagedFiles = 0;

    for (const key of allKeys) {
      const lEntry = localEntries.get(key) || null;
      const cEntry = cloudEntries[key] || null;
      const inScope = (lEntry && isLocalEntryInScope(key, lEntry)) || (cEntry && isCloudEntryInScope(key, cEntry));
      if (!inScope) continue;

      if (lEntry && cEntry && lEntry.fingerprint === cEntry.fingerprint) {
        mergedManifestEntries[key] = cEntry;
        skipped += 1;
        continue;
      }

      if (lEntry && !cEntry) {
        const packed = await stagePackedEntry(lEntry, uploadDir, { maxPackBytes, backend, remoteBundlesSubpath: "scratch-bundles" });
        totalStagedFiles += packed.stagedParts;
        mergedManifestEntries[key] = buildManifestEntry(lEntry, packed, nowIso);
        uploaded += 1;
        continue;
      }

      if (!lEntry && cEntry) {
        const targetDir = resolveSafeEntryTargetDir(scratchDir, cEntry);
        await extractOrMergeEntryStreaming(downloadDir, cEntry, targetDir, { mergeMode: false });
        mergedManifestEntries[key] = cEntry;
        downloaded += 1;
        continue;
      }

      const targetDir = resolveSafeEntryTargetDir(scratchDir, cEntry);
      const mRes = await extractOrMergeEntryStreaming(downloadDir, cEntry, targetDir, { mergeMode: true });
      log(`  🔀 合并 Scratch [${key}]: +${mRes.addedFromCloud} 远端新增, ~${mRes.updatedFromCloud} 远端较新, ${mRes.keptLocal} 保留本机`, "info");

      const refreshed = scanScratchEntries(scratchDir, scratchConfig).get(key);
      if (refreshed) {
        if (refreshed.fingerprint === cEntry.fingerprint) {
          mergedManifestEntries[key] = cEntry;
        } else {
          const packed = await stagePackedEntry(refreshed, uploadDir, { maxPackBytes, backend, remoteBundlesSubpath: "scratch-bundles" });
          totalStagedFiles += packed.stagedParts;
          mergedManifestEntries[key] = buildManifestEntry(refreshed, packed, nowIso);
          uploaded += 1;
        }
      } else {
        mergedManifestEntries[key] = cEntry;
      }
      merged += 1;
    }

    if (uploaded > 0 && totalStagedFiles > 0) {
      log(`  📦 正在并发上传 ${uploaded} 个合并/新增 Scratch 归档（${totalStagedFiles} 个块）...`, "info");
      if (backend) {
        await backend.copyDirToRemote(uploadDir, "scratch-bundles", { verbose: true });
      } else {
        await runRcloneAsync(rcloneExe, ["copy", uploadDir, remoteBundlesRoot, ...perfArgs]);
      }
    }
    if (uploaded > 0 || merged > 0) {
      const manifestOut = path.join(bundleStage, MANIFEST_FILENAME);
      fs.writeFileSync(
        manifestOut,
        JSON.stringify({ version: 2, updatedAtUtc: nowIso, entries: mergedManifestEntries }, null, 2),
        "utf8"
      );
      if (backend) {
        await backend.uploadFile(manifestOut, `scratch-bundles/${MANIFEST_FILENAME}`, { quiet: true });
      } else {
        await runRcloneAsync(rcloneExe, ["copyto", manifestOut, `${remoteBundlesRoot}/${MANIFEST_FILENAME}`], { quiet: true });
      }
    }

    log(`  ✅ Scratch 归档合并完成：上传 ${uploaded}、下载 ${downloaded}、双向合并 ${merged}、跳过一致 ${skipped}。`, "ok");
    return { ok: true, mode, uploaded, downloaded, merged, skipped, deleted: 0 };
  }

  throw new Error(`Unsupported scratch bundle sync mode: ${mode}`);
}

// ---------------------------------------------------------------------------
// Universal Incremental Directory Bundler (Per-Folder or Hash-Sharded .tar.gz)
// Works for attachments, browser-artifacts, Antigravity (brain/conversations/annotations),
// Claude, Codex, Cursor, OpenCode, Kiro across ALL 3 backends (GDrive / R2-S3 / Local Folder).
// ---------------------------------------------------------------------------

const UNIVERSAL_MANIFEST = "bundle-manifest.json";

function walkFilteredFiles(rootDir, compiledFilter) {
  const files = [];
  if (!rootDir || !fs.existsSync(rootDir)) return files;
  const walk = (absDir, relPrefix) => {
    let items;
    try { items = fs.readdirSync(absDir, { withFileTypes: true }); } catch { return; }
    for (const de of items) {
      const full = path.join(absDir, de.name);
      let lst;
      try { lst = fs.lstatSync(full); } catch { continue; }
      if (lst.isSymbolicLink()) continue;
      const rel = relPrefix ? `${relPrefix}/${de.name}` : de.name;
      if (lst.isDirectory()) {
        if (compiledFilter.shouldSkipDir(rel)) continue;
        walk(full, rel);
      } else if (lst.isFile()) {
        if (!compiledFilter.shouldIncludeFile(rel, lst.size)) continue;
        files.push({
          fullPath: full,
          relPath: rel,
          size: lst.size,
          mtimeSec: Math.max(0, Math.floor(lst.mtimeMs / 1000)),
        });
      }
    }
  };
  walk(rootDir, "");
  return files;
}

/**
 * Partition filtered files under localDir into incremental bundle entries.
 * - strategy="per-folder": each top-level folder is 1 bundle; loose root files share "_root_".
 * - strategy="sharded":
 *     - Large individual files (>= largeFileThresholdBytes, default 4 MB) get their OWN isolated
 *       single-file entry so modifying 1 chat never re-uploads untouched huge .pb files!
 *     - Remaining small/medium files: if total <= singleBundleLimitBytes (16 MB), pack into 1
 *       single archive ("shard_all.tar.gz"); otherwise partition deterministically into `shardCount`
 *       (default 8) hash shards ("shard_00.tar.gz" .. "shard_07.tar.gz").
 */
export function scanUniversalBundleEntries(localDir, {
  filter = {},
  strategy = "sharded",
  shardCount = 8,
  singleBundleLimitBytes = 16 * 1024 * 1024,
  largeFileThresholdBytes = 4 * 1024 * 1024,
  maxPackBytes = DEFAULT_MAX_PACK_BYTES,
  sinceMs = 0,
} = {}) {
  const compiled = compileFilter(filter);
  const allFiles = walkFilteredFiles(localDir, compiled);
  const sinceSec = sinceMs > 0 ? Math.floor(sinceMs / 1000) : 0;
  const groups = new Map();

  if (strategy === "per-folder") {
    for (const f of allFiles) {
      const slashIdx = f.relPath.indexOf("/");
      const key = slashIdx > 0 ? `dir:${f.relPath.slice(0, slashIdx)}` : "root";
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(f);
    }
    // Filter whole folders by latestMtimeSec when sinceSec > 0 so an active conversation stays intact
    if (sinceSec > 0) {
      for (const [key, files] of groups.entries()) {
        let maxM = 0;
        for (const f of files) if (f.mtimeSec > maxM) maxM = f.mtimeSec;
        if (maxM < sinceSec) groups.delete(key);
      }
    }
  } else {
    const smallFiles = [];
    let smallBytes = 0;
    const effectiveLarge = Math.min(largeFileThresholdBytes, Math.max(1024 * 1024, Math.floor(maxPackBytes / 2)));
    for (const f of allFiles) {
      if (sinceSec > 0 && f.mtimeSec < sinceSec) continue;
      if (effectiveLarge > 0 && f.size >= effectiveLarge) {
        const key = `file:${f.relPath}`;
        groups.set(key, [f]);
      } else {
        smallFiles.push(f);
        smallBytes += f.size;
      }
    }
    if (smallFiles.length > 0) {
      const singleCap = Math.min(singleBundleLimitBytes, Math.floor(maxPackBytes * 0.75));
      if (smallBytes <= singleCap && smallFiles.length <= 24) {
        groups.set("shard:all", smallFiles);
      } else {
        const minShardsForCap = Math.ceil(smallBytes / Math.max(1024 * 1024, Math.floor(maxPackBytes * 0.65)));
        const nShards = Math.max(2, Math.min(64, Math.max(shardCount, minShardsForCap)));
        for (const f of smallFiles) {
          const h = crypto.createHash("sha256").update(f.relPath, "utf8").digest();
          const idx = h.readUInt32BE(0) % nShards;
          const key = `shard:${String(idx).padStart(2, "0")}`;
          if (!groups.has(key)) groups.set(key, []);
          groups.get(key).push(f);
        }
      }
    }
  }

  const entries = new Map();
  for (const [key, files] of groups.entries()) {
    files.sort(codepointSort);
    let rawBytes = 0;
    let latestMtimeSec = 0;
    for (const f of files) {
      rawBytes += f.size;
      if (f.mtimeSec > latestMtimeSec) latestMtimeSec = f.mtimeSec;
    }
    entries.set(key, {
      key,
      archiveFile: makeSafeArchiveName(key),
      files,
      fileCount: files.length,
      rawBytes,
      latestMtimeSec,
      fingerprint: computeFilesFingerprint(files),
    });
  }
  return entries;
}

export async function syncBundledDir({
  mode,
  localDir,
  remoteBundleSubpath,
  backend,
  filter = {},
  strategy = "sharded",
  shardCount = 8,
  largeFileThresholdBytes = 4 * 1024 * 1024,
  maxPackBytes = DEFAULT_MAX_PACK_BYTES,
  sinceMs = 0,
  stageDir,
  label = "",
  log = () => {},
}) {
  const tag = label || remoteBundleSubpath;
  const workDir = path.join(stageDir, `bundle-${crypto.randomBytes(4).toString("hex")}`);
  const uploadDir = path.join(workDir, "upload");
  const downloadDir = path.join(workDir, "download");
  fs.mkdirSync(uploadDir, { recursive: true });
  fs.mkdirSync(downloadDir, { recursive: true });

  const nowIso = new Date().toISOString();
  const sinceSec = sinceMs > 0 ? Math.floor(sinceMs / 1000) : 0;
  const isPartialScope = sinceSec > 0;
  const manifestRemote = `${remoteBundleSubpath}/${UNIVERSAL_MANIFEST}`;
  const tmpCloudManifest = path.join(workDir, `cloud-${UNIVERSAL_MANIFEST}`);
  let cloudManifest = null;
  try {
    const ok = await backend.downloadFile(manifestRemote, tmpCloudManifest, { optional: true, quiet: true });
    if (ok && fs.existsSync(tmpCloudManifest)) {
      const parsed = JSON.parse(fs.readFileSync(tmpCloudManifest, "utf8"));
      if (parsed && typeof parsed === "object" && parsed.entries && typeof parsed.entries === "object") {
        cloudManifest = parsed;
      }
    }
  } catch {}

  const cloudEntries = (cloudManifest && cloudManifest.entries) ? cloudManifest.entries : {};
  const scanOpts = { filter, strategy, shardCount, largeFileThresholdBytes, maxPackBytes, sinceMs };

  const isCloudEntryInScope = (cEntry) => {
    if (sinceSec <= 0) return true;
    const ts = cEntry.latestMtimeSec || (cEntry.updatedAtUtc ? Math.floor(Date.parse(cEntry.updatedAtUtc) / 1000) : 0);
    return ts === 0 || ts >= sinceSec;
  };

  const stageOne = async (entry) => {
    const level = (entry.fileCount === 1 && entry.rawBytes >= largeFileThresholdBytes) ? 1 : 3;
    return stagePackedEntry(entry, uploadDir, {
      maxPackBytes,
      backend,
      remoteBundlesSubpath: remoteBundleSubpath,
      level,
    });
  };

  const makeEntryMeta = (entry, packed) => ({
    key: entry.key,
    archiveFile: entry.archiveFile,
    fingerprint: entry.fingerprint,
    fileCount: entry.fileCount,
    rawBytes: entry.rawBytes,
    archiveBytes: packed.archiveBytes,
    archiveSha256: packed.fullSha256 || "",
    parts: packed.chunked ? packed.partsMeta : undefined,
    latestMtimeSec: entry.latestMtimeSec || 0,
    updatedAtUtc: nowIso,
  });

  if (mode === "push") {
    const localEntries = scanUniversalBundleEntries(localDir, scanOpts);
    // Zero-deletion safety: when sinceMs > 0, preserve all untouched out-of-window entries in cloud manifest!
    const nextManifestEntries = isPartialScope ? { ...cloudEntries } : {};
    let uploaded = 0;
    let skipped = 0;
    let totalBytes = 0;
    let totalFilesPacked = 0;
    let totalStagedParts = 0;
    let resumedParts = 0;

    for (const [key, entry] of localEntries.entries()) {
      const prev = cloudEntries[key];
      if (prev && prev.fingerprint === entry.fingerprint && prev.archiveFile === entry.archiveFile) {
        nextManifestEntries[key] = prev;
        skipped += 1;
        continue;
      }
      const packed = await stageOne(entry);
      totalBytes += packed.archiveBytes;
      totalFilesPacked += entry.fileCount;
      totalStagedParts += packed.stagedParts;
      resumedParts += packed.skippedParts;
      nextManifestEntries[key] = makeEntryMeta(entry, packed);
      uploaded += 1;
    }

    if (uploaded > 0) {
      const mb = (totalBytes / 1048576).toFixed(2);
      const resumeNote = resumedParts > 0 ? `，断点续传跳过 ${resumedParts} 个已传块` : "";
      log(`  📦 [${tag}] 已打包 ${totalFilesPacked} 个文件为 ${uploaded} 个分区包（${totalStagedParts} 个 ≤${Math.round(maxPackBytes / 1048576)}MB 块，共 ${mb} MB，跳过 ${skipped} 个未变包${resumeNote}），正在极速上传...`, "info");
      if (totalStagedParts > 0) {
        await backend.copyDirToRemote(uploadDir, remoteBundleSubpath, { verbose: true });
      }
    } else {
      log(`  ✨ [${tag}] 范围内 ${skipped} 个分区包指纹与远端一致，0 改动跳过。`, "ok");
    }

    const keepFiles = new Set();
    for (const e of Object.values(nextManifestEntries)) {
      for (const fn of getEntryRemoteFilenames(e)) keepFiles.add(fn);
    }
    let deleted = 0;
    if (!isPartialScope) {
      for (const prev of Object.values(cloudEntries)) {
        for (const fn of getEntryRemoteFilenames(prev)) {
          if (!keepFiles.has(fn)) {
            try {
              await backend.deleteFile(`${remoteBundleSubpath}/${fn}`);
              deleted += 1;
            } catch {}
          }
        }
      }
    }

    if (uploaded > 0 || deleted > 0 || !cloudManifest) {
      const manifestOut = path.join(workDir, UNIVERSAL_MANIFEST);
      fs.writeFileSync(
        manifestOut,
        JSON.stringify({ version: 2, strategy, maxPackBytes, updatedAtUtc: nowIso, entries: nextManifestEntries }, null, 2),
        "utf8"
      );
      await backend.uploadFile(manifestOut, manifestRemote, { quiet: true });
    }

    return { ok: true, mode, uploaded, downloaded: 0, merged: 0, skipped, deleted };
  }

  if (mode === "pull") {
    if (!cloudManifest) {
      return { ok: true, mode, fallbackLegacy: true, uploaded: 0, downloaded: 0, merged: 0, skipped: 0, deleted: 0 };
    }
    fs.mkdirSync(localDir, { recursive: true });
    const localEntries = scanUniversalBundleEntries(localDir, scanOpts);
    const toDownload = [];
    let skipped = 0;

    for (const [key, cEntry] of Object.entries(cloudEntries)) {
      if (!isCloudEntryInScope(cEntry)) continue;
      const lEntry = localEntries.get(key);
      if (lEntry && lEntry.fingerprint === cEntry.fingerprint) {
        skipped += 1;
        continue;
      }
      toDownload.push(cEntry);
    }

    if (toDownload.length > 0) {
      const allRemoteFiles = toDownload.flatMap(getEntryRemoteFilenames);
      log(`  📦 [${tag}] 正在极速拉取 ${toDownload.length} 个变更分区包（${allRemoteFiles.length} 个块，跳过 ${skipped} 个一致包）...`, "info");
      if (allRemoteFiles.length === 1) {
        await backend.downloadFile(`${remoteBundleSubpath}/${allRemoteFiles[0]}`, path.join(downloadDir, allRemoteFiles[0]));
      } else {
        await backend.copyDirFromRemote(remoteBundleSubpath, downloadDir, { filter: { includeFiles: allRemoteFiles }, verbose: true });
      }
      for (const cEntry of toDownload) {
        await extractOrMergeEntryStreaming(downloadDir, cEntry, localDir, { mergeMode: false });
      }
      log(`  ✅ [${tag}] 已通过 SHA-256 校验并解压还原 ${toDownload.length} 个分区包。`, "ok");
    } else {
      log(`  ✨ [${tag}] 范围内 ${skipped} 个分区包已与远端完全一致。`, "ok");
    }

    return { ok: true, mode, uploaded: 0, downloaded: toDownload.length, merged: 0, skipped, deleted: 0 };
  }

  if (mode === "merge") {
    fs.mkdirSync(localDir, { recursive: true });
    if (!cloudManifest) {
      return { ok: true, mode, fallbackLegacy: true, uploaded: 0, downloaded: 0, merged: 0, skipped: 0, deleted: 0 };
    }
    const localEntries = scanUniversalBundleEntries(localDir, scanOpts);
    const allKeys = new Set([...localEntries.keys(), ...Object.keys(cloudEntries)]);
    const needDownload = [];
    for (const key of allKeys) {
      const lEntry = localEntries.get(key) || null;
      const cEntry = cloudEntries[key] || null;
      if (!lEntry && cEntry && !isCloudEntryInScope(cEntry)) continue;
      if (cEntry && (!lEntry || lEntry.fingerprint !== cEntry.fingerprint)) {
        if (isCloudEntryInScope(cEntry)) needDownload.push(cEntry);
      }
    }

    if (needDownload.length > 0) {
      const allRemoteFiles = needDownload.flatMap(getEntryRemoteFilenames);
      log(`  📦 [${tag}] 正在并发拉取 ${needDownload.length} 个差异分区包（${allRemoteFiles.length} 个块）...`, "info");
      if (allRemoteFiles.length === 1) {
        await backend.downloadFile(`${remoteBundleSubpath}/${allRemoteFiles[0]}`, path.join(downloadDir, allRemoteFiles[0]));
      } else {
        await backend.copyDirFromRemote(remoteBundleSubpath, downloadDir, { filter: { includeFiles: allRemoteFiles }, verbose: true });
      }
    }

    const mergedManifestEntries = { ...cloudEntries };
    let uploaded = 0;
    let downloaded = 0;
    let merged = 0;
    let skipped = 0;
    let totalStagedParts = 0;
    const mergedKeys = new Set();

    for (const key of allKeys) {
      const lEntry = localEntries.get(key) || null;
      const cEntry = cloudEntries[key] || null;
      if (!lEntry && cEntry && !isCloudEntryInScope(cEntry)) continue;

      if (lEntry && cEntry && lEntry.fingerprint === cEntry.fingerprint) {
        mergedManifestEntries[key] = cEntry;
        skipped += 1;
        continue;
      }
      if (lEntry && !cEntry) {
        const packed = await stageOne(lEntry);
        totalStagedParts += packed.stagedParts;
        mergedManifestEntries[key] = makeEntryMeta(lEntry, packed);
        uploaded += 1;
        continue;
      }
      if (!lEntry && cEntry) {
        await extractOrMergeEntryStreaming(downloadDir, cEntry, localDir, { mergeMode: false });
        mergedManifestEntries[key] = cEntry;
        downloaded += 1;
        continue;
      }
      if (!isCloudEntryInScope(cEntry)) {
        // Local has newer in-window file for this key; keep existing cloud entry merged cleanly
        const packed = await stageOne(lEntry);
        totalStagedParts += packed.stagedParts;
        mergedManifestEntries[key] = makeEntryMeta(lEntry, packed);
        uploaded += 1;
        continue;
      }

      await extractOrMergeEntryStreaming(downloadDir, cEntry, localDir, { mergeMode: true });
      mergedKeys.add(key);
      merged += 1;
    }

    if (mergedKeys.size > 0) {
      const refreshedEntries = scanUniversalBundleEntries(localDir, scanOpts);
      for (const key of mergedKeys) {
        const rEntry = refreshedEntries.get(key);
        const cEntry = cloudEntries[key];
        if (rEntry) {
          if (cEntry && rEntry.fingerprint === cEntry.fingerprint) {
            mergedManifestEntries[key] = cEntry;
          } else {
            const packed = await stageOne(rEntry);
            totalStagedParts += packed.stagedParts;
            mergedManifestEntries[key] = makeEntryMeta(rEntry, packed);
            uploaded += 1;
          }
        } else if (cEntry) {
          mergedManifestEntries[key] = cEntry;
        }
      }
    }

    if (uploaded > 0 && totalStagedParts > 0) {
      log(`  📦 [${tag}] 正在上传 ${uploaded} 个合并/新增分区包（${totalStagedParts} 个块）...`, "info");
      await backend.copyDirToRemote(uploadDir, remoteBundleSubpath, { verbose: true });
    }
    if (uploaded > 0 || merged > 0) {
      const manifestOut = path.join(workDir, UNIVERSAL_MANIFEST);
      fs.writeFileSync(
        manifestOut,
        JSON.stringify({ version: 2, strategy, maxPackBytes, updatedAtUtc: nowIso, entries: mergedManifestEntries }, null, 2),
        "utf8"
      );
      await backend.uploadFile(manifestOut, manifestRemote, { quiet: true });
    }

    log(`  ✅ [${tag}] 分区合并完成：上传 ${uploaded}、下载 ${downloaded}、双向合并 ${merged}、跳过一致 ${skipped}。`, "ok");
    return { ok: true, mode, uploaded, downloaded, merged, skipped, deleted: 0 };
  }

  throw new Error(`Unsupported syncBundledDir mode: ${mode}`);
}
const T3_USERDATA = path.join(T3_ROOT, "userdata");
const T3_SCRATCH = path.join(T3_ROOT, "scratch");
const LOCAL_STATE_FILE = path.join(T3_ROOT, "sync-local-state.json");
const LOCAL_BACKUP_ROOT = path.join(T3_ROOT, "sync-backups");
const LOOM_RUNTIME_FILE = path.join(T3_ROOT, "loom-runtime.json");
const RCLONE_CONF_DIR = path.join(APPDATA, "rclone");

const CONFIG_PS1_PATH = path.join(__dirname, "t3-gdrive-config.ps1");
const PREFS_JSON_PATH = path.join(__dirname, "t3-sync-ui-prefs.json");
const MERGE_SCRIPT_PATH = path.join(__dirname, "t3-merge-db.mjs");
const UI_HTML_PATH = path.join(__dirname, "t3-sync-ui.html");
const VERSION_JSON_PATH = path.join(__dirname, "version.json");
const UPDATE_BACKUP_ROOT = path.join(__dirname, "_update-backups");

// Strict program-file allowlist for in-app self-updater (5 ultra-slim files).
// NEVER includes user settings, credentials, or rclone.conf.
const UPDATER_ALLOWED_FILES = new Set([
  "version.json",
  "t3-sync-ui-server.mjs",
  "t3-sync-ui.html",
  "t3-merge-db.mjs",
  "T3-Loom.bat",
]);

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

const SKILL_EXCLUDES = [
  "**/*secret*",
  "**/*token*",
  "**/*auth*",
  "**/*credential*",
  "**/.env",
  "**/.env.*",
  "**/node_modules/**",
  "**/.git/**",
  "**/cache/**",
  "**/logs/**",
  "**/log/**",
  "**/tmp/**",
  "**/temp/**",
  "**/__pycache__/**",
  "**/bin/**",
  "**/*.log",
  "**/*.tmp",
];

const UNIFIABLE_SKILL_IDS = new Set([
  "gemini-config-skills",
  "claude-skills",
  "codex-skills",
  "kiro-skills",
]);

const SKILLS_LINKS_META_NAME = "__skills-links.json";

export function getSkillSyncSources(homeDir = USER_PROFILE, userdataDir = T3_USERDATA) {
  return {
    dirs: [
      // Master cross-agent skills folder FIRST so canonical realpath deduplication prefers it
      { id: "agents-skills", label: "~/.agents/skills", local: path.join(homeDir, ".agents", "skills"), isSkillRoot: true, isMasterSkillRoot: true },
      { id: "gemini-config-skills", label: "~/.gemini/config/skills", local: path.join(homeDir, ".gemini", "config", "skills"), isSkillRoot: true },
      { id: "gemini-config-plugins", label: "~/.gemini/config/plugins", local: path.join(homeDir, ".gemini", "config", "plugins"), isSkillRoot: true },
      { id: "gemini-config-rules", label: "~/.gemini/config/rules", local: path.join(homeDir, ".gemini", "config", "rules") },
      { id: "gemini-config-hooks", label: "~/.gemini/config/hooks", local: path.join(homeDir, ".gemini", "config", "hooks") },
      { id: "gemini-config-workflows", label: "~/.gemini/config/workflows", local: path.join(homeDir, ".gemini", "config", "workflows") },
      { id: "gemini-antigravity-skills", label: "~/.gemini/antigravity/skills", local: path.join(homeDir, ".gemini", "antigravity", "skills"), isSkillRoot: true },
      { id: "gemini-antigravity-workflows", label: "~/.gemini/antigravity/global_workflows", local: path.join(homeDir, ".gemini", "antigravity", "global_workflows") },
      { id: "gemini-antigravity-rules", label: "~/.gemini/antigravity/rules", local: path.join(homeDir, ".gemini", "antigravity", "rules") },
      { id: "agents-rules", label: "~/.agents/rules", local: path.join(homeDir, ".agents", "rules") },
      { id: "claude-skills", label: "~/.claude/skills", local: path.join(homeDir, ".claude", "skills"), isSkillRoot: true },
      { id: "claude-commands", label: "~/.claude/commands", local: path.join(homeDir, ".claude", "commands") },
      { id: "claude-agents", label: "~/.claude/agents", local: path.join(homeDir, ".claude", "agents") },
      { id: "codex-skills", label: "~/.codex/skills", local: path.join(homeDir, ".codex", "skills"), isSkillRoot: true },
      { id: "cursor-skills", label: "~/.cursor/skills", local: path.join(homeDir, ".cursor", "skills"), isSkillRoot: true },
      { id: "cursor-rules", label: "~/.cursor/rules", local: path.join(homeDir, ".cursor", "rules") },
      { id: "kiro-skills", label: "~/.kiro/skills", local: path.join(homeDir, ".kiro", "skills"), isSkillRoot: true },
      { id: "kiro-powers", label: "~/.kiro/powers", local: path.join(homeDir, ".kiro", "powers"), isSkillRoot: true },
      { id: "t3-themes", label: "~/.t3/userdata/themes", local: path.join(userdataDir, "themes") },
    ],
    files: [
      { id: "gemini-GEMINI.md", label: "~/.gemini/GEMINI.md", local: path.join(homeDir, ".gemini", "GEMINI.md") },
      { id: "gemini-config-GEMINI.md", label: "~/.gemini/config/GEMINI.md", local: path.join(homeDir, ".gemini", "config", "GEMINI.md") },
      { id: "gemini-config-AGENTS.md", label: "~/.gemini/config/AGENTS.md", local: path.join(homeDir, ".gemini", "config", "AGENTS.md") },
      { id: "gemini-config-skills.json", label: "~/.gemini/config/skills.json", local: path.join(homeDir, ".gemini", "config", "skills.json") },
      { id: "gemini-config-plugins.json", label: "~/.gemini/config/plugins.json", local: path.join(homeDir, ".gemini", "config", "plugins.json") },
      { id: "gemini-config-rules.json", label: "~/.gemini/config/rules.json", local: path.join(homeDir, ".gemini", "config", "rules.json") },
      { id: "gemini-config-hooks.json", label: "~/.gemini/config/hooks.json", local: path.join(homeDir, ".gemini", "config", "hooks.json") },
      { id: "claude-CLAUDE.md", label: "~/.claude/CLAUDE.md", local: path.join(homeDir, ".claude", "CLAUDE.md") },
      { id: "codex-AGENTS.md", label: "~/.codex/AGENTS.md", local: path.join(homeDir, ".codex", "AGENTS.md") },
    ],
  };
}

function resolveCanonicalPath(p) {
  try {
    const rp = fs.realpathSync.native ? fs.realpathSync.native(p) : fs.realpathSync(p);
    return process.platform === "win32" ? path.resolve(rp).toLowerCase() : path.resolve(rp);
  } catch {
    return null;
  }
}

function isDirLinkOrJunction(p) {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

function detectLocalSkillJunctions(sources) {
  const master = sources.dirs.find((d) => d.id === "agents-skills");
  const masterReal = master ? resolveCanonicalPath(master.local) : null;
  if (!masterReal) return [];
  const linkedIds = [];
  for (const d of sources.dirs) {
    if (!UNIFIABLE_SKILL_IDS.has(d.id)) continue;
    if (!isDirLinkOrJunction(d.local)) continue;
    const real = resolveCanonicalPath(d.local);
    if (real && real === masterReal) linkedIds.push(d.id);
  }
  return linkedIds;
}

export function ensureUnifiedSkillJunctions(sources, requestedIds = [...UNIFIABLE_SKILL_IDS], { log = logInfo } = {}) {
  const master = sources.dirs.find((d) => d.id === "agents-skills");
  if (!master) return { createdLinks: [], migratedFiles: 0 };
  fs.mkdirSync(master.local, { recursive: true });
  const masterReal = resolveCanonicalPath(master.local);

  const safeIds = requestedIds.filter((id) => UNIFIABLE_SKILL_IDS.has(id));
  const createdLinks = [];
  let migratedFiles = 0;

  for (const id of safeIds) {
    const dirSrc = sources.dirs.find((d) => d.id === id);
    if (!dirSrc) continue;
    const linkPath = dirSrc.local;
    const alreadyLink = isDirLinkOrJunction(linkPath);
    const curReal = resolveCanonicalPath(linkPath);

    // Already linked to ~/.agents/skills
    if (alreadyLink && curReal && curReal === masterReal) continue;

    try {
      if (alreadyLink) {
        // Broken or differently-targeted link: remove link only (never touches link target!)
        fs.unlinkSync(linkPath);
      } else if (fs.existsSync(linkPath)) {
        const st = fs.lstatSync(linkPath);
        if (st.isDirectory()) {
          // Zero-loss migration: merge every existing file into master ~/.agents/skills before replacing with junction
          const moved = applyStagedDirToLocal(linkPath, master.local, { overwriteOlderOnly: true });
          migratedFiles += moved;
          fs.rmSync(linkPath, { recursive: true, force: true });
        } else {
          continue;
        }
      }
      fs.mkdirSync(path.dirname(linkPath), { recursive: true });
      fs.symlinkSync(master.local, linkPath, process.platform === "win32" ? "junction" : "dir");
      createdLinks.push(dirSrc.label);
    } catch (err) {
      log(`  ⚠️ 无法为 ${dirSrc.label} 创建统一链接：${err.message || err}`, "warn");
    }
  }

  if (createdLinks.length > 0) {
    log(`  🔗 已自动统一链接到 ~/.agents/skills：${createdLinks.join(", ")}${migratedFiles > 0 ? `（安全迁移 ${migratedFiles} 个已有文件，零丢失）` : ""}`, "ok");
  }
  return { createdLinks, migratedFiles };
}

function skillFilterSpec() {
  return {
    rules: SKILL_EXCLUDES.map((pattern) => ({ action: "exclude", pattern })),
  };
}

function copyFilePreservingMtime(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  const st = fs.statSync(src);
  try { fs.utimesSync(dst, st.atime, st.mtime); } catch {}
}

function stageFilteredDir(srcDir, dstDir, filterSpec) {
  if (!fs.existsSync(srcDir)) return { fileCount: 0, totalBytes: 0 };
  const compiled = compileFilter(filterSpec);
  let fileCount = 0;
  let totalBytes = 0;

  function walk(absDir, relPrefix) {
    let entries;
    try { entries = fs.readdirSync(absDir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      const abs = path.join(absDir, ent.name);
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (compiled.shouldSkipDir(rel)) continue;
        walk(abs, rel);
      } else if (ent.isFile()) {
        let st;
        try { st = fs.statSync(abs); } catch { continue; }
        if (!compiled.shouldIncludeFile(rel, st.size)) continue;
        copyFilePreservingMtime(abs, path.join(dstDir, ...rel.split("/")));
        fileCount++;
        totalBytes += st.size;
      }
    }
  }
  walk(srcDir, "");
  return { fileCount, totalBytes };
}

function applyStagedDirToLocal(stagedDir, targetDir, { overwriteOlderOnly = false } = {}) {
  if (!fs.existsSync(stagedDir)) return 0;
  let applied = 0;

  function walk(absDir, relPrefix) {
    let entries;
    try { entries = fs.readdirSync(absDir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      const abs = path.join(absDir, ent.name);
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        walk(abs, rel);
      } else if (ent.isFile()) {
        const dst = path.join(targetDir, ...rel.split("/"));
        const srcSt = fs.statSync(abs);
        const srcMsec = Math.floor(srcSt.mtimeMs / 1000);
        if (fs.existsSync(dst)) {
          const dstSt = fs.statSync(dst);
          const dstMsec = Math.floor(dstSt.mtimeMs / 1000);
          if (overwriteOlderOnly) {
            if (dstMsec >= srcMsec) continue;
          } else {
            if (dstSt.size === srcSt.size && dstMsec === srcMsec) continue;
          }
        }
        copyFilePreservingMtime(abs, dst);
        applied++;
      }
    }
  }
  walk(stagedDir, "");
  return applied;
}

export async function syncSkillsBundle({
  mode,
  backend,
  cfg = defaultConfig(),
  stageDir,
  homeDir = USER_PROFILE,
  userdataDir = T3_USERDATA,
  log = logInfo,
}) {
  const sources = getSkillSyncSources(homeDir, userdataDir);
  const filter = skillFilterSpec();
  const stageSkillsRoot = path.join(stageDir, `skills-tree-${crypto.randomBytes(3).toString("hex")}`);
  fs.mkdirSync(stageSkillsRoot, { recursive: true });

  const localLinkedIds = detectLocalSkillJunctions(sources);
  const seenRealPaths = new Set();
  let stagedLocalFiles = 0;
  let dedupedJunctionCount = 0;

  for (const dirSrc of sources.dirs) {
    if (!fs.existsSync(dirSrc.local)) continue;
    const real = resolveCanonicalPath(dirSrc.local);
    if (real && seenRealPaths.has(real)) {
      dedupedJunctionCount++;
      continue;
    }
    if (real) seenRealPaths.add(real);
    const dst = path.join(stageSkillsRoot, dirSrc.id);
    const r = stageFilteredDir(dirSrc.local, dst, filter);
    stagedLocalFiles += r.fileCount;
    if (r.fileCount === 0 && fs.existsSync(dst)) {
      fs.rmSync(dst, { recursive: true, force: true });
    }
  }

  const globalFilesStage = path.join(stageSkillsRoot, "global-files");
  for (const fileSrc of sources.files) {
    if (!fs.existsSync(fileSrc.local)) continue;
    try {
      const st = fs.statSync(fileSrc.local);
      if (!st.isFile()) continue;
      copyFilePreservingMtime(fileSrc.local, path.join(globalFilesStage, fileSrc.id));
      stagedLocalFiles++;
    } catch {}
  }

  // Record unified junction metadata (deterministic mtime so unchanged pushes upload 0 bytes)
  const writeLinksMeta = (linkedIds) => {
    if (!linkedIds || linkedIds.length === 0) return;
    fs.mkdirSync(globalFilesStage, { recursive: true });
    const metaPath = path.join(globalFilesStage, SKILLS_LINKS_META_NAME);
    const payload = JSON.stringify({ version: 1, unifyToAgentsSkills: true, linkedIds: [...new Set(linkedIds)].sort() }, null, 2) + "\n";
    fs.writeFileSync(metaPath, payload, "utf8");
    const fixedTime = new Date("2026-01-01T00:00:00Z");
    try { fs.utimesSync(metaPath, fixedTime, fixedTime); } catch {}
  };

  if (localLinkedIds.length > 0 && cfg.unifySkillsJunctions !== false) {
    writeLinksMeta(localLinkedIds);
  }

  if (dedupedJunctionCount > 0) {
    log(`  🔗 检测到 ${dedupedJunctionCount} 个共享软链接目录（已自动物理路径去重，绝不重复打包）。`, "info");
  }

  const maxPackBytes = getMaxPackBytes(cfg);
  if (mode === "push") {
    if (stagedLocalFiles === 0) {
      log("  ℹ️ 本机暂未发现自定义全局 Skills / Rules / Plugins。", "info");
      return { stagedLocalFiles: 0, appliedFiles: 0, dedupedJunctionCount, createdLinks: [] };
    }
    const res = await syncBundledDir({
      mode: "push",
      localDir: stageSkillsRoot,
      remoteBundleSubpath: "skills-bundles",
      backend,
      strategy: "per-folder",
      maxPackBytes,
      sinceMs: 0,
      stageDir,
      label: "Global Skills",
      log,
    });
    return { ...res, stagedLocalFiles, appliedFiles: 0, dedupedJunctionCount, createdLinks: [] };
  }

  const res = await syncBundledDir({
    mode,
    localDir: stageSkillsRoot,
    remoteBundleSubpath: "skills-bundles",
    backend,
    strategy: "per-folder",
    maxPackBytes,
    sinceMs: 0,
    stageDir,
    label: "Global Skills",
    log,
  });

  if (mode === "merge" && res.fallbackLegacy) {
    if (stagedLocalFiles > 0) {
      log("  ℹ️ 远端尚无 Skills 归档，正在首次上传本机全局 Skills / Rules / Plugins...", "info");
      await syncBundledDir({
        mode: "push",
        localDir: stageSkillsRoot,
        remoteBundleSubpath: "skills-bundles",
        backend,
        strategy: "per-folder",
        maxPackBytes,
        sinceMs: 0,
        stageDir,
        label: "Global Skills",
        log,
      });
    }
    return { ...res, stagedLocalFiles, appliedFiles: 0, dedupedJunctionCount, createdLinks: [] };
  }

  // Check if remote or local requests unified ~/.agents/skills directory junctions
  let remoteLinksMeta = null;
  const stagedLinksMetaPath = path.join(globalFilesStage, SKILLS_LINKS_META_NAME);
  if (fs.existsSync(stagedLinksMetaPath)) {
    try { remoteLinksMeta = JSON.parse(fs.readFileSync(stagedLinksMetaPath, "utf8")); } catch {}
  }

  let createdLinks = [];
  let migratedFiles = 0;
  const shouldUnify =
    cfg.unifySkillsJunctions !== false &&
    ((remoteLinksMeta && remoteLinksMeta.unifyToAgentsSkills) || localLinkedIds.length > 0);
  if (shouldUnify) {
    const requestedIds = Array.isArray(remoteLinksMeta?.linkedIds) && remoteLinksMeta.linkedIds.length > 0
      ? [...new Set([...remoteLinksMeta.linkedIds, ...localLinkedIds])]
      : (localLinkedIds.length > 0 ? localLinkedIds : [...UNIFIABLE_SKILL_IDS]);
    const uRes = ensureUnifiedSkillJunctions(sources, requestedIds, { log });
    createdLinks = uRes.createdLinks;
    migratedFiles = uRes.migratedFiles;
  }

  // Apply staged directories back to local with canonical-path anti-overwrite protection:
  // if multiple legacy bundles target the same junction realpath, newer mtime ALWAYS wins!
  let appliedFiles = 0;
  const appliedRealPaths = new Set();
  for (const dirSrc of sources.dirs) {
    const stagedSub = path.join(stageSkillsRoot, dirSrc.id);
    if (!fs.existsSync(stagedSub)) continue;
    const preReal = resolveCanonicalPath(dirSrc.local) || path.resolve(dirSrc.local).toLowerCase();
    const overwriteOlderOnly = mode === "merge" || appliedRealPaths.has(preReal);
    appliedFiles += applyStagedDirToLocal(stagedSub, dirSrc.local, { overwriteOlderOnly });
    const postReal = resolveCanonicalPath(dirSrc.local) || preReal;
    appliedRealPaths.add(postReal);
  }
  for (const fileSrc of sources.files) {
    const stagedFile = path.join(globalFilesStage, fileSrc.id);
    if (!fs.existsSync(stagedFile)) continue;
    const srcSt = fs.statSync(stagedFile);
    const srcMsec = Math.floor(srcSt.mtimeMs / 1000);
    if (fs.existsSync(fileSrc.local)) {
      const dstSt = fs.statSync(fileSrc.local);
      const dstMsec = Math.floor(dstSt.mtimeMs / 1000);
      if (mode === "merge") {
        if (dstMsec >= srcMsec) continue;
      } else {
        if (dstSt.size === srcSt.size && dstMsec === srcMsec) continue;
      }
    }
    copyFilePreservingMtime(stagedFile, fileSrc.local);
    appliedFiles++;
  }

  // If MERGE unified previously-separate real folders into ~/.agents/skills, push the unified master back to remote!
  if (mode === "merge" && migratedFiles > 0) {
    const master = sources.dirs.find((d) => d.id === "agents-skills");
    if (master && fs.existsSync(master.local)) {
      for (const linkedId of UNIFIABLE_SKILL_IDS) {
        const dupSub = path.join(stageSkillsRoot, linkedId);
        if (fs.existsSync(dupSub)) fs.rmSync(dupSub, { recursive: true, force: true });
      }
      const masterStage = path.join(stageSkillsRoot, "agents-skills");
      fs.rmSync(masterStage, { recursive: true, force: true });
      stageFilteredDir(master.local, masterStage, filter);
      writeLinksMeta(detectLocalSkillJunctions(sources));
      await syncBundledDir({
        mode: "push",
        localDir: stageSkillsRoot,
        remoteBundleSubpath: "skills-bundles",
        backend,
        strategy: "per-folder",
        maxPackBytes,
        sinceMs: 0,
        stageDir,
        label: "Global Skills (Unified)",
        log,
      });
    }
  }

  if (appliedFiles > 0) {
    log(`  🧩 全局 Skills / Rules / Plugins 已写入本机 ${appliedFiles} 个更新文件。`, "ok");
  }
  return { ...res, stagedLocalFiles, appliedFiles, dedupedJunctionCount, createdLinks, migratedFiles };
}

export function cleanupObsoleteLegacyFiles(targetDir = __dirname) {
  const cfgPs1 = path.join(targetDir, "t3-gdrive-config.ps1");
  const prefsJson = path.join(targetDir, "t3-sync-ui-prefs.json");
  // Migrate any legacy settings from t3-gdrive-config.ps1 into t3-sync-ui-prefs.json before deleting it
  if (fs.existsSync(cfgPs1) && !fs.existsSync(prefsJson) && path.resolve(targetDir) === path.resolve(__dirname)) {
    try {
      const migrated = loadConfig();
      fs.writeFileSync(prefsJson, JSON.stringify(migrated, null, 2), "utf8");
    } catch {}
  }
  const removed = [];
  for (const name of OBSOLETE_LEGACY_FILES) {
    const full = path.join(targetDir, name);
    if (fs.existsSync(full)) {
      try {
        fs.rmSync(full, { force: true });
        removed.push(name);
      } catch {}
    }
  }
  return removed;
}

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
    syncSkills: true,
    unifySkillsJunctions: true,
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
      if (typeof p.syncSkills === "boolean") cfg.syncSkills = p.syncSkills;
      if (typeof p.unifySkillsJunctions === "boolean") cfg.unifySkillsJunctions = p.unifySkillsJunctions;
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

let cachedRcloneExe = undefined;
let cachedRcloneAt = 0;

function findRcloneExe({ force = false } = {}) {
  const now = Date.now();
  if (!force && cachedRcloneExe !== undefined) {
    if (cachedRcloneExe && fs.existsSync(cachedRcloneExe)) return cachedRcloneExe;
    if (cachedRcloneExe === null && now - cachedRcloneAt < 30000) return null;
  }

  let resolved = null;
  const candidates = [
    path.join(__dirname, "rclone.exe"),
    path.join(__dirname, "bin", "rclone.exe"),
    path.join(LOCAL_APPDATA, "Microsoft", "WinGet", "Links", "rclone.exe"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) { resolved = c; break; }
  }

  if (!resolved) {
    const pkgBase = path.join(LOCAL_APPDATA, "Microsoft", "WinGet", "Packages");
    if (fs.existsSync(pkgBase)) {
      try {
        outer: for (const dir of fs.readdirSync(pkgBase)) {
          if (!dir.startsWith("Rclone.Rclone")) continue;
          const full = path.join(pkgBase, dir);
          for (const sub of fs.readdirSync(full)) {
            const exe = path.join(full, sub, "rclone.exe");
            if (fs.existsSync(exe)) { resolved = exe; break outer; }
          }
        }
      } catch {}
    }
  }

  if (!resolved) {
    const where = spawnSync("where.exe", ["rclone.exe"], { encoding: "utf8", windowsHide: true });
    if (where.status === 0 && where.stdout.trim()) {
      resolved = where.stdout.trim().split(/\r?\n/)[0].trim();
    }
  }

  cachedRcloneExe = resolved;
  cachedRcloneAt = now;
  return resolved;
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
    const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", psScript], {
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

function buildFastT3StatusPs() {
  return `
$ErrorActionPreference = 'SilentlyContinue'
$selfPid = ${process.pid}
$parentPid = ${process.ppid || 0}
$procs = @(Get-Process -Name 'T3 Code*','t3-resource-monitor*','agy*')
if ($procs.Count -eq 0) { '[]'; exit 0 }
$matched = @()
$agyIds = @()
foreach ($p in $procs) {
  $id = [int]$p.Id
  if ($id -eq $selfPid -or $id -eq $parentPid) { continue }
  $pn = [string]$p.ProcessName
  $isMain = ($pn -like 'T3 Code*')
  $isMon = ($pn -like 't3-resource-monitor*')
  if ($isMain -or $isMon) {
    $matched += [pscustomobject]@{ pid = $id; ppid = 0; name = ($pn + '.exe'); isMain = [bool]$isMain }
  } elseif ($pn -like 'agy*') {
    $agyIds += $id
  }
}
if ($agyIds.Count -gt 0) {
  $filter = ($agyIds | ForEach-Object { "ProcessId=$_" }) -join ' OR '
  $cimAgy = @(Get-CimInstance Win32_Process -Filter $filter | Select-Object ProcessId, ParentProcessId, Name, ExecutablePath, CommandLine)
  foreach ($p in $cimAgy) {
    $exe = [string]$p.ExecutablePath
    $cmd = [string]$p.CommandLine
    if (($exe -and ($exe -like '*\\t3code\\*' -or $exe -like '*\\.t3\\*')) -or ($cmd -and ($cmd -like '*\\t3code\\*' -or $cmd -like '*\\.t3\\userdata*' -or $cmd -like '*antigravity-acp*'))) {
      $matched += [pscustomobject]@{ pid = [int]$p.ProcessId; ppid = [int]$p.ParentProcessId; name = [string]$p.Name; isMain = $false }
    }
  }
}
if ($matched.Count -gt 0) { ConvertTo-Json -InputObject @($matched) -Compress } else { '[]' }
`;
}

let cachedT3Procs = null;
let cachedT3At = 0;
let inFlightFastT3 = null;

function getRunningT3Processes() {
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", buildT3ProcessQueryPs()], {
    encoding: "utf8",
    timeout: 8000,
    windowsHide: true,
  });
  if (r.status !== 0) return [];
  const list = parseT3ProcessJson(r.stdout);
  cachedT3Procs = list;
  cachedT3At = Date.now();
  return list;
}

async function getRunningT3ProcessesAsync({ full = false, force = false } = {}) {
  if (full) {
    const r = await execPowerShellAsync(buildT3ProcessQueryPs(), 8000);
    if (r.status !== 0) return [];
    const list = parseT3ProcessJson(r.stdout);
    cachedT3Procs = list;
    cachedT3At = Date.now();
    return list;
  }
  const now = Date.now();
  if (!force && cachedT3Procs !== null && now - cachedT3At < 1500) {
    return cachedT3Procs;
  }
  if (inFlightFastT3) return inFlightFastT3;
  inFlightFastT3 = (async () => {
    try {
      const r = await execPowerShellAsync(buildFastT3StatusPs(), 6000);
      if (r.status !== 0) return cachedT3Procs || [];
      const list = parseT3ProcessJson(r.stdout);
      cachedT3Procs = list;
      cachedT3At = Date.now();
      return list;
    } finally {
      inFlightFastT3 = null;
    }
  })();
  return inFlightFastT3;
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
  const initial = await getRunningT3ProcessesAsync({ full: true });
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
    remaining = await getRunningT3ProcessesAsync({ full: true });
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
      remaining = await getRunningT3ProcessesAsync({ full: true });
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

function getDbFingerprint(dir, { useCache = true } = {}) {
  const dbPath = path.join(dir, "statev2.sqlite");
  if (!fs.existsSync(dbPath)) return null;
  const walPath = path.join(dir, "statev2.sqlite-wal");
  const dbSt = fs.statSync(dbPath);
  const walSt = fs.existsSync(walPath) ? fs.statSync(walPath) : null;
  const statKey = {
    dbSize: dbSt.size,
    dbMtimeMs: Math.trunc(dbSt.mtimeMs),
    walSize: walSt ? walSt.size : -1,
    walMtimeMs: walSt ? Math.trunc(walSt.mtimeMs) : -1,
  };

  const isMainUserdata = path.resolve(dir) === path.resolve(T3_USERDATA);
  if (useCache && isMainUserdata) {
    const st = readJsonIfExists(LOCAL_STATE_FILE);
    const c = st && st.CachedDbStat;
    if (
      c &&
      c.fingerprint &&
      c.dbSize === statKey.dbSize &&
      c.dbMtimeMs === statKey.dbMtimeMs &&
      c.walSize === statKey.walSize &&
      c.walMtimeMs === statKey.walMtimeMs
    ) {
      return c.fingerprint;
    }
  }

  const parts = [`db:${sha256File(dbPath)}`];
  if (walSt) parts.push(`wal:${sha256File(walPath)}`);
  const fp = parts.join("|");

  if (isMainUserdata) {
    try {
      const st = readJsonIfExists(LOCAL_STATE_FILE) || {};
      st.CachedDbStat = { ...statKey, fingerprint: fp };
      writeJsonUtf8(LOCAL_STATE_FILE, st);
    } catch {}
  }
  return fp;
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
const HEARTBEAT_STALE_MS = parseArgMs("--heartbeat-stale-ms=", 180000);
const STARTUP_GRACE_MS = parseArgMs("--startup-grace-ms=", 90000);
const SSE_PING_MS = parseArgMs("--ping-ms=", 20000);
const SWARM_POLL_MS = parseArgMs("--swarm-poll-ms=", 1500, 200);
const SWARM_FILES = ["swarm.json", "members.json", "plan.json", "board.jsonl"];
let swarmWatchTimer = null;
let lastSwarmSignature = null;
let sleepGuardTimer = null;
let lastSleepGuardTick = Date.now();
let warmStatusPromise = null;
let warmStatusStartedAt = 0;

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

async function buildStatusAsync({ fast = false } = {}) {
  const cfg = loadConfig();
  const vInfo = readVersionInfo();
  const rcloneExe = findRcloneExe();
  const backend = buildBackend(cfg, rcloneExe);
  const localDbPath = path.join(T3_USERDATA, "statev2.sqlite");
  const local = inspectLocalDb(localDbPath);
  const localState = readJsonIfExists(LOCAL_STATE_FILE);

  // Stage 1: Instant local boot (< 25ms) — zero PowerShell, zero Git, zero network!
  if (fast) {
    const cachedRemote = (localState && localState.CachedRemoteMeta) ? localState.CachedRemoteMeta : null;
    const hasWarmT3 = cachedT3Procs !== null && Date.now() - cachedT3At < 10000;
    return {
      fastBoot: true,
      statusPending: true,
      t3Checked: hasWarmT3,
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
      backendOk: !backend.requiresRclone || !!rcloneExe,
      backendError: "",
      requiresRclone: !!backend.requiresRclone,
      remoteRoot: backend.displayTarget,
      nodeVersion: process.version,
      rcloneOk: !!rcloneExe,
      gdriveOk: !backend.requiresRclone || !!rcloneExe,
      s3Secrets: getMaskedS3Secrets(),
      suggestedLocalSyncDir: suggestDefaultLocalSyncDir(),
      t3Processes: hasWarmT3 ? cachedT3Procs : [],
      local: {
        exists: local.exists,
        sizeMB: local.sizeMB,
        updatedLocal: local.updatedLocal || "N/A",
        projectCount: local.projectCount,
        threadCount: local.threadCount,
        maxMigrationId: local.maxMigrationId,
      },
      remote: cachedRemote,
      localChanged: false,
      remoteChanged: false,
      scenario: "CHECKING",
      gitRepos: [],
      agentsInfo: detectAgentsInfo(cfg),
      prefs: cfg,
    };
  }

  const t3Promise = getRunningT3ProcessesAsync();
  const gitPromise = checkGitReposAsync(local.projects);

  let backendOk = false;
  let backendError = "";
  let remote = null;

  // Optimized single-round-trip remote check:
  // Try downloading sync-meta.json FIRST (1 network call instead of lsd + copyto = 2x faster on Google Drive!).
  // Only fall back to testConnection() if sync-meta.json is absent.
  const remotePromise = (async () => {
    const tmpMeta = path.join(os.tmpdir(), `t3-ui-meta-${crypto.randomBytes(4).toString("hex")}.json`);
    try {
      if (!backend.requiresRclone || rcloneExe) {
        try {
          const ok = await backend.downloadFile("sync-meta.json", tmpMeta, { optional: true, quiet: true });
          if (ok && fs.existsSync(tmpMeta)) {
            remote = readJsonIfExists(tmpMeta);
            if (remote) {
              backendOk = true;
              return;
            }
          }
        } catch {}
      }
      const conn = await backend.testConnection();
      backendOk = !!conn.ok;
      backendError = conn.error || "";
    } finally {
      if (fs.existsSync(tmpMeta)) fs.rmSync(tmpMeta, { force: true });
    }
  })();

  const [t3Processes, gitRepos] = await Promise.all([t3Promise, gitPromise, remotePromise]);

  // Cache latest remote snapshot locally for instant display on next launch
  if (remote) {
    try {
      const st = readJsonIfExists(LOCAL_STATE_FILE) || {};
      st.CachedRemoteMeta = remote;
      writeJsonUtf8(LOCAL_STATE_FILE, st);
    } catch {}
  }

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
    fastBoot: false,
    statusPending: false,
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

  // 3b. Global Skills / Rules / Plugins (always full, canonical realpath deduplicated!)
  const skillSources = getSkillSyncSources();
  const skFilter = skillFilterSpec();
  const skSeenReal = new Set();
  const skLinkedIds = detectLocalSkillJunctions(skillSources);
  let skTotalF = 0, skTotalB = 0;
  const skillNames = [];
  for (const d of skillSources.dirs) {
    if (!fs.existsSync(d.local)) continue;
    const real = resolveCanonicalPath(d.local);
    if (real && skSeenReal.has(real)) continue;
    if (real) skSeenReal.add(real);
    const allM = scanUniversalBundleEntries(d.local, { filter: skFilter, strategy: "per-folder", maxPackBytes, sinceMs: 0 });
    for (const e of allM.values()) { skTotalF += e.fileCount; skTotalB += e.rawBytes; }
    if (d.isSkillRoot) {
      try {
        for (const ent of fs.readdirSync(d.local, { withFileTypes: true })) {
          if (ent.isDirectory() && !ent.name.startsWith(".")) skillNames.push(ent.name);
        }
      } catch {}
    }
  }
  for (const f of skillSources.files) {
    if (!fs.existsSync(f.local)) continue;
    try {
      const st = fs.statSync(f.local);
      if (st.isFile()) { skTotalF++; skTotalB += st.size; }
    } catch {}
  }
  const uniqueSkillNames = [...new Set(skillNames)].sort();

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
      id: "skills",
      enabled: cfg.syncSkills !== false,
      alwaysFull: false,
      totalFiles: skTotalF,
      totalMB: Number((skTotalB / 1048576).toFixed(2)),
      scopedFiles: skTotalF,
      scopedMB: Number((skTotalB / 1048576).toFixed(2)),
      skillNames: uniqueSkillNames,
      linkedProviderCount: skLinkedIds.length,
      remoteSyncedAt: (remoteParts.skills && remoteParts.skills.syncedAtLocal) || "",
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
  const targetPartition = ["all", "db", "attachments", "settings", "skills", "agents", "scratch"].includes(partition) ? partition : "all";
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
        setProgress(10, `[1/7] 压缩 WAL 并分块上传 statev2.sqlite（${backend.label}）...`);
        logInfo(`[1/7] 正在合并 WAL 并上传 statev2.sqlite 到 ${backend.label} (${backend.displayTarget})...`, "info");
        await uploadDatabaseSmart(T3_USERDATA, backend, cfg, stage);
        syncedPartitions.push("db");
      }

      if (want("attachments")) {
        setProgress(26, "[2/7] 同步附件与截图...");
        if (cfg.syncAttachments || targetPartition === "attachments") {
          logInfo("[2/7] 同步 attachments & browser-artifacts...", "info");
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
          logInfo("[2/7] 已跳过附件同步。");
        }
      }

      if (want("settings")) {
        setProgress(42, "[3/7] 同步设置文件...");
        if (cfg.syncSettings || targetPartition === "settings") {
          const files = settingsFilesList(cfg);
          logInfo(`[3/7] 上传设置 (${files.join(", ")})...`, "info");
          const cfgStage = path.join(stage, "settings");
          fs.mkdirSync(cfgStage, { recursive: true });
          for (const f of files) {
            const s = path.join(T3_USERDATA, f);
            if (fs.existsSync(s)) fs.copyFileSync(s, path.join(cfgStage, f));
          }
          await backend.syncDirToRemote(cfgStage, "settings");
          syncedPartitions.push("settings");
        } else {
          logInfo("[3/7] 已跳过设置同步。");
        }
      }

      if (want("skills")) {
        setProgress(50, "[4/7] 同步全局 Skills / Rules / Plugins...");
        if (cfg.syncSkills !== false || targetPartition === "skills") {
          logInfo("[4/7] 打包同步全局 Skills / Rules / Plugins（跳过密钥与缓存）...", "info");
          await syncSkillsBundle({ mode: "push", backend, cfg, stageDir: stage, log: logInfo });
          syncedPartitions.push("skills");
        } else {
          logInfo("[4/7] 已跳过全局 Skills 同步。");
        }
      }

      if (want("agents")) {
        setProgress(62, "[5/7] 同步已勾选的 Agent 会话数据...");
        logInfo("[5/7] 正在同步已勾选的 Agent 上下文...", "info");
        await syncAllAgents("push", backend, cfg, stage, { sinceMs });
        syncedPartitions.push("agents");
      }

      if (want("scratch")) {
        setProgress(80, "[6/7] 同步 Scratch 工作文件...");
        if ((cfg.syncScratch || targetPartition === "scratch") && fs.existsSync(T3_SCRATCH)) {
          if (cfg.syncScratchBundle) {
            logInfo(`[6/7] 分区打包同步 Scratch（≤${cfg.maxPackSizeMB || 30}MB 分块 + 指纹增量，过滤依赖/编译产物/>${cfg.scratchMaxFileSize}）...`, "info");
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
            logInfo(`[6/7] 逐文件同步 scratch 文件（跳过 node_modules/build/>${cfg.scratchMaxFileSize}）...`, "info");
            await backend.syncDirToRemote(T3_SCRATCH, "scratch", { filter: scratchFilterSpec(cfg), verbose: true });
          }
          syncedPartitions.push("scratch");
        } else {
          logInfo("[6/7] 已跳过 Scratch 文件。");
        }
      }

      setProgress(95, "[7/7] 更新分区同步元数据...");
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
        setProgress(50, "[4/7] 恢复设置文件...");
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

      if (want("skills")) {
        setProgress(60, "[5/7] 拉取全局 Skills / Rules / Plugins...");
        if (cfg.syncSkills !== false || targetPartition === "skills") {
          logInfo("[5/7] 正在拉取全局 Skills / Rules / Plugins...", "info");
          await syncSkillsBundle({ mode: "pull", backend, cfg, stageDir: stage, log: logInfo });
          syncedPartitions.push("skills");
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
        setProgress(58, "[5/8] 合并设置文件...");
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

      if (want("skills")) {
        setProgress(66, "[6/8] 双向合并全局 Skills / Rules / Plugins...");
        if (cfg.syncSkills !== false || targetPartition === "skills") {
          logInfo("[6/8] 双向合并全局 Skills / Rules / Plugins（文件级较新 mtime 并集）...", "info");
          await syncSkillsBundle({ mode: "merge", backend, cfg, stageDir: stage, log: logInfo });
          syncedPartitions.push("skills");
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
  const cleanedLegacy = cleanupObsoleteLegacyFiles();
  if (cleanedLegacy.length > 0) {
    logInfo(`  🧹 已自动清理 ${cleanedLegacy.length} 个旧版多余文件：${cleanedLegacy.join(", ")}`, "ok");
  }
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

let cachedDefaultBrowserProgId = undefined;

function detectDefaultBrowserProgId() {
  if (cachedDefaultBrowserProgId !== undefined) return cachedDefaultBrowserProgId;
  try {
    const r = spawnSync(
      "reg.exe",
      ["query", "HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\http\\UserChoice", "/v", "ProgId"],
      { encoding: "utf8", timeout: 1000, windowsHide: true }
    );
    if (r.status === 0 && r.stdout) {
      const m = r.stdout.match(/ProgId\s+REG_SZ\s+(\S+)/i);
      cachedDefaultBrowserProgId = m ? m[1] : "";
      return cachedDefaultBrowserProgId;
    }
  } catch {}
  cachedDefaultBrowserProgId = "";
  return cachedDefaultBrowserProgId;
}

function openAppWindow(url) {
  const pf = process.env.ProgramFiles || "C:\\Program Files";
  const pf86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  const la = process.env.LOCALAPPDATA || path.join(USER_PROFILE, "AppData", "Local");
  const chromePaths = [
    path.join(pf, "Google", "Chrome", "Application", "chrome.exe"),
    path.join(pf86, "Google", "Chrome", "Application", "chrome.exe"),
    path.join(la, "Google", "Chrome", "Application", "chrome.exe"),
  ];
  const bravePaths = [
    path.join(pf, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
    path.join(la, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
  ];
  const edgePaths = [
    path.join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"),
    path.join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
  ];

  // Match user's default Chromium browser first so an already-running browser opens the app window in ~200ms
  // instead of cold-starting a different browser (e.g. Edge taking 3-8s when the user uses Chrome)!
  const progId = detectDefaultBrowserProgId().toLowerCase();
  let browserCandidates;
  if (progId.includes("chrome")) {
    browserCandidates = [...chromePaths, ...bravePaths, ...edgePaths];
  } else if (progId.includes("brave")) {
    browserCandidates = [...bravePaths, ...chromePaths, ...edgePaths];
  } else if (progId.includes("edge")) {
    browserCandidates = [...edgePaths, ...chromePaths, ...bravePaths];
  } else {
    browserCandidates = [...chromePaths, ...edgePaths, ...bravePaths];
  }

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

function writeRuntimeLock(port) {
  if (noOpen || noAutoExit || requestedPort > 0) return;
  try {
    const vInfo = readVersionInfo();
    writeJsonUtf8(LOOM_RUNTIME_FILE, {
      pid: process.pid,
      port,
      version: vInfo.version,
      scriptPath: path.resolve(__filename),
      startedAt: new Date().toISOString(),
    });
  } catch {}
}

function clearRuntimeLockIfSelf() {
  try {
    const info = readJsonIfExists(LOOM_RUNTIME_FILE);
    if (info && Number(info.pid) === process.pid) {
      fs.rmSync(LOOM_RUNTIME_FILE, { force: true });
    }
  } catch {}
}

async function tryReuseExistingInstance() {
  if (noOpen || noAutoExit || requestedPort > 0) return false;
  const info = readJsonIfExists(LOOM_RUNTIME_FILE);
  if (!info || !info.port || !info.pid) return false;
  const vInfo = readVersionInfo();
  if (info.version !== vInfo.version || path.resolve(String(info.scriptPath || "")) !== path.resolve(__filename)) {
    return false;
  }
  try {
    process.kill(Number(info.pid), 0);
  } catch {
    return false;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 350);
  try {
    const resp = await fetch(`http://127.0.0.1:${info.port}/api/heartbeat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
      signal: controller.signal,
    });
    if (resp.ok) {
      openAppWindow(`http://127.0.0.1:${info.port}/`);
      return true;
    }
  } catch {
  } finally {
    clearTimeout(timer);
  }
  return false;
}

function startSleepJumpGuard() {
  if (sleepGuardTimer) return;
  lastSleepGuardTick = Date.now();
  sleepGuardTimer = setInterval(() => {
    const now = Date.now();
    const gap = now - lastSleepGuardTick;
    lastSleepGuardTick = now;
    // Wall clock jumped > 20s between 10s ticks => Windows just woke from Sleep / Hibernate!
    // Never let a sleep wake-up trigger premature standby shutdown.
    if (gap > 20000) {
      lastHeartbeatAt = now;
      closedByBeacon = false;
      if (shutdownTimer) {
        clearTimeout(shutdownTimer);
        shutdownTimer = null;
        if (sseClients.size === 0 && !noAutoExit && !activeJob) {
          scheduleShutdownCheck(HEARTBEAT_STALE_MS);
        }
      }
    }
  }, 10000);
  if (typeof sleepGuardTimer.unref === "function") sleepGuardTimer.unref();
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
  if (sleepGuardTimer) { clearInterval(sleepGuardTimer); sleepGuardTimer = null; }
  stopSwarmWatcher();
  clearRuntimeLockIfSelf();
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
    if (noAutoExit || sseClients.size > 0 || activeJob) {
      if (sseClients.size > 0) closedByBeacon = false;
      return;
    }
    const sinceHb = Date.now() - lastHeartbeatAt;
    if (closedByBeacon || sinceHb >= HEARTBEAT_STALE_MS) {
      performGracefulExit();
    } else {
      // No closing beacon and recent heartbeat: wait until heartbeat truly expires (handles Chromium 60s throttling & sleep!)
      const waitMore = Math.max(500, HEARTBEAT_STALE_MS - sinceHb + 500);
      scheduleShutdownCheck(waitMore);
    }
  }, delayMs);
}

function kickoffWarmStatus() {
  const now = Date.now();
  if (warmStatusPromise && now - warmStatusStartedAt < 4000) return warmStatusPromise;
  warmStatusStartedAt = now;
  const p = buildStatusAsync({ fast: false }).catch((err) => {
    if (warmStatusPromise === p) {
      warmStatusPromise = null;
      warmStatusStartedAt = 0;
    }
    throw err;
  });
  warmStatusPromise = p;
  p.finally(() => {
    setTimeout(() => {
      if (warmStatusPromise === p) {
        warmStatusPromise = null;
        warmStatusStartedAt = 0;
      }
    }, 1500).unref();
  });
  return p;
}

const server = http.createServer(async (req, res) => {
  try {
    const reqUrl = new URL(req.url, "http://127.0.0.1");

    // Any live request (except explicit closing beacon) proves the UI window is still alive
    if (reqUrl.pathname !== "/api/closing") {
      markClientAlive();
    }

    if (req.method === "GET" && reqUrl.pathname === "/") {
      if (sseClients.size === 0 && !noAutoExit) {
        scheduleShutdownCheck(HEARTBEAT_STALE_MS + 500);
      }
      const vInfo = readVersionInfo();
      const cfg = loadConfig();
      const html = fs
        .readFileSync(UI_HTML_PATH, "utf8")
        .replace(/__APP_VERSION__/g, vInfo.version)
        .replace(/data-theme="berry-dark"/, `data-theme="${cfg.theme || "berry-dark"}"`)
        .replace(/<html lang="zh-CN"/, `<html lang="${cfg.lang === "en" ? "en" : "zh-CN"}"`);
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
          // Active SSE connection successfully written => client is alive (even if Chromium throttles JS timers!)
          lastHeartbeatAt = Date.now();
          closedByBeacon = false;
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
          if (!noAutoExit) {
            // Fast exit ONLY if the page explicitly sent /api/closing (real window close);
            // otherwise wait full HEARTBEAT_STALE_MS so background tab suspension or PC wake can reconnect!
            scheduleShutdownCheck(closedByBeacon ? CLOSE_GRACE_MS : HEARTBEAT_STALE_MS);
          }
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
      const fast = reqUrl.searchParams.get("fast") === "1";
      const fresh = reqUrl.searchParams.get("fresh") === "1";
      if (fast) {
        sendJson(res, 200, await buildStatusAsync({ fast: true }));
      } else if (!fresh && warmStatusPromise && Date.now() - warmStatusStartedAt < 4000) {
        sendJson(res, 200, await warmStatusPromise);
      } else {
        sendJson(res, 200, await buildStatusAsync({ fast: false }));
      }
      return;
    }

    if (req.method === "GET" && reqUrl.pathname === "/api/t3-status") {
      const force = reqUrl.searchParams.get("force") === "1";
      sendJson(res, 200, { t3Processes: await getRunningT3ProcessesAsync({ full: false, force }) });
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
  writeRuntimeLock(addr.port);
  startSleepJumpGuard();
  // Pre-warm full status (T3 process check + Git + remote sync-meta.json) IN PARALLEL while browser opens!
  if (!noOpen) {
    kickoffWarmStatus().catch(() => {});
    openAppWindow(url);
  }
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

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMain) {
  (async () => {
    cleanupObsoleteLegacyFiles();
    if (await tryReuseExistingInstance()) {
      process.exit(0);
      return;
    }
    server.listen(requestedPort, "127.0.0.1", onServerListening);
  })();
}
