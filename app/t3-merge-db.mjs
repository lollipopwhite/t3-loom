// T3 Code SQLite Checkpoint & Project/Chat-Level Merge Engine (with True Fork/Branch Preservation)
// Requires Node.js 22.5+ (built-in node:sqlite) or T3 Code's Electron runtime (ELECTRON_RUN_AS_NODE=1).
//
// Modes:
//   node t3-merge-db.mjs inspect <dbPath> [reportJsonPath]
//   node t3-merge-db.mjs checkpoint <dbPath> [reportJsonPath]
//   node t3-merge-db.mjs remap-paths <dbPath> <rulesJsonPath> [reportJsonPath]
//   node t3-merge-db.mjs merge-state <baseLocalDbPath> <cloudDbPath> <outputMergedDbPath> [reportJsonPath]
//   node t3-merge-db.mjs merge-summaries <baseLocalDbPath> <cloudDbPath> <outputMergedDbPath> [reportJsonPath]

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

function writeReport(reportPath, obj) {
  const json = JSON.stringify(obj, null, 2);
  if (reportPath) {
    fs.mkdirSync(path.dirname(reportPath), { recursive: true });
    fs.writeFileSync(reportPath, json, "utf8");
  }
  console.log(json);
}

function getColumnNames(db, schema, table) {
  const rows = db.prepare(`PRAGMA ${schema}.table_info("${table}")`).all();
  return rows.map((r) => r.name);
}

function tableExists(db, schema, table) {
  const row = db
    .prepare(`SELECT 1 FROM ${schema}.sqlite_master WHERE type='table' AND name=?`)
    .get(table);
  return !!row;
}

function commonColumns(db, table, exclude = []) {
  const mainCols = new Set(getColumnNames(db, "main", table));
  const srcCols = getColumnNames(db, "src", table);
  const excl = new Set(exclude);
  return srcCols.filter((c) => mainCols.has(c) && !excl.has(c));
}

function quoteCols(cols) {
  return cols.map((c) => `"${c}"`).join(", ");
}

function copyDbWithSidecars(srcDbPath, dstDbPath) {
  fs.mkdirSync(path.dirname(dstDbPath), { recursive: true });
  fs.copyFileSync(srcDbPath, dstDbPath);
  for (const suffix of ["-wal", "-shm"]) {
    const s = srcDbPath + suffix;
    const d = dstDbPath + suffix;
    if (fs.existsSync(s)) {
      fs.copyFileSync(s, d);
    } else if (fs.existsSync(d)) {
      fs.unlinkSync(d);
    }
  }
}

function checkpointDb(dbPath) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    db.exec("PRAGMA journal_mode=DELETE;");
    const check = db.prepare("PRAGMA integrity_check;").get();
    const ok = check && Object.values(check)[0] === "ok";
    if (!ok) {
      throw new Error(`integrity_check failed on ${dbPath}: ${JSON.stringify(check)}`);
    }
  } finally {
    db.close();
  }
  for (const suffix of ["-wal", "-shm"]) {
    const p = dbPath + suffix;
    if (fs.existsSync(p)) {
      try { fs.unlinkSync(p); } catch {}
    }
  }
}

function formatBranchTag(isoTs, sideLabel) {
  let stamp = "";
  if (isoTs) {
    const d = new Date(isoTs);
    if (!Number.isNaN(d.getTime())) {
      const pad = (n) => String(n).padStart(2, "0");
      stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    }
  }
  return stamp ? ` [Sync Branch ${sideLabel} ${stamp}]` : ` [Sync Branch ${sideLabel}]`;
}

function remapJsonValue(val, idMap) {
  if (typeof val === "string") {
    return idMap.has(val) ? idMap.get(val) : val;
  }
  if (Array.isArray(val)) {
    return val.map((item) => remapJsonValue(item, idMap));
  }
  if (val && typeof val === "object") {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = remapJsonValue(v, idMap);
    }
    return out;
  }
  return val;
}

function remapJsonString(jsonStr, idMap, mutator = null) {
  if (typeof jsonStr !== "string" || jsonStr.length === 0) return jsonStr;
  try {
    const parsed = JSON.parse(jsonStr);
    const remapped = remapJsonValue(parsed, idMap);
    if (mutator) mutator(remapped);
    return JSON.stringify(remapped);
  } catch {
    return jsonStr;
  }
}

function remapScalar(val, idMap) {
  if (typeof val === "string" && idMap.has(val)) {
    return idMap.get(val);
  }
  return val;
}

// Tables scoped by thread_id (ordered cleanly; count tables are auto-maintained by SQLite triggers)
const THREAD_CHILD_TABLES = [
  { table: "orchestration_v2_projection_nodes", pkCols: ["node_id"] },
  { table: "orchestration_v2_projection_plans", pkCols: ["plan_id"] },
  { table: "orchestration_v2_projection_checkpoint_scopes", pkCols: ["scope_id"] },
  { table: "orchestration_v2_projection_checkpoints", pkCols: ["checkpoint_id"] },
  { table: "orchestration_v2_projection_context_handoffs", pkCols: ["context_handoff_id"] },
  { table: "orchestration_v2_projection_provider_sessions", pkCols: ["provider_session_id"] },
  { table: "orchestration_v2_projection_provider_session_bindings", pkCols: [] },
  { table: "orchestration_v2_projection_provider_threads", pkCols: ["provider_thread_id"] },
  { table: "orchestration_v2_projection_provider_turns", pkCols: ["provider_turn_id"] },
  { table: "orchestration_v2_projection_runs", pkCols: ["run_id"] },
  { table: "orchestration_v2_projection_run_attempts", pkCols: ["attempt_id"] },
  { table: "orchestration_v2_projection_runtime_requests", pkCols: ["runtime_request_id"] },
  { table: "orchestration_v2_projection_subagents", pkCols: ["subagent_id"] },
  { table: "orchestration_v2_projection_turn_items", pkCols: ["turn_item_id"] },
  { table: "orchestration_v2_turn_item_positions", pkCols: [] },
  { table: "orchestration_v2_effect_outbox", pkCols: ["effect_id", "command_id"] },
  { table: "orchestration_v2_projection_messages", pkCols: ["message_id"] }, // inserted after thread row for FTS5 triggers
];

