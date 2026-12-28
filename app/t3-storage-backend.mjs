// T3 Sync Multi-Backend Storage Abstraction (Zero External Dependencies)
// Backends:
//   1. "local-folder" : Pure Node.js fs incremental sync (OneDrive / Dropbox / Syncthing / iCloud / NAS / USB)
//   2. "s3"           : Pure Node.js AWS SigV4 + fetch (Cloudflare R2 / AWS S3 / Backblaze B2 / MinIO)
//   3. "gdrive"       : rclone-backed Google Drive (100% backwards-compatible with existing setups)

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";

const USER_PROFILE = process.env.USERPROFILE || os.homedir();
const T3_ROOT = path.join(USER_PROFILE, ".t3");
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
