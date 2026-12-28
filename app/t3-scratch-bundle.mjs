// Zero-Dependency Scratch Per-Folder .tar.gz Bundler & Two-Way Merger
// Pure Node.js built-ins only (fs, path, crypto, zlib, child_process) — works on Node 22+ & Electron ELECTRON_RUN_AS_NODE=1.
// Packs each top-level ~/.t3/scratch/<folder> into a deterministic .tar.gz archive with a lightweight scratch-manifest.json
// so Google Drive uploads ~8 large archives at full bandwidth instead of 500+ tiny files throttled at ~2 files/sec.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { once } from "node:events";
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