/**
 * Clones a diverging thread from `sourceSchema` ('main' or 'src') into `main`
 * under a brand-new thread_id so ZERO messages are lost when both PCs edited the same chat.
 */
function cloneThreadAsBranch(db, sourceSchema, oldThreadId, sideLabel) {
  const newThreadId = crypto.randomUUID();
  const idMap = new Map([[oldThreadId, newThreadId]]);

  const registerId = (val) => {
    if (typeof val === "string" && val.length > 0 && !idMap.has(val)) {
      idMap.set(val, crypto.randomUUID());
    }
  };

  // 1. Collect all thread-scoped primary keys & event/command IDs to remap cleanly
  for (const spec of THREAD_CHILD_TABLES) {
    if (!tableExists(db, sourceSchema, spec.table) || !tableExists(db, "main", spec.table)) continue;
    if (spec.pkCols.length === 0) continue;
    const rows = db
      .prepare(`SELECT ${quoteCols(spec.pkCols)} FROM ${sourceSchema}."${spec.table}" WHERE thread_id = ?`)
      .all(oldThreadId);
    for (const r of rows) {
      for (const col of spec.pkCols) registerId(r[col]);
    }
  }

  const hasEvents = tableExists(db, sourceSchema, "orchestration_events") && tableExists(db, "main", "orchestration_events");
  if (hasEvents) {
    const evRows = db
      .prepare(`SELECT event_id, command_id FROM ${sourceSchema}.orchestration_events WHERE aggregate_kind = 'thread' AND stream_id = ?`)
      .all(oldThreadId);
    for (const r of evRows) {
      registerId(r.event_id);
      registerId(r.command_id);
    }
  }

  const hasV2Events = tableExists(db, sourceSchema, "orchestration_v2_events") && tableExists(db, "main", "orchestration_v2_events");
  if (hasV2Events) {
    const evRows = db
      .prepare(`SELECT event_id, command_id FROM ${sourceSchema}.orchestration_v2_events WHERE thread_id = ?`)
      .all(oldThreadId);
    for (const r of evRows) {
      registerId(r.event_id);
      registerId(r.command_id);
    }
  }

  // 2. Clone thread row FIRST (with branch title tag & detached active_provider_thread_id)
  const threadRow = db
    .prepare(`SELECT * FROM ${sourceSchema}.orchestration_v2_projection_threads WHERE thread_id = ?`)
    .get(oldThreadId);
  if (!threadRow) {
    throw new Error(`Cannot clone missing thread ${oldThreadId} from ${sourceSchema}`);
  }

  const threadCols =
    sourceSchema === "main"
      ? getColumnNames(db, "main", "orchestration_v2_projection_threads")
      : commonColumns(db, "orchestration_v2_projection_threads");

  const baseTitle = (threadRow.title || "Untitled Chat").replace(/\s*\[Sync Branch [^\]]+\]$/, "");
  const branchTitle = baseTitle + formatBranchTag(threadRow.updated_at, sideLabel);

  const threadVals = threadCols.map((col) => {
    if (col === "thread_id") return newThreadId;
    if (col === "title") return branchTitle;
    if (col === "active_provider_thread_id") return null;
    if (col === "archived_at") return null;
    if (col === "deleted_at") return null;
    if (col === "payload_json") {
      return remapJsonString(threadRow[col], idMap, (obj) => {
        obj.id = newThreadId;
        obj.title = branchTitle;
        obj.titleRenamed = true;
        obj.activeProviderThreadId = null;
        obj.archivedAt = null;
        obj.deletedAt = null;
      });
    }
    return remapScalar(threadRow[col], idMap);
  });

  const threadPlaceholders = threadCols.map(() => "?").join(", ");
  db.prepare(
    `INSERT INTO main.orchestration_v2_projection_threads (${quoteCols(threadCols)}) VALUES (${threadPlaceholders})`
  ).run(...threadVals);

  // 3. Clone all child rows with remapped IDs (triggers populate counts & FTS5 search index)
  for (const spec of THREAD_CHILD_TABLES) {
    if (!tableExists(db, sourceSchema, spec.table) || !tableExists(db, "main", spec.table)) continue;
    const cols =
      sourceSchema === "main"
        ? getColumnNames(db, "main", spec.table)
        : commonColumns(db, spec.table);
    if (cols.length === 0) continue;

    const rows = db
      .prepare(`SELECT ${quoteCols(cols)} FROM ${sourceSchema}."${spec.table}" WHERE thread_id = ?`)
      .all(oldThreadId);
    if (rows.length === 0) continue;

    const placeholders = cols.map(() => "?").join(", ");
    const insertStmt = db.prepare(
      `INSERT OR REPLACE INTO main."${spec.table}" (${quoteCols(cols)}) VALUES (${placeholders})`
    );

    for (const row of rows) {
      const vals = cols.map((col) => {
        if (col === "thread_id") return newThreadId;
        if (spec.table === "orchestration_v2_projection_provider_sessions" && col === "status") {
          return "closed";
        }
        if (col === "payload_json" || col === "metadata_json") {
          return remapJsonString(row[col], idMap);
        }
        return remapScalar(row[col], idMap);
      });
      insertStmt.run(...vals);
    }
  }

  // 4. Clone orchestration_events (omitting sequence so AUTOINCREMENT assigns fresh values)
  if (hasEvents) {
    const evCols =
      sourceSchema === "main"
        ? getColumnNames(db, "main", "orchestration_events").filter((c) => c !== "sequence")
        : commonColumns(db, "orchestration_events", ["sequence"]);
    const rows = db
      .prepare(
        `SELECT ${quoteCols(evCols)} FROM ${sourceSchema}.orchestration_events WHERE aggregate_kind = 'thread' AND stream_id = ? ORDER BY sequence ASC`
      )
      .all(oldThreadId);
    if (rows.length > 0) {
      const placeholders = evCols.map(() => "?").join(", ");
      const insertStmt = db.prepare(
        `INSERT OR IGNORE INTO main.orchestration_events (${quoteCols(evCols)}) VALUES (${placeholders})`
      );
      for (const row of rows) {
        const vals = evCols.map((col) => {
          if (col === "stream_id") return newThreadId;
          if (col === "payload_json" || col === "metadata_json") {
            return remapJsonString(row[col], idMap);
          }
          return remapScalar(row[col], idMap);
        });
        insertStmt.run(...vals);
      }
    }
  }

  if (hasV2Events) {
    const evCols =
      sourceSchema === "main"
        ? getColumnNames(db, "main", "orchestration_v2_events").filter((c) => c !== "sequence")
        : commonColumns(db, "orchestration_v2_events", ["sequence"]);
    const rows = db
      .prepare(`SELECT ${quoteCols(evCols)} FROM ${sourceSchema}.orchestration_v2_events WHERE thread_id = ? ORDER BY sequence ASC`)
      .all(oldThreadId);
    if (rows.length > 0) {
      const placeholders = evCols.map(() => "?").join(", ");
      const insertStmt = db.prepare(
        `INSERT OR IGNORE INTO main.orchestration_v2_events (${quoteCols(evCols)}) VALUES (${placeholders})`
      );
      for (const row of rows) {
        const vals = evCols.map((col) => {
          if (col === "thread_id") return newThreadId;
          if (col === "payload_json") return remapJsonString(row[col], idMap);
          return remapScalar(row[col], idMap);
        });
        insertStmt.run(...vals);
      }
    }
  }

  return {
    originalThreadId: oldThreadId,
    branchThreadId: newThreadId,
    branchTitle,
    preservedSide: sideLabel,
    updatedAt: threadRow.updated_at,
  };
}

