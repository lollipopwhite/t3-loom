// Zero-Dependency Scratch Per-Folder .tar.gz Bundler & Two-Way Merger
// Pure Node.js built-ins only (fs, path, crypto, zlib, child_process) — works on Node 22+ & Electron ELECTRON_RUN_AS_NODE=1.
// Packs each top-level ~/.t3/scratch/<folder> into a deterministic .tar.gz archive with a lightweight scratch-manifest.json
// so Google Drive uploads ~8 large archives at full bandwidth instead of 500+ tiny files throttled at ~2 files/sec.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { compileFilter } from "./t3-storage-backend.mjs";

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

function defaultRunRclone(rcloneExe, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(rcloneExe, args, { windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`rclone exited ${code}: ${stderr.trim() || stdout.trim()}`));
    });
  });
}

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
function buildManifestEntry(entry, archiveBytes, nowIso) {
  return {
    kind: entry.kind,
    name: entry.name,
    archiveFile: entry.archiveFile,
    fingerprint: entry.fingerprint,
    fileCount: entry.fileCount,
    rawBytes: entry.rawBytes,
    archiveBytes,
    updatedAtUtc: nowIso,
  };
}

/**
 * Orchestrates per-folder .tar.gz Scratch sync for PUSH / PULL / MERGE.
 * Returns { ok, mode, fallbackLegacy?: boolean, uploaded, downloaded, merged, skipped, deleted }.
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
  const cloudManifest = await tryDownloadManifest({ backend, rcloneExe, remoteBundlesRoot, stageDir: bundleStage, runRclone: runRcloneAsync });
  const cloudEntries = (cloudManifest && cloudManifest.entries) ? cloudManifest.entries : {};

  if (mode === "push") {
    const localEntries = scanScratchEntries(scratchDir, scratchConfig);
    const nextManifestEntries = {};
    let uploaded = 0;
    let skipped = 0;
    let totalArchiveBytes = 0;

    for (const [key, entry] of localEntries.entries()) {
      const prev = cloudEntries[key];
      if (prev && prev.fingerprint === entry.fingerprint && prev.archiveFile === entry.archiveFile) {
        nextManifestEntries[key] = prev;
        skipped += 1;
        continue;
      }
      const archivePath = path.join(uploadDir, entry.archiveFile);
      const packed = packEntryToArchive(entry, archivePath);
      totalArchiveBytes += packed.archiveBytes;
      nextManifestEntries[key] = buildManifestEntry(entry, packed.archiveBytes, nowIso);
      uploaded += 1;
    }

    if (uploaded > 0) {
      const mb = (totalArchiveBytes / 1048576).toFixed(2);
      log(`  📦 已打包 ${uploaded} 个变更目录（共 ${mb} MB，跳过 ${skipped} 个未变目录），正在并发上传...`, "info");
      if (backend) {
        await backend.copyDirToRemote(uploadDir, "scratch-bundles", { quiet: true });
      } else {
        await runRcloneAsync(rcloneExe, ["copy", uploadDir, remoteBundlesRoot, ...perfArgs]);
      }
    } else {
      log(`  ✨ 所有 ${skipped} 个 Scratch 目录指纹与云端一致，跳过上传（0 改动）。`, "ok");
    }

    // Delete stale remote archives no longer referenced by any current local entry
    const keepArchiveFiles = new Set(Object.values(nextManifestEntries).map((e) => e.archiveFile));
    let deleted = 0;
    for (const prev of Object.values(cloudEntries)) {
      if (prev && prev.archiveFile && !keepArchiveFiles.has(prev.archiveFile)) {
        try {
          const safeOld = validateSafeArchiveFilename(prev.archiveFile);
          if (backend) {
            await backend.deleteFile(`scratch-bundles/${safeOld}`);
          } else {
            await runRcloneAsync(rcloneExe, ["deletefile", `${remoteBundlesRoot}/${safeOld}`, "--retries", "1"], { quiet: true });
          }
          deleted += 1;
        } catch {}
      }
    }

    // Always write & upload manifest LAST (if anything changed or manifest didn't exist yet)
    if (uploaded > 0 || deleted > 0 || !cloudManifest) {
      const manifestOut = path.join(bundleStage, MANIFEST_FILENAME);
      fs.writeFileSync(
        manifestOut,
        JSON.stringify({ version: 1, updatedAtUtc: nowIso, entries: nextManifestEntries }, null, 2),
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
      const lEntry = localEntries.get(key);
      if (lEntry && lEntry.fingerprint === cEntry.fingerprint) {
        skipped += 1;
        continue;
      }
      toDownload.push([key, cEntry]);
    }

    if (toDownload.length > 0) {
      log(`  📦 需要拉取 ${toDownload.length} 个 Scratch 归档（跳过 ${skipped} 个一致目录）...`, "info");
      await downloadArchivesBatch({
        backend,
        rcloneExe,
        remoteBundlesRoot,
        archiveFiles: toDownload.map(([, ce]) => ce.archiveFile),
        downloadDir,
        perfArgs,
        runRcloneAsync,
      });
      for (const [, cEntry] of toDownload) {
        const safeAf = validateSafeArchiveFilename(cEntry.archiveFile);
        const dstArchive = path.join(downloadDir, safeAf);
        const targetDir = resolveSafeEntryTargetDir(scratchDir, cEntry);
        extractArchiveToDir(dstArchive, targetDir);
      }
      log(`  ✅ 已解压还原 ${toDownload.length} 个 Scratch 目录（本机 node_modules/.git 等保持不动）。`, "ok");
    } else {
      log(`  ✨ 本地 ${skipped} 个 Scratch 目录已与云端完全一致。`, "ok");
    }

    return { ok: true, mode, uploaded: 0, downloaded: toDownload.length, merged: 0, skipped, deleted: 0 };
  }

  if (mode === "merge") {
    fs.mkdirSync(scratchDir, { recursive: true });
    if (!cloudManifest) {
      // Caller can first copy legacy scratch if present, then re-call or let us push bundles
      return { ok: true, mode, fallbackLegacy: true, uploaded: 0, downloaded: 0, merged: 0, skipped: 0, deleted: 0 };
    }

    const localEntries = scanScratchEntries(scratchDir, scratchConfig);
    const allKeys = new Set([...localEntries.keys(), ...Object.keys(cloudEntries)]);
    const mergedManifestEntries = {};
    const needDownloadKeys = [];

    for (const key of allKeys) {
      const lEntry = localEntries.get(key) || null;
      const cEntry = cloudEntries[key] || null;
      if (cEntry && (!lEntry || lEntry.fingerprint !== cEntry.fingerprint)) {
        needDownloadKeys.push(key);
      }
    }

    if (needDownloadKeys.length > 0) {
      log(`  📦 正在并发拉取 ${needDownloadKeys.length} 个云端差异 Scratch 归档...`, "info");
      await downloadArchivesBatch({
        backend,
        rcloneExe,
        remoteBundlesRoot,
        archiveFiles: needDownloadKeys.map((k) => cloudEntries[k].archiveFile),
        downloadDir,
        perfArgs,
        runRcloneAsync,
      });
    }

    let uploaded = 0;
    let downloaded = 0;
    let merged = 0;
    let skipped = 0;

    for (const key of allKeys) {
      const lEntry = localEntries.get(key) || null;
      const cEntry = cloudEntries[key] || null;

      if (lEntry && cEntry && lEntry.fingerprint === cEntry.fingerprint) {
        mergedManifestEntries[key] = cEntry;
        skipped += 1;
        continue;
      }

      if (lEntry && !cEntry) {
        const archivePath = path.join(uploadDir, lEntry.archiveFile);
        const packed = packEntryToArchive(lEntry, archivePath);
        mergedManifestEntries[key] = buildManifestEntry(lEntry, packed.archiveBytes, nowIso);
        uploaded += 1;
        continue;
      }

      if (!lEntry && cEntry) {
        const safeAf = validateSafeArchiveFilename(cEntry.archiveFile);
        const dstArchive = path.join(downloadDir, safeAf);
        const targetDir = resolveSafeEntryTargetDir(scratchDir, cEntry);
        extractArchiveToDir(dstArchive, targetDir);
        mergedManifestEntries[key] = cEntry;
        downloaded += 1;
        continue;
      }

      // Both exist with different fingerprints -> file-level newer-mtime union merge!
      const safeAf = validateSafeArchiveFilename(cEntry.archiveFile);
      const dstArchive = path.join(downloadDir, safeAf);
      const targetDir = resolveSafeEntryTargetDir(scratchDir, cEntry);
      const mRes = mergeDirWithArchive(targetDir, dstArchive);
      log(`  🔀 合并 Scratch [${key}]: +${mRes.addedFromCloud} 云端新增, ~${mRes.updatedFromCloud} 云端较新, ${mRes.keptLocal} 保留本机`, "info");

      const refreshed = scanScratchEntries(scratchDir, scratchConfig).get(key);
      if (refreshed) {
        if (refreshed.fingerprint === cEntry.fingerprint) {
          mergedManifestEntries[key] = cEntry;
        } else {
          const archivePath = path.join(uploadDir, refreshed.archiveFile);
          const packed = packEntryToArchive(refreshed, archivePath);
          mergedManifestEntries[key] = buildManifestEntry(refreshed, packed.archiveBytes, nowIso);
          uploaded += 1;
        }
      } else {
        mergedManifestEntries[key] = cEntry;
      }
      merged += 1;
    }

    if (uploaded > 0) {
      log(`  📦 正在并发上传 ${uploaded} 个合并/新增 Scratch 归档...`, "info");
      if (backend) {
        await backend.copyDirToRemote(uploadDir, "scratch-bundles", { quiet: true });
      } else {
        await runRcloneAsync(rcloneExe, ["copy", uploadDir, remoteBundlesRoot, ...perfArgs]);
      }
    }
    if (uploaded > 0 || merged > 0) {
      const manifestOut = path.join(bundleStage, MANIFEST_FILENAME);
      fs.writeFileSync(
        manifestOut,
        JSON.stringify({ version: 1, updatedAtUtc: nowIso, entries: mergedManifestEntries }, null, 2),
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
} = {}) {
  const compiled = compileFilter(filter);
  const allFiles = walkFilteredFiles(localDir, compiled);
  const groups = new Map();

  if (strategy === "per-folder") {
    for (const f of allFiles) {
      const slashIdx = f.relPath.indexOf("/");
      const key = slashIdx > 0 ? `dir:${f.relPath.slice(0, slashIdx)}` : "root";
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(f);
    }
  } else {
    const smallFiles = [];
    let smallBytes = 0;
    for (const f of allFiles) {
      if (largeFileThresholdBytes > 0 && f.size >= largeFileThresholdBytes) {
        const key = `file:${f.relPath}`;
        groups.set(key, [f]);
      } else {
        smallFiles.push(f);
        smallBytes += f.size;
      }
    }
    if (smallFiles.length > 0) {
      if (smallBytes <= singleBundleLimitBytes || smallFiles.length <= 24) {
        groups.set("shard:all", smallFiles);
      } else {
        const nShards = Math.max(2, Math.min(32, shardCount));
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
    for (const f of files) rawBytes += f.size;
    entries.set(key, {
      key,
      archiveFile: makeSafeArchiveName(key),
      files,
      fileCount: files.length,
      rawBytes,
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
  const scanOpts = { filter, strategy, shardCount, largeFileThresholdBytes };

  const packOne = (entry, dstPath) => {
    const items = entry.files.map((f) => ({
      relPath: f.relPath,
      data: fs.readFileSync(f.fullPath),
      mtimeSec: f.mtimeSec,
    }));
    // Use level 1 for already-compressed / large single binary files (>= 4MB), level 3 otherwise
    const level = (entry.fileCount === 1 && entry.rawBytes >= largeFileThresholdBytes) ? 1 : 3;
    const gz = createTarGzBuffer(items, { level });
    fs.mkdirSync(path.dirname(dstPath), { recursive: true });
    fs.writeFileSync(dstPath, gz);
    return { archiveBytes: gz.length };
  };

  const makeEntryMeta = (entry, archiveBytes) => ({
    key: entry.key,
    archiveFile: entry.archiveFile,
    fingerprint: entry.fingerprint,
    fileCount: entry.fileCount,
    rawBytes: entry.rawBytes,
    archiveBytes,
    updatedAtUtc: nowIso,
  });

  if (mode === "push") {
    const localEntries = scanUniversalBundleEntries(localDir, scanOpts);
    const nextManifestEntries = {};
    let uploaded = 0;
    let skipped = 0;
    let totalBytes = 0;
    let totalFilesPacked = 0;

    for (const [key, entry] of localEntries.entries()) {
      const prev = cloudEntries[key];
      if (prev && prev.fingerprint === entry.fingerprint && prev.archiveFile === entry.archiveFile) {
        nextManifestEntries[key] = prev;
        skipped += 1;
        continue;
      }
      const dst = path.join(uploadDir, entry.archiveFile);
      const packed = packOne(entry, dst);
      totalBytes += packed.archiveBytes;
      totalFilesPacked += entry.fileCount;
      nextManifestEntries[key] = makeEntryMeta(entry, packed.archiveBytes);
      uploaded += 1;
    }

    if (uploaded > 0) {
      const mb = (totalBytes / 1048576).toFixed(2);
      log(`  📦 [${tag}] 已打包 ${totalFilesPacked} 个文件为 ${uploaded} 个压缩包（共 ${mb} MB，跳过 ${skipped} 个未变包），正在极速上传...`, "info");
      await backend.copyDirToRemote(uploadDir, remoteBundleSubpath, { verbose: true });
    } else {
      log(`  ✨ [${tag}] 所有 ${skipped} 个归档包指纹与远端一致，0 改动跳过。`, "ok");
    }

    const keepFiles = new Set(Object.values(nextManifestEntries).map((e) => e.archiveFile));
    let deleted = 0;
    for (const prev of Object.values(cloudEntries)) {
      if (prev && prev.archiveFile && !keepFiles.has(prev.archiveFile)) {
        try {
          const safeOld = validateSafeArchiveFilename(prev.archiveFile);
          await backend.deleteFile(`${remoteBundleSubpath}/${safeOld}`);
          deleted += 1;
        } catch {}
      }
    }

    if (uploaded > 0 || deleted > 0 || !cloudManifest) {
      const manifestOut = path.join(workDir, UNIVERSAL_MANIFEST);
      fs.writeFileSync(
        manifestOut,
        JSON.stringify({ version: 1, strategy, updatedAtUtc: nowIso, entries: nextManifestEntries }, null, 2),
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
      const lEntry = localEntries.get(key);
      if (lEntry && lEntry.fingerprint === cEntry.fingerprint) {
        skipped += 1;
        continue;
      }
      toDownload.push(cEntry);
    }

    if (toDownload.length > 0) {
      log(`  📦 [${tag}] 正在极速拉取 ${toDownload.length} 个变更压缩包（跳过 ${skipped} 个一致包）...`, "info");
      const safeFiles = toDownload.map((c) => validateSafeArchiveFilename(c.archiveFile));
      if (safeFiles.length === 1) {
        await backend.downloadFile(`${remoteBundleSubpath}/${safeFiles[0]}`, path.join(downloadDir, safeFiles[0]));
      } else {
        await backend.copyDirFromRemote(remoteBundleSubpath, downloadDir, { filter: { includeFiles: safeFiles }, verbose: true });
      }
      for (const cEntry of toDownload) {
        const safeAf = validateSafeArchiveFilename(cEntry.archiveFile);
        extractArchiveToDir(path.join(downloadDir, safeAf), localDir);
      }
      log(`  ✅ [${tag}] 已解压还原 ${toDownload.length} 个归档包。`, "ok");
    } else {
      log(`  ✨ [${tag}] 本地 ${skipped} 个归档包已与远端完全一致。`, "ok");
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
      if (cEntry && (!lEntry || lEntry.fingerprint !== cEntry.fingerprint)) {
        needDownload.push(cEntry);
      }
    }

    if (needDownload.length > 0) {
      log(`  📦 [${tag}] 正在并发拉取 ${needDownload.length} 个差异压缩包...`, "info");
      const safeFiles = needDownload.map((c) => validateSafeArchiveFilename(c.archiveFile));
      if (safeFiles.length === 1) {
        await backend.downloadFile(`${remoteBundleSubpath}/${safeFiles[0]}`, path.join(downloadDir, safeFiles[0]));
      } else {
        await backend.copyDirFromRemote(remoteBundleSubpath, downloadDir, { filter: { includeFiles: safeFiles }, verbose: true });
      }
    }

    const mergedManifestEntries = {};
    let uploaded = 0;
    let downloaded = 0;
    let merged = 0;
    let skipped = 0;

    for (const key of allKeys) {
      const lEntry = localEntries.get(key) || null;
      const cEntry = cloudEntries[key] || null;

      if (lEntry && cEntry && lEntry.fingerprint === cEntry.fingerprint) {
        mergedManifestEntries[key] = cEntry;
        skipped += 1;
        continue;
      }
      if (lEntry && !cEntry) {
        const packed = packOne(lEntry, path.join(uploadDir, lEntry.archiveFile));
        mergedManifestEntries[key] = makeEntryMeta(lEntry, packed.archiveBytes);
        uploaded += 1;
        continue;
      }
      if (!lEntry && cEntry) {
        const safeAf = validateSafeArchiveFilename(cEntry.archiveFile);
        extractArchiveToDir(path.join(downloadDir, safeAf), localDir);
        mergedManifestEntries[key] = cEntry;
        downloaded += 1;
        continue;
      }

      // Both exist with different fingerprints -> file-level newer-mtime union merge!
      const safeAf = validateSafeArchiveFilename(cEntry.archiveFile);
      mergeDirWithArchive(localDir, path.join(downloadDir, safeAf));
      merged += 1;
    }

    // Re-scan merged keys so merged archives reflect the exact union state
    if (merged > 0) {
      const refreshedEntries = scanUniversalBundleEntries(localDir, scanOpts);
      for (const key of allKeys) {
        if (mergedManifestEntries[key]) continue;
        const rEntry = refreshedEntries.get(key);
        const cEntry = cloudEntries[key];
        if (rEntry) {
          if (cEntry && rEntry.fingerprint === cEntry.fingerprint) {
            mergedManifestEntries[key] = cEntry;
          } else {
            const packed = packOne(rEntry, path.join(uploadDir, rEntry.archiveFile));
            mergedManifestEntries[key] = makeEntryMeta(rEntry, packed.archiveBytes);
            uploaded += 1;
          }
        } else if (cEntry) {
          mergedManifestEntries[key] = cEntry;
        }
      }
    }

    if (uploaded > 0) {
      log(`  📦 [${tag}] 正在上传 ${uploaded} 个合并/新增压缩包...`, "info");
      await backend.copyDirToRemote(uploadDir, remoteBundleSubpath, { verbose: true });
    }
    if (uploaded > 0 || merged > 0) {
      const manifestOut = path.join(workDir, UNIVERSAL_MANIFEST);
      fs.writeFileSync(
        manifestOut,
        JSON.stringify({ version: 1, strategy, updatedAtUtc: nowIso, entries: mergedManifestEntries }, null, 2),
        "utf8"
      );
      await backend.uploadFile(manifestOut, manifestRemote, { quiet: true });
    }

    log(`  ✅ [${tag}] 归档合并完成：上传 ${uploaded}、下载 ${downloaded}、双向合并 ${merged}、跳过一致 ${skipped}。`, "ok");
    return { ok: true, mode, uploaded, downloaded, merged, skipped, deleted: 0 };
  }

  throw new Error(`Unsupported syncBundledDir mode: ${mode}`);
}

// ---------------------------------------------------------------------------
// CLI Mode (for t3-gdrive-sync.ps1 invocation via Node / Electron Node)
// Usage: node t3-scratch-bundle.mjs sync-bundles <paramsJsonPath> <reportJsonPath>
// ---------------------------------------------------------------------------

const __filename = fileURLToPath(import.meta.url);
const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isMain) {
  (async () => {
    const cmd = process.argv[2];
    const paramsPath = process.argv[3];
    const reportPath = process.argv[4];
    if (cmd !== "sync-bundles" || !paramsPath || !reportPath) {
      throw new Error("Usage: node t3-scratch-bundle.mjs sync-bundles <params.json> <report.json>");
    }
    const params = JSON.parse(fs.readFileSync(paramsPath, "utf8"));
    const res = await syncScratchBundles({
      ...params,
      log: (msg) => console.log(msg),
    });
    fs.writeFileSync(reportPath, JSON.stringify(res, null, 2), "utf8");
  })().catch((err) => {
    const reportPath = process.argv[4];
    if (reportPath) {
      try {
        fs.writeFileSync(reportPath, JSON.stringify({ ok: false, error: err.message || String(err) }, null, 2), "utf8");
      } catch {}
    }
    console.error(err.message || err);
    process.exit(1);
  });
}