function getThreadMessageIdSet(db, schema, threadId) {
  const rows = db
    .prepare(`SELECT message_id FROM ${schema}.orchestration_v2_projection_messages WHERE thread_id = ?`)
    .all(threadId);
  return new Set(rows.map((r) => r.message_id));
}

function detectThreadDivergence(db, threadId) {
  const localSet = getThreadMessageIdSet(db, "main", threadId);
  const cloudSet = getThreadMessageIdSet(db, "src", threadId);

  let localOnly = 0;
  for (const id of localSet) {
    if (!cloudSet.has(id)) localOnly++;
  }
  let cloudOnly = 0;
  for (const id of cloudSet) {
    if (!localSet.has(id)) cloudOnly++;
  }
  return {
    diverged: localOnly > 0 && cloudOnly > 0,
    localOnly,
    cloudOnly,
  };
}

function mergeStateDb(localDbPath, cloudDbPath, outputDbPath) {
  const tmpCloud = outputDbPath + ".cloud-stage.sqlite";
  copyDbWithSidecars(localDbPath, outputDbPath);
  copyDbWithSidecars(cloudDbPath, tmpCloud);

  // Checkpoint both staged copies so all WAL frames are materialized cleanly
  checkpointDb(outputDbPath);
  checkpointDb(tmpCloud);

  const stats = {
    ok: false,
    projectsAdded: [],
    projectsUpdated: [],
    projectsKeptLocal: 0,
    threadsAdded: [],
    threadsUpdated: [],
    threadsKeptLocal: 0,
    branchesPreserved: [],
    groupsDeduplicated: [],
  };

  const db = new DatabaseSync(outputDbPath);
  try {
    db.exec(`ATTACH DATABASE '${tmpCloud.replace(/'/g, "''")}' AS src;`);

    db.exec("BEGIN IMMEDIATE;");
    try {
      // ---------------------------------------------------------------------
      // 1. Merge Projects (projection_projects + project events/receipts)
      // ---------------------------------------------------------------------
      if (tableExists(db, "main", "projection_projects") && tableExists(db, "src", "projection_projects")) {
        const projCols = commonColumns(db, "projection_projects");
        const projColsSql = quoteCols(projCols);

        const localProjects = new Map();
        for (const r of db.prepare("SELECT project_id, title, updated_at FROM main.projection_projects").all()) {
          localProjects.set(r.project_id, r);
        }

        const cloudProjects = db
          .prepare("SELECT project_id, title, updated_at FROM src.projection_projects")
          .all();

        const evCols = tableExists(db, "main", "orchestration_events") && tableExists(db, "src", "orchestration_events")
          ? commonColumns(db, "orchestration_events", ["sequence"])
          : [];
        const rcptCols = tableExists(db, "main", "orchestration_command_receipts") && tableExists(db, "src", "orchestration_command_receipts")
          ? commonColumns(db, "orchestration_command_receipts")
          : [];

        for (const cp of cloudProjects) {
          const lp = localProjects.get(cp.project_id);
          const shouldCopy = !lp || (cp.updated_at && (!lp.updated_at || cp.updated_at > lp.updated_at));

          if (!shouldCopy) {
            stats.projectsKeptLocal++;
            continue;
          }

          if (lp) {
            db.prepare("DELETE FROM main.projection_projects WHERE project_id = ?").run(cp.project_id);
            if (evCols.length > 0) {
              db.prepare("DELETE FROM main.orchestration_events WHERE aggregate_kind = 'project' AND stream_id = ?").run(cp.project_id);
            }
            if (rcptCols.length > 0) {
              db.prepare("DELETE FROM main.orchestration_command_receipts WHERE aggregate_kind = 'project' AND aggregate_id = ?").run(cp.project_id);
            }
            stats.projectsUpdated.push({ id: cp.project_id, title: cp.title, updated_at: cp.updated_at });
          } else {
            stats.projectsAdded.push({ id: cp.project_id, title: cp.title, updated_at: cp.updated_at });
          }

          db.prepare(
            `INSERT INTO main.projection_projects (${projColsSql}) SELECT ${projColsSql} FROM src.projection_projects WHERE project_id = ?`
          ).run(cp.project_id);

          if (evCols.length > 0) {
            const evColsSql = quoteCols(evCols);
            db.prepare(
              `INSERT OR IGNORE INTO main.orchestration_events (${evColsSql}) SELECT ${evColsSql} FROM src.orchestration_events WHERE aggregate_kind = 'project' AND stream_id = ? ORDER BY sequence ASC`
            ).run(cp.project_id);
          }
          if (rcptCols.length > 0) {
            const rcptColsSql = quoteCols(rcptCols);
            db.prepare(
              `INSERT OR IGNORE INTO main.orchestration_command_receipts (${rcptColsSql}) SELECT ${rcptColsSql} FROM src.orchestration_command_receipts WHERE aggregate_kind = 'project' AND aggregate_id = ?`
            ).run(cp.project_id);
          }
        }
      }

      // ---------------------------------------------------------------------
      // 2. Merge Threads / Chats (with True Divergence / Branch Preservation)
      // ---------------------------------------------------------------------
      if (
        tableExists(db, "main", "orchestration_v2_projection_threads") &&
        tableExists(db, "src", "orchestration_v2_projection_threads")
      ) {
        const localThreads = new Map();
        for (const r of db
          .prepare(
            `SELECT t.thread_id, t.title, t.updated_at,
                    (SELECT COUNT(*) FROM main.orchestration_v2_projection_messages m WHERE m.thread_id = t.thread_id) AS msg_count,
                    COALESCE((SELECT MAX(e.stream_version) FROM main.orchestration_events e WHERE e.aggregate_kind = 'thread' AND e.stream_id = t.thread_id), 0) AS max_ver
             FROM main.orchestration_v2_projection_threads t`
          )
          .all()) {
          localThreads.set(r.thread_id, r);
        }

        const cloudThreads = db
          .prepare(
            `SELECT t.thread_id, t.title, t.updated_at,
                    (SELECT COUNT(*) FROM src.orchestration_v2_projection_messages m WHERE m.thread_id = t.thread_id) AS msg_count,
                    COALESCE((SELECT MAX(e.stream_version) FROM src.orchestration_events e WHERE e.aggregate_kind = 'thread' AND e.stream_id = t.thread_id), 0) AS max_ver
             FROM src.orchestration_v2_projection_threads t`
          )
          .all();

        const threadColsSql = quoteCols(commonColumns(db, "orchestration_v2_projection_threads"));

        const activeChildSpecs = [];
        for (const spec of THREAD_CHILD_TABLES) {
          if (tableExists(db, "main", spec.table) && tableExists(db, "src", spec.table)) {
            const cols = commonColumns(db, spec.table);
            if (cols.length > 0) {
              activeChildSpecs.push({ table: spec.table, colsSql: quoteCols(cols) });
            }
          }
        }

        const hasTransfers =
          tableExists(db, "main", "orchestration_v2_projection_context_transfers") &&
          tableExists(db, "src", "orchestration_v2_projection_context_transfers");
        const transferColsSql = hasTransfers
          ? quoteCols(commonColumns(db, "orchestration_v2_projection_context_transfers"))
          : "";

        const hasEvents =
          tableExists(db, "main", "orchestration_events") &&
          tableExists(db, "src", "orchestration_events");
        const evColsSql = hasEvents ? quoteCols(commonColumns(db, "orchestration_events", ["sequence"])) : "";

        const hasV2Events =
          tableExists(db, "main", "orchestration_v2_events") &&
          tableExists(db, "src", "orchestration_v2_events");
        const v2EvColsSql = hasV2Events ? quoteCols(commonColumns(db, "orchestration_v2_events", ["sequence"])) : "";

        const hasReceipts =
          tableExists(db, "main", "orchestration_command_receipts") &&
          tableExists(db, "src", "orchestration_command_receipts");
        const rcptColsSql = hasReceipts ? quoteCols(commonColumns(db, "orchestration_command_receipts")) : "";

        const hasV2Receipts =
          tableExists(db, "main", "orchestration_v2_command_receipts") &&
          tableExists(db, "src", "orchestration_v2_command_receipts");
        const v2RcptHasThreadId =
          hasV2Receipts && getColumnNames(db, "main", "orchestration_v2_command_receipts").includes("thread_id");
        const v2RcptColsSql = v2RcptHasThreadId ? quoteCols(commonColumns(db, "orchestration_v2_command_receipts")) : "";

        const hasTurnCounts = tableExists(db, "main", "orchestration_v2_projection_turn_item_counts");
        const hasThreadCounts = tableExists(db, "main", "orchestration_v2_projection_thread_item_counts");
        const hasOrdinalBuckets = tableExists(db, "main", "orchestration_v2_projection_turn_item_ordinal_buckets");

        // Build canonical Thread Group name -> { id, name } map from existing Local threads (T3 v164+)
        // so same-name groups created independently on two PCs unify under one canonical group.id.
        const localGroupByName = new Map();
        for (const gr of db
          .prepare("SELECT payload_json, deleted_at FROM main.orchestration_v2_projection_threads ORDER BY CASE WHEN deleted_at IS NULL THEN 0 ELSE 1 END, updated_at DESC")
          .all()) {
          if (typeof gr.payload_json !== "string") continue;
          try {
            const obj = JSON.parse(gr.payload_json);
            if (obj && obj.group && typeof obj.group.id === "string" && typeof obj.group.name === "string") {
              const gId = obj.group.id.trim();
              const gName = obj.group.name.trim();
              if (gId && gName) {
                const key = gName.toLowerCase();
                if (!localGroupByName.has(key)) {
                  localGroupByName.set(key, { id: gId, name: gName });
                }
              }
            }
          } catch {}
        }

        const dedupThreadGroup = (targetThreadId) => {
          const row = db
            .prepare("SELECT payload_json FROM main.orchestration_v2_projection_threads WHERE thread_id = ?")
            .get(targetThreadId);
          if (!row || typeof row.payload_json !== "string") return;
          let obj;
          try { obj = JSON.parse(row.payload_json); } catch { return; }
          if (!obj || !obj.group || typeof obj.group.id !== "string" || typeof obj.group.name !== "string") return;
          const oldGroupId = obj.group.id.trim();
          const gName = obj.group.name.trim();
          if (!oldGroupId || !gName) return;
          const key = gName.toLowerCase();
          const canonical = localGroupByName.get(key);
          if (!canonical) {
            localGroupByName.set(key, { id: oldGroupId, name: gName });
            return;
          }
          if (canonical.id === oldGroupId) return;

          obj.group = { ...obj.group, id: canonical.id, name: canonical.name };
          db.prepare("UPDATE main.orchestration_v2_projection_threads SET payload_json = ? WHERE thread_id = ?")
            .run(JSON.stringify(obj), targetThreadId);

          if (hasEvents) {
            const tagEvs = db
              .prepare("SELECT sequence, payload_json FROM main.orchestration_events WHERE aggregate_kind = 'thread' AND stream_id = ? AND event_type = 'thread.tags-updated'")
              .all(targetThreadId);
            const updEv = db.prepare("UPDATE main.orchestration_events SET payload_json = ? WHERE sequence = ?");
            for (const ev of tagEvs) {
              if (typeof ev.payload_json !== "string") continue;
              try {
                const evObj = JSON.parse(ev.payload_json);
                if (evObj && evObj.group && evObj.group.id === oldGroupId) {
                  evObj.group = { ...evObj.group, id: canonical.id, name: canonical.name };
                  updEv.run(JSON.stringify(evObj), ev.sequence);
                }
              } catch {}
            }
          }

          stats.groupsDeduplicated.push({
            threadId: targetThreadId,
            groupName: canonical.name,
            fromGroupId: oldGroupId,
            toGroupId: canonical.id,
          });
        };

        for (const ct of cloudThreads) {
          const lt = localThreads.get(ct.thread_id);
          const tid = ct.thread_id;

          let takeCloud = false;
          if (!lt) {
            takeCloud = true;
          } else if (ct.updated_at && (!lt.updated_at || ct.updated_at > lt.updated_at)) {
            takeCloud = true;
          } else if (ct.updated_at === lt.updated_at) {
            if (ct.max_ver > lt.max_ver || ct.msg_count > lt.msg_count) {
              takeCloud = true;
            }
          }

          // Check for TRUE divergence when the same thread_id exists on both sides
          if (lt) {
            const div = detectThreadDivergence(db, tid);
            if (div.diverged) {
              if (takeCloud) {
                // Cloud wins original thread_id; preserve Local's diverged messages as a new branch thread!
                const branchInfo = cloneThreadAsBranch(db, "main", tid, "Local");
                branchInfo.localOnlyMessages = div.localOnly;
                branchInfo.cloudOnlyMessages = div.cloudOnly;
                stats.branchesPreserved.push(branchInfo);
              } else {
                // Local wins original thread_id; preserve Cloud's diverged messages as a new branch thread!
                const branchInfo = cloneThreadAsBranch(db, "src", tid, "Cloud");
                dedupThreadGroup(branchInfo.branchThreadId);
                branchInfo.localOnlyMessages = div.localOnly;
                branchInfo.cloudOnlyMessages = div.cloudOnly;
                stats.branchesPreserved.push(branchInfo);
                stats.threadsKeptLocal++;
                continue;
              }
            }
          }

          if (!takeCloud) {
            stats.threadsKeptLocal++;
            continue;
          }

          if (lt) {
            for (let i = activeChildSpecs.length - 1; i >= 0; i--) {
              db.prepare(`DELETE FROM main."${activeChildSpecs[i].table}" WHERE thread_id = ?`).run(tid);
            }
            if (hasTransfers) {
              db.prepare(
                "DELETE FROM main.orchestration_v2_projection_context_transfers WHERE source_thread_id = ? OR target_thread_id = ?"
              ).run(tid, tid);
            }
            if (hasTurnCounts) {
              db.prepare("DELETE FROM main.orchestration_v2_projection_turn_item_counts WHERE thread_id = ?").run(tid);
            }
            if (hasThreadCounts) {
              db.prepare("DELETE FROM main.orchestration_v2_projection_thread_item_counts WHERE thread_id = ?").run(tid);
            }
            if (hasOrdinalBuckets) {
              db.prepare("DELETE FROM main.orchestration_v2_projection_turn_item_ordinal_buckets WHERE thread_id = ?").run(tid);
            }
            if (hasEvents) {
              db.prepare("DELETE FROM main.orchestration_events WHERE aggregate_kind = 'thread' AND stream_id = ?").run(tid);
            }
            if (hasV2Events) {
              db.prepare("DELETE FROM main.orchestration_v2_events WHERE thread_id = ?").run(tid);
            }
            if (hasReceipts) {
              db.prepare("DELETE FROM main.orchestration_command_receipts WHERE aggregate_kind = 'thread' AND aggregate_id = ?").run(tid);
            }
            if (v2RcptHasThreadId) {
              db.prepare("DELETE FROM main.orchestration_v2_command_receipts WHERE thread_id = ?").run(tid);
            }
            db.prepare("DELETE FROM main.orchestration_v2_projection_threads WHERE thread_id = ?").run(tid);
            stats.threadsUpdated.push({ id: tid, title: ct.title, updated_at: ct.updated_at });
          } else {
            stats.threadsAdded.push({ id: tid, title: ct.title, updated_at: ct.updated_at });
          }

          // Insert thread row FIRST so message FTS5 triggers see it
          db.prepare(
            `INSERT INTO main.orchestration_v2_projection_threads (${threadColsSql}) SELECT ${threadColsSql} FROM src.orchestration_v2_projection_threads WHERE thread_id = ?`
          ).run(tid);

          for (const spec of activeChildSpecs) {
            db.prepare(
              `INSERT OR REPLACE INTO main."${spec.table}" (${spec.colsSql}) SELECT ${spec.colsSql} FROM src."${spec.table}" WHERE thread_id = ?`
            ).run(tid);
          }

          if (hasTransfers) {
            db.prepare(
              `INSERT OR REPLACE INTO main.orchestration_v2_projection_context_transfers (${transferColsSql}) SELECT ${transferColsSql} FROM src.orchestration_v2_projection_context_transfers WHERE source_thread_id = ? OR target_thread_id = ?`
            ).run(tid, tid);
          }

          if (hasEvents) {
            db.prepare(
              `INSERT OR IGNORE INTO main.orchestration_events (${evColsSql}) SELECT ${evColsSql} FROM src.orchestration_events WHERE aggregate_kind = 'thread' AND stream_id = ? ORDER BY sequence ASC`
            ).run(tid);
          }
          if (hasV2Events) {
            db.prepare(
              `INSERT OR IGNORE INTO main.orchestration_v2_events (${v2EvColsSql}) SELECT ${v2EvColsSql} FROM src.orchestration_v2_events WHERE thread_id = ? ORDER BY sequence ASC`
            ).run(tid);
          }
          if (hasReceipts) {
            db.prepare(
              `INSERT OR IGNORE INTO main.orchestration_command_receipts (${rcptColsSql}) SELECT ${rcptColsSql} FROM src.orchestration_command_receipts WHERE aggregate_kind = 'thread' AND aggregate_id = ?`
            ).run(tid);
          }
          if (v2RcptHasThreadId) {
            db.prepare(
              `INSERT OR IGNORE INTO main.orchestration_v2_command_receipts (${v2RcptColsSql}) SELECT ${v2RcptColsSql} FROM src.orchestration_v2_command_receipts WHERE thread_id = ?`
            ).run(tid);
          }

          // Unify same-name Thread Groups (T3 v164+) so no duplicate same-name groups appear
          dedupThreadGroup(tid);
        }
      }

      db.exec("COMMIT;");
    } catch (err) {
      db.exec("ROLLBACK;");
      throw err;
    }

    db.exec("DETACH DATABASE src;");

    const check = db.prepare("PRAGMA integrity_check;").get();
    const ok = check && Object.values(check)[0] === "ok";
    if (!ok) {
      throw new Error(`Merged DB failed integrity_check: ${JSON.stringify(check)}`);
    }
    stats.ok = true;
  } finally {
    db.close();
    for (const suffix of ["", "-wal", "-shm"]) {
      const p = tmpCloud + suffix;
      if (fs.existsSync(p)) {
        try { fs.unlinkSync(p); } catch {}
      }
    }
  }

  return stats;
}

function mergeSummariesDb(localDbPath, cloudDbPath, outputDbPath) {
  const tmpCloud = outputDbPath + ".cloud-stage.sqlite";
  copyDbWithSidecars(localDbPath, outputDbPath);
  copyDbWithSidecars(cloudDbPath, tmpCloud);
  checkpointDb(outputDbPath);
  checkpointDb(tmpCloud);

  let added = 0;
  let updated = 0;
  const db = new DatabaseSync(outputDbPath);
  try {
    db.exec(`ATTACH DATABASE '${tmpCloud.replace(/'/g, "''")}' AS src;`);
    db.exec("BEGIN IMMEDIATE;");
    try {
      if (tableExists(db, "main", "conversation_summaries") && tableExists(db, "src", "conversation_summaries")) {
        const colsSql = quoteCols(commonColumns(db, "conversation_summaries"));
        const localMap = new Map();
        for (const r of db.prepare("SELECT conversation_id, last_modified_time FROM main.conversation_summaries").all()) {
          localMap.set(r.conversation_id, r.last_modified_time);
        }
        for (const r of db.prepare("SELECT conversation_id, last_modified_time FROM src.conversation_summaries").all()) {
          const prev = localMap.get(r.conversation_id);
          if (!prev || (r.last_modified_time && r.last_modified_time > prev)) {
            db.prepare(
              `INSERT OR REPLACE INTO main.conversation_summaries (${colsSql}) SELECT ${colsSql} FROM src.conversation_summaries WHERE conversation_id = ?`
            ).run(r.conversation_id);
            if (prev) updated++;
            else added++;
          }
        }
      }
      db.exec("COMMIT;");
    } catch (err) {
      db.exec("ROLLBACK;");
      throw err;
    }
    db.exec("DETACH DATABASE src;");
    const check = db.prepare("PRAGMA integrity_check;").get();
    if (!check || Object.values(check)[0] !== "ok") {
      throw new Error(`Merged summaries DB failed integrity_check: ${JSON.stringify(check)}`);
    }
  } finally {
    db.close();
    for (const suffix of ["", "-wal", "-shm"]) {
      const p = tmpCloud + suffix;
      if (fs.existsSync(p)) {
        try { fs.unlinkSync(p); } catch {}
      }
    }
  }
  return { ok: true, added, updated };
}

function inspectDb(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    let maxMigrationId = null;
    if (tableExists(db, "main", "effect_sql_migrations")) {
      const row = db.prepare("SELECT MAX(migration_id) AS m FROM effect_sql_migrations").get();
      maxMigrationId = row && row.m != null ? Number(row.m) : null;
    }
    let projectCount = 0;
    if (tableExists(db, "main", "projection_projects")) {
      const row = db.prepare("SELECT COUNT(*) AS c FROM projection_projects WHERE deleted_at IS NULL").get();
      projectCount = row ? Number(row.c) : 0;
    }
    let threadCount = 0;
    if (tableExists(db, "main", "orchestration_v2_projection_threads")) {
      const row = db.prepare("SELECT COUNT(*) AS c FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL").get();
      threadCount = row ? Number(row.c) : 0;
    }
    return { ok: true, maxMigrationId, projectCount, threadCount };
  } finally {
    db.close();
  }
}

function normalizeWinPath(p) {
  if (typeof p !== "string") return "";
  return p.replace(/\//g, "\\").replace(/\\+$/, "");
}

function replacePathPrefix(fullPath, oldPrefix, newPrefix) {
  if (typeof fullPath !== "string" || !oldPrefix || !newPrefix) return fullPath;
  const normOld = normalizeWinPath(oldPrefix);
  const normNew = normalizeWinPath(newPrefix);
  if (!normOld || normOld.toLowerCase() === normNew.toLowerCase()) return fullPath;

  const usesForwardSlash = fullPath.includes("/") && !fullPath.includes("\\");
  const normFull = fullPath.replace(/\//g, "\\");
  const lowerFull = normFull.toLowerCase();
  const lowerOld = normOld.toLowerCase();

  if (lowerFull === lowerOld) {
    return usesForwardSlash ? normNew.replace(/\\/g, "/") : normNew;
  }
  if (lowerFull.startsWith(lowerOld + "\\")) {
    const rest = normFull.slice(normOld.length);
    const replaced = normNew + rest;
    return usesForwardSlash ? replaced.replace(/\\/g, "/") : replaced;
  }
  return fullPath;
}

function remapSinglePath(origPath, rules) {
  if (typeof origPath !== "string" || origPath.trim() === "") return origPath;
  let current = origPath;

  // 1. Automatic UserProfile prefix rewrite (e.g. C:\Users\chews -> C:\Users\chews_000)
  if (rules.sourceUserProfile && rules.targetUserProfile) {
    current = replacePathPrefix(current, rules.sourceUserProfile, rules.targetUserProfile);
  }

  // 2. Equivalent path roots (e.g. ["C:\\Projects", "D:\\Projects"])
  if (Array.isArray(rules.equivalentRoots)) {
    for (const group of rules.equivalentRoots) {
      if (!Array.isArray(group) || group.length < 2) continue;
      const normCurrent = current.replace(/\//g, "\\");
      const lowerCurrent = normCurrent.toLowerCase();

      const matchedRoot = group.find((r) => {
        const nr = normalizeWinPath(r).toLowerCase();
        return nr && (lowerCurrent === nr || lowerCurrent.startsWith(nr + "\\"));
      });
      if (!matchedRoot) continue;
      if (fs.existsSync(normCurrent)) continue;

      // Prefer a candidate root where the full remapped path exists on disk
      let chosen = null;
      for (const cand of group) {
        if (normalizeWinPath(cand).toLowerCase() === normalizeWinPath(matchedRoot).toLowerCase()) continue;
        const candidatePath = replacePathPrefix(current, matchedRoot, cand);
        if (fs.existsSync(candidatePath.replace(/\//g, "\\"))) {
          chosen = candidatePath;
          break;
        }
      }
      // Fallback: if matchedRoot itself doesn't exist on this PC (e.g. no D:\ drive), map to an existing root
      if (!chosen && !fs.existsSync(normalizeWinPath(matchedRoot))) {
        for (const cand of group) {
          if (normalizeWinPath(cand).toLowerCase() === normalizeWinPath(matchedRoot).toLowerCase()) continue;
          if (fs.existsSync(normalizeWinPath(cand))) {
            chosen = replacePathPrefix(current, matchedRoot, cand);
            break;
          }
        }
      }
      if (chosen) {
        current = chosen;
        break;
      }
    }
  }

  return current;
}

function remapPathsInJson(val, rules) {
  if (typeof val === "string") {
    return remapSinglePath(val, rules);
  }
  if (Array.isArray(val)) {
    return val.map((item) => remapPathsInJson(item, rules));
  }
  if (val && typeof val === "object") {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = remapPathsInJson(v, rules);
    }
    return out;
  }
  return val;
}

function remapPathsDb(dbPath, rules) {
  const remappedProjects = [];
  const missingProjects = [];
  let remappedThreads = 0;

  const db = new DatabaseSync(dbPath);
  try {
    db.exec("BEGIN IMMEDIATE;");
    try {
      if (tableExists(db, "main", "projection_projects")) {
        const cols = new Set(getColumnNames(db, "main", "projection_projects"));
        const hasFavicon = cols.has("favicon_path");
        const hasTracked = cols.has("tracked_folders_json");

        const selectCols = ["project_id", "title", "workspace_root", "deleted_at"];
        if (hasFavicon) selectCols.push("favicon_path");
        if (hasTracked) selectCols.push("tracked_folders_json");

        const rows = db.prepare(`SELECT ${quoteCols(selectCols)} FROM projection_projects`).all();
        for (const r of rows) {
          const newRoot = remapSinglePath(r.workspace_root, rules);
          const newFavicon = hasFavicon && r.favicon_path ? remapSinglePath(r.favicon_path, rules) : r.favicon_path;
          let newTracked = r.tracked_folders_json;
          if (hasTracked && typeof r.tracked_folders_json === "string" && r.tracked_folders_json.length > 2) {
            try {
              const parsed = JSON.parse(r.tracked_folders_json);
              newTracked = JSON.stringify(remapPathsInJson(parsed, rules));
            } catch {}
          }

          if (newRoot !== r.workspace_root || newFavicon !== r.favicon_path || newTracked !== r.tracked_folders_json) {
            const setParts = ["workspace_root = ?"];
            const vals = [newRoot];
            if (hasFavicon) { setParts.push("favicon_path = ?"); vals.push(newFavicon); }
            if (hasTracked) { setParts.push("tracked_folders_json = ?"); vals.push(newTracked); }
            vals.push(r.project_id);
            db.prepare(`UPDATE projection_projects SET ${setParts.join(", ")} WHERE project_id = ?`).run(...vals);

            if (newRoot !== r.workspace_root) {
              remappedProjects.push({ id: r.project_id, title: r.title, from: r.workspace_root, to: newRoot });
            }
          }

          if (!r.deleted_at && newRoot && !fs.existsSync(newRoot.replace(/\//g, "\\"))) {
            missingProjects.push({ id: r.project_id, title: r.title, workspaceRoot: newRoot });
          }
        }
      }

      if (tableExists(db, "main", "orchestration_v2_projection_threads")) {
        const rows = db.prepare("SELECT thread_id, payload_json FROM orchestration_v2_projection_threads").all();
        const upd = db.prepare("UPDATE orchestration_v2_projection_threads SET payload_json = ? WHERE thread_id = ?");
        for (const r of rows) {
          if (typeof r.payload_json !== "string") continue;
          try {
            const obj = JSON.parse(r.payload_json);
            if (typeof obj.worktreePath === "string" && obj.worktreePath.length > 0) {
              const mapped = remapSinglePath(obj.worktreePath, rules);
              if (mapped !== obj.worktreePath) {
                obj.worktreePath = mapped;
                upd.run(JSON.stringify(obj), r.thread_id);
                remappedThreads++;
              }
            }
          } catch {}
        }
      }

      if (tableExists(db, "main", "orchestration_events")) {
        const rows = db
          .prepare("SELECT sequence, payload_json FROM orchestration_events WHERE aggregate_kind = 'project'")
          .all();
        const upd = db.prepare("UPDATE orchestration_events SET payload_json = ? WHERE sequence = ?");
        for (const r of rows) {
          if (typeof r.payload_json !== "string") continue;
          try {
            const obj = JSON.parse(r.payload_json);
            if (typeof obj.workspaceRoot === "string") {
              const mapped = remapSinglePath(obj.workspaceRoot, rules);
              if (mapped !== obj.workspaceRoot) {
                obj.workspaceRoot = mapped;
                upd.run(JSON.stringify(obj), r.sequence);
              }
            }
          } catch {}
        }
      }

      db.exec("COMMIT;");
    } catch (err) {
      db.exec("ROLLBACK;");
      throw err;
    }

    const check = db.prepare("PRAGMA integrity_check;").get();
    if (!check || Object.values(check)[0] !== "ok") {
      throw new Error(`DB failed integrity_check after path remap: ${JSON.stringify(check)}`);
    }
  } finally {
    db.close();
  }

  return {
    ok: true,
    remappedProjects,
    remappedThreads,
    missingProjects,
  };
}

// ---------------------------------------------------------------------------
// CLI Entrypoint
// ---------------------------------------------------------------------------
const [, , mode, ...args] = process.argv;

try {
  if (mode === "inspect") {
    const [dbPath, reportPath] = args;
    if (!dbPath) throw new Error("Usage: inspect <dbPath> [reportJsonPath]");
    const res = inspectDb(dbPath);
    writeReport(reportPath, res);
  } else if (mode === "checkpoint") {
    const [dbPath, reportPath] = args;
    if (!dbPath) throw new Error("Usage: checkpoint <dbPath> [reportJsonPath]");
    checkpointDb(dbPath);
    writeReport(reportPath, { ok: true, mode, dbPath, sizeBytes: fs.statSync(dbPath).size });
  } else if (mode === "remap-paths") {
    const [dbPath, rulesPath, reportPath] = args;
    if (!dbPath || !rulesPath) throw new Error("Usage: remap-paths <dbPath> <rulesJsonPath> [reportJsonPath]");
    const rules = JSON.parse(fs.readFileSync(rulesPath, "utf8"));
    const res = remapPathsDb(dbPath, rules);
    writeReport(reportPath, res);
  } else if (mode === "merge-state") {
    const [localDb, cloudDb, outDb, reportPath] = args;
    if (!localDb || !cloudDb || !outDb) {
      throw new Error("Usage: merge-state <localDb> <cloudDb> <outDb> [reportJsonPath]");
    }
    const res = mergeStateDb(localDb, cloudDb, outDb);
    writeReport(reportPath, res);
  } else if (mode === "merge-summaries") {
    const [localDb, cloudDb, outDb, reportPath] = args;
    if (!localDb || !cloudDb || !outDb) {
      throw new Error("Usage: merge-summaries <localDb> <cloudDb> <outDb> [reportJsonPath]");
    }
    const res = mergeSummariesDb(localDb, cloudDb, outDb);
    writeReport(reportPath, res);
  } else {
    throw new Error(`Unknown mode: ${mode}`);
  }
} catch (err) {
  const errObj = { ok: false, error: err && err.stack ? err.stack : String(err) };
  console.error(JSON.stringify(errObj, null, 2));
  process.exit(1);
}
