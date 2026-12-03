#!/usr/bin/env node
/**
 * ReleaseLog idempotent, batched, low-lock storage retention cleanup.
 *
 * Prunes unbounded Postgres history tables in small transactions with short
 * pauses so live workers/app do not experience lock contention, runs standard
 * VACUUM (ANALYZE) (never VACUUM FULL), and prunes aged files under
 * var/ai-harness/{context,outbox} and var/queue-maintenance/.
 *
 * Protected tables (NEVER pruned):
 *   published_releases, release_candidates, release_events, release_sources,
 *   source_checkpoints, users, subscriptions, sent_notifications, sent_digests,
 *   ai_review_runs.
 *
 * Protected var/ paths (NEVER pruned):
 *   var/ai-harness/state/*, active-run.json (and active context/outbox files),
 *   var/queue-maintenance/last-sweep.json (and its referenced backup/run files),
 *   any *.tmp in-flight files, symlinks, or subdirectories.
 */

import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const DEFAULT_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

const PROTECTED_TABLES = [
  "published_releases",
  "release_candidates",
  "release_events",
  "release_sources",
  "source_checkpoints",
  "users",
  "subscriptions",
  "sent_notifications",
  "sent_digests",
  "ai_review_runs",
];

const TARGET_TABLES = [
  "source_fetch_runs",
  "fetch_jobs",
  "ai_harness_events",
  "ai_harness_runs",
];

let stopSignal = null;
process.on("SIGTERM", () => {
  stopSignal = "SIGTERM";
});
process.on("SIGINT", () => {
  stopSignal = "SIGINT";
});

function parseIntOpt(raw, name, min, max, fallback) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  if (!/^\d+$/.test(String(raw))) {
    throw new Error(`invalid_${name}:${raw}`);
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(`out_of_range_${name}:${raw} (expected ${min}..${max})`);
  }
  return n;
}

function parseArgs(argv) {
  const args = argv.slice(2);
  let apply = false;
  let dryRun = false;
  let skipDb = false;
  let skipVar = false;
  let skipVacuum = false;
  let batchSize = parseIntOpt(process.env.RETENTION_BATCH_SIZE, "batch_size", 100, 20000, 5000);
  let pauseMs = parseIntOpt(process.env.RETENTION_PAUSE_MS, "pause_ms", 0, 5000, 100);
  let fetchDays = parseIntOpt(process.env.RETENTION_FETCH_DAYS, "fetch_days", 1, 3650, 14);
  let harnessDays = parseIntOpt(process.env.RETENTION_HARNESS_DAYS, "harness_days", 1, 3650, 30);
  let varDays = parseIntOpt(process.env.RETENTION_VAR_DAYS, "var_days", 1, 3650, 14);
  let container = process.env.RELEASELOG_DB_CONTAINER || "releaselog-db-1";
  let root = process.env.RELEASELOG_ROOT || DEFAULT_ROOT;

  for (const arg of args) {
    if (arg === "--help" || arg === "-h") {
      console.log(
        [
          "Usage: node scripts/retention-cleanup.mjs [--dry-run | --apply] [options]",
          "",
          "Options:",
          "  --dry-run             Report eligible rows and files without deleting (default)",
          "  --apply               Execute batched pruning, standard VACUUM (ANALYZE), and var/ cleanup",
          "  --batch-size=N        Rows per DB delete transaction (default: 5000, range: 100..20000)",
          "  --pause-ms=N          Milliseconds to pause between DB batches (default: 100, range: 0..5000)",
          "  --fetch-days=N        Retention days for source_fetch_runs & fetch_jobs (default: 14)",
          "  --harness-days=N      Retention days for ai_harness_events & ai_harness_runs (default: 30)",
          "  --var-days=N          Retention days for var/ai-harness/{context,outbox} & var/queue-maintenance (default: 14)",
          "  --db-container=NAME   Postgres container name (default: releaselog-db-1)",
          "  --skip-db             Skip Postgres retention",
          "  --skip-var            Skip var/ file retention",
          "  --skip-vacuum         Skip standard VACUUM (ANALYZE) after DB pruning",
        ].join("\n"),
      );
      process.exit(0);
    } else if (arg === "--apply") {
      apply = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--skip-db") {
      skipDb = true;
    } else if (arg === "--skip-var") {
      skipVar = true;
    } else if (arg === "--skip-vacuum") {
      skipVacuum = true;
    } else if (arg.startsWith("--batch-size=")) {
      batchSize = parseIntOpt(arg.slice(13), "batch_size", 100, 20000, 5000);
    } else if (arg.startsWith("--pause-ms=")) {
      pauseMs = parseIntOpt(arg.slice(11), "pause_ms", 0, 5000, 100);
    } else if (arg.startsWith("--fetch-days=")) {
      fetchDays = parseIntOpt(arg.slice(13), "fetch_days", 1, 3650, 14);
    } else if (arg.startsWith("--harness-days=")) {
      harnessDays = parseIntOpt(arg.slice(15), "harness_days", 1, 3650, 30);
    } else if (arg.startsWith("--var-days=")) {
      varDays = parseIntOpt(arg.slice(11), "var_days", 1, 3650, 14);
    } else if (arg.startsWith("--db-container=")) {
      container = arg.slice(15);
    } else {
      throw new Error(`unknown_argument:${arg}`);
    }
  }

  if (apply && dryRun) {
    throw new Error("cannot_combine_dry_run_and_apply");
  }
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(container)) {
    throw new Error(`invalid_db_container:${container}`);
  }

  return {
    mode: apply ? "apply" : "dry_run",
    apply,
    skipDb,
    skipVar,
    skipVacuum,
    batchSize,
    pauseMs,
    fetchDays,
    harnessDays,
    varDays,
    container,
    root: resolve(root),
  };
}

function sleep(ms) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function sqlLiteral(value) {
  const text = String(value);
  if (text.includes("\0")) {
    throw new Error("nul_byte_in_sql_literal");
  }
  return `'${text.replace(/'/g, "''")}'`;
}

function readJsonSafe(filePath) {
  try {
    if (!existsSync(filePath)) return null;
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function atomicWriteJson(filePath, data) {
  const tmpPath = `${filePath}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmpPath, filePath);
}

function runPsql(container, sql, { timeoutMs = 60000 } = {}) {
  const result = spawnSync(
    "docker",
    [
      "exec",
      "-i",
      container,
      "sh",
      "-c",
      'exec psql -X -v ON_ERROR_STOP=1 -qAt -U "$POSTGRES_USER" -d "$POSTGRES_DB"',
    ],
    {
      input: sql,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 32 * 1024 * 1024,
    },
  );
  if (result.error) {
    throw new Error(`psql_spawn_error:${result.error.message}`);
  }
  if (result.status !== 0) {
    const stderr = (result.stderr || "").trim();
    const err = new Error(`psql_failed(code=${result.status}):${stderr || result.stdout?.trim() || "unknown"}`);
    err.stderr = stderr;
    err.isLockTimeout = /lock timeout|deadlock detected/i.test(stderr);
    throw err;
  }
  return (result.stdout || "").trim();
}

async function runPsqlWithLockRetry(container, sql, { timeoutMs = 60000, maxAttempts = 4 } = {}) {
  const backoffs = [500, 1500, 3000];
  let attempt = 0;
  while (true) {
    attempt += 1;
    try {
      return runPsql(container, sql, { timeoutMs });
    } catch (error) {
      if (error?.isLockTimeout && attempt < maxAttempts && !stopSignal) {
        const waitMs = backoffs[Math.min(attempt - 1, backoffs.length - 1)];
        await sleep(waitMs);
        continue;
      }
      throw error;
    }
  }
}

function queryJson(container, selectJsonSql, { timeoutMs = 60000 } = {}) {
  const wrapped = `SET standard_conforming_strings = on; SET max_parallel_workers_per_gather = 0; SET lock_timeout = '3s'; SET statement_timeout = '45s';\n${selectJsonSql}`;
  const out = runPsql(container, wrapped, { timeoutMs });
  if (!out) return null;
  return JSON.parse(out);
}

function captureDbSnapshot(container) {
  const allTables = [...TARGET_TABLES, ...PROTECTED_TABLES];
  const tableListSql = allTables.map(sqlLiteral).join(", ");
  const protectedCountSql = PROTECTED_TABLES.map(
    (tbl) => `'${tbl}', (SELECT count(*) FROM public.${tbl})`,
  ).join(", ");
  const targetCountSql = TARGET_TABLES.map(
    (tbl) => `'${tbl}', (SELECT count(*) FROM public.${tbl})`,
  ).join(", ");

  const sql = `
SELECT json_build_object(
  'capturedAt', now(),
  'databaseBytes', pg_database_size(current_database()),
  'databaseSizePretty', pg_size_pretty(pg_database_size(current_database())),
  'hasSourceFetchRunsJobIdIndex', EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname = 'public'
      AND tablename = 'source_fetch_runs'
      AND indexname = 'idx_source_fetch_runs_job_id'
  ),
  'targetExactCounts', json_build_object(${targetCountSql}),
  'protectedExactCounts', json_build_object(${protectedCountSql}),
  'tables', (
    SELECT coalesce(json_agg(t ORDER BY t.total_bytes DESC), '[]'::json)
    FROM (
      SELECT
        c.relname AS table_name,
        pg_total_relation_size(c.oid) AS total_bytes,
        pg_size_pretty(pg_total_relation_size(c.oid)) AS total_size,
        pg_relation_size(c.oid) AS heap_bytes,
        pg_size_pretty(pg_relation_size(c.oid)) AS heap_size,
        pg_indexes_size(c.oid) AS index_bytes,
        pg_size_pretty(pg_indexes_size(c.oid)) AS index_size,
        pg_total_relation_size(c.oid) - pg_relation_size(c.oid) - pg_indexes_size(c.oid) AS toast_bytes,
        coalesce(s.n_live_tup, 0) AS n_live_tup,
        coalesce(s.n_dead_tup, 0) AS n_dead_tup,
        s.last_vacuum,
        s.last_autovacuum,
        s.last_analyze,
        s.last_autoanalyze
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_stat_user_tables s ON s.relid = c.oid
      WHERE n.nspname = 'public'
        AND c.relkind = 'r'
        AND c.relname IN (${tableListSql})
    ) t
  )
);`;
  return queryJson(container, sql, { timeoutMs: 90000 });
}

function getDbEligibility(container, { fetchDays, harnessDays, activeRunId }) {
  const activeRunClauseRuns = activeRunId ? `AND id <> ${sqlLiteral(activeRunId)}` : "";
  const activeRunClauseEvents = activeRunId ? `AND run_id <> ${sqlLiteral(activeRunId)}` : "";

  const sql = `
WITH latest_runs AS (
  SELECT DISTINCT ON (source_id) source_id, id
  FROM public.source_fetch_runs
  ORDER BY source_id, started_at DESC, id DESC
),
sfr_by_source AS (
  SELECT
    l.source_id,
    l.id AS latest_id,
    count(r.id) FILTER (
      WHERE r.started_at < now() - make_interval(days => ${fetchDays})
        AND r.id <> l.id
    ) AS eligible
  FROM latest_runs l
  LEFT JOIN public.source_fetch_runs r
    ON r.source_id = l.source_id
   AND r.started_at < now() - make_interval(days => ${fetchDays})
   AND r.id <> l.id
  GROUP BY l.source_id, l.id
)
SELECT json_build_object(
  'sourceFetchRuns', json_build_object(
    'retentionDays', ${fetchDays},
    'distinctSources', (SELECT count(*) FROM latest_runs),
    'eligibleTotal', (SELECT coalesce(sum(eligible), 0) FROM sfr_by_source),
    'sourcesWithEligible', (
      SELECT coalesce(
        json_agg(
          json_build_object('sourceId', source_id, 'latestId', latest_id, 'eligible', eligible)
          ORDER BY eligible DESC, source_id ASC
        ),
        '[]'::json
      )
      FROM sfr_by_source
      WHERE eligible > 0
    )
  ),
  'fetchJobs', json_build_object(
    'retentionDays', ${fetchDays},
    'eligibleDone', (
      SELECT count(*)
      FROM public.fetch_jobs
      WHERE status = 'done'
        AND run_after < now() - make_interval(days => ${fetchDays})
        AND coalesce(finished_at, updated_at, created_at) < now() - make_interval(days => ${fetchDays})
    ),
    'eligibleFailed', (
      SELECT count(*)
      FROM public.fetch_jobs
      WHERE status = 'failed'
        AND run_after < now() - make_interval(days => ${fetchDays})
        AND coalesce(finished_at, updated_at, created_at) < now() - make_interval(days => ${fetchDays})
    )
  ),
  'aiHarnessEvents', json_build_object(
    'retentionDays', ${harnessDays},
    'eligibleTotal', (
      SELECT count(*)
      FROM public.ai_harness_events
      WHERE created_at < now() - make_interval(days => ${harnessDays})
        ${activeRunClauseEvents}
    )
  ),
  'aiHarnessRuns', json_build_object(
    'retentionDays', ${harnessDays},
    'eligibleTotal', (
      SELECT count(*)
      FROM public.ai_harness_runs
      WHERE started_at < now() - make_interval(days => ${harnessDays})
        ${activeRunClauseRuns}
    )
  )
);`;
  return queryJson(container, sql, { timeoutMs: 90000 });
}

function runBatchDeleteCount(container, sql) {
  return runPsqlWithLockRetry(container, sql, { timeoutMs: 60000 }).then((out) => {
    const lines = out.split(/\r?\n/).filter(Boolean);
    const count = Number(lines[lines.length - 1] || "0");
    if (!Number.isFinite(count)) {
      throw new Error(`unexpected_delete_count:${out}`);
    }
    return count;
  });
}

async function vacuumAnalyzeTable(container, tableName) {
  if (!TARGET_TABLES.includes(tableName)) {
    throw new Error(`refusing_vacuum_non_target:${tableName}`);
  }
  const startedAt = Date.now();
  // Standard single-worker VACUUM (ANALYZE, PARALLEL 0):
  // - NEVER VACUUM FULL (no table rewrite lock or disk spike).
  // - PARALLEL 0 avoids Postgres 16 parallel vacuum exceeding Docker's 64MB /dev/shm limit.
  const sql = `SET max_parallel_maintenance_workers = 0; SET max_parallel_workers_per_gather = 0; SET maintenance_work_mem = '32MB'; SET lock_timeout = '15s'; SET statement_timeout = '5min'; VACUUM (ANALYZE, PARALLEL 0) public.${tableName};`;
  await runPsqlWithLockRetry(container, sql, { timeoutMs: 310000, maxAttempts: 3 });
  return {
    table: tableName,
    ran: true,
    durationMs: Date.now() - startedAt,
  };
}

async function ensureSourceFetchRunsJobIdIndex(container) {
  const startedAt = Date.now();
  // Non-blocking concurrent single-worker index so DELETE FROM fetch_jobs uses O(log N) RI trigger lookups
  // instead of full sequential scans on source_fetch_runs for every deleted job, without hitting /dev/shm.
  const sql = `SET max_parallel_maintenance_workers = 0; SET maintenance_work_mem = '32MB'; SET lock_timeout = '15s'; SET statement_timeout = '5min'; CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_source_fetch_runs_job_id ON public.source_fetch_runs (job_id);`;
  await runPsqlWithLockRetry(container, sql, { timeoutMs: 310000, maxAttempts: 3 });
  return {
    indexName: "idx_source_fetch_runs_job_id",
    ensured: true,
    durationMs: Date.now() - startedAt,
  };
}

async function pruneSourceFetchRuns(container, sourcesWithEligible, { fetchDays, batchSize, pauseMs }) {
  let deleted = 0;
  let batches = 0;
  const startedAt = Date.now();

  for (const src of sourcesWithEligible) {
    if (stopSignal) break;
    while (!stopSignal) {
      const sql = `
SET standard_conforming_strings = on;
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
WITH batch AS (
  SELECT id
  FROM public.source_fetch_runs
  WHERE source_id = ${sqlLiteral(src.sourceId)}
    AND started_at < now() - make_interval(days => ${fetchDays})
    AND id <> ${sqlLiteral(src.latestId)}
  ORDER BY started_at ASC
  LIMIT ${batchSize}
),
deleted AS (
  DELETE FROM public.source_fetch_runs
  WHERE id IN (SELECT id FROM batch)
  RETURNING 1
)
SELECT count(*) FROM deleted;
COMMIT;`;
      const n = await runBatchDeleteCount(container, sql);
      if (n === 0) break;
      deleted += n;
      batches += 1;
      if (n < batchSize) break;
      await sleep(pauseMs);
    }
  }

  return { deleted, batches, durationMs: Date.now() - startedAt };
}

async function pruneFetchJobs(container, { fetchDays, batchSize, pauseMs }) {
  let deleted = 0;
  let batches = 0;
  const byStatus = { done: 0, failed: 0 };
  const startedAt = Date.now();

  for (const status of ["done", "failed"]) {
    if (stopSignal) break;
    while (!stopSignal) {
      const sql = `
SET standard_conforming_strings = on;
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
WITH batch AS (
  SELECT id
  FROM public.fetch_jobs
  WHERE status = ${sqlLiteral(status)}
    AND run_after < now() - make_interval(days => ${fetchDays})
    AND coalesce(finished_at, updated_at, created_at) < now() - make_interval(days => ${fetchDays})
  ORDER BY run_after ASC
  LIMIT ${batchSize}
),
deleted AS (
  DELETE FROM public.fetch_jobs
  WHERE id IN (SELECT id FROM batch)
  RETURNING 1
)
SELECT count(*) FROM deleted;
COMMIT;`;
      const n = await runBatchDeleteCount(container, sql);
      if (n === 0) break;
      deleted += n;
      byStatus[status] += n;
      batches += 1;
      if (n < batchSize) break;
      await sleep(pauseMs);
    }
  }

  return { deleted, byStatus, batches, durationMs: Date.now() - startedAt };
}

async function pruneAiHarnessEvents(container, { harnessDays, batchSize, pauseMs, activeRunId }) {
  let deleted = 0;
  let batches = 0;
  const startedAt = Date.now();
  const activeClause = activeRunId ? `AND run_id <> ${sqlLiteral(activeRunId)}` : "";

  while (!stopSignal) {
    const sql = `
SET standard_conforming_strings = on;
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
WITH batch AS (
  SELECT id
  FROM public.ai_harness_events
  WHERE created_at < now() - make_interval(days => ${harnessDays})
    ${activeClause}
  ORDER BY created_at ASC
  LIMIT ${batchSize}
),
deleted AS (
  DELETE FROM public.ai_harness_events
  WHERE id IN (SELECT id FROM batch)
  RETURNING 1
)
SELECT count(*) FROM deleted;
COMMIT;`;
    const n = await runBatchDeleteCount(container, sql);
    if (n === 0) break;
    deleted += n;
    batches += 1;
    if (n < batchSize) break;
    await sleep(pauseMs);
  }

  return { deleted, batches, durationMs: Date.now() - startedAt };
}

async function pruneAiHarnessRuns(container, { harnessDays, batchSize, pauseMs, activeRunId }) {
  let deleted = 0;
  let batches = 0;
  const startedAt = Date.now();
  const activeClause = activeRunId ? `AND id <> ${sqlLiteral(activeRunId)}` : "";

  while (!stopSignal) {
    const sql = `
SET standard_conforming_strings = on;
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
WITH batch AS (
  SELECT id
  FROM public.ai_harness_runs
  WHERE started_at < now() - make_interval(days => ${harnessDays})
    ${activeClause}
  LIMIT ${batchSize}
),
deleted AS (
  DELETE FROM public.ai_harness_runs
  WHERE id IN (SELECT id FROM batch)
  RETURNING 1
)
SELECT count(*) FROM deleted;
COMMIT;`;
    const n = await runBatchDeleteCount(container, sql);
    if (n === 0) break;
    deleted += n;
    batches += 1;
    if (n < batchSize) break;
    await sleep(pauseMs);
  }

  return { deleted, batches, durationMs: Date.now() - startedAt };
}

function loadVarGuards(root) {
  const activeRunPath = join(root, "var/ai-harness/state/active-run.json");
  const activeRun = readJsonSafe(activeRunPath);
  const lastSweepPath = join(root, "var/queue-maintenance/last-sweep.json");
  const lastSweep = readJsonSafe(lastSweepPath);

  const protectedNames = {
    context: new Set(["active-run.json"]),
    outbox: new Set(["active-run.json"]),
    queueMaintenance: new Set(["last-sweep.json", "active-run.json"]),
  };
  const protectedPrefixes = {
    context: [],
    outbox: [],
    queueMaintenance: [],
  };

  const activeRunId = typeof activeRun?.runId === "string" && activeRun.runId ? activeRun.runId : null;
  if (activeRunId) {
    protectedPrefixes.context.push(activeRunId);
    protectedPrefixes.outbox.push(activeRunId);
  }
  if (typeof activeRun?.contextPath === "string" && activeRun.contextPath) {
    protectedNames.context.add(basename(activeRun.contextPath));
  }
  if (typeof activeRun?.outboxPath === "string" && activeRun.outboxPath) {
    protectedNames.outbox.add(basename(activeRun.outboxPath));
  }

  const lastSweepRunId = typeof lastSweep?.runId === "string" && lastSweep.runId ? lastSweep.runId : null;
  if (lastSweepRunId) {
    protectedPrefixes.queueMaintenance.push(`${lastSweepRunId}-`);
  }
  if (typeof lastSweep?.backup === "string" && lastSweep.backup) {
    protectedNames.queueMaintenance.add(basename(lastSweep.backup));
  }

  return {
    activeRunId,
    lastSweepRunId,
    protectedNames,
    protectedPrefixes,
  };
}

async function pruneVarDir(dirPath, { cutoffMs, apply, protectedExact, protectedPrefixes }) {
  const summary = {
    path: dirPath,
    exists: existsSync(dirPath),
    totalFilesBefore: 0,
    totalBytesBefore: 0,
    eligibleFiles: 0,
    eligibleBytes: 0,
    deletedFiles: 0,
    deletedBytes: 0,
    keptFiles: 0,
    keptBytes: 0,
    protectedSkipped: 0,
    nonRegularSkipped: 0,
    errors: 0,
  };
  if (!summary.exists) return summary;

  const entries = readdirSync(dirPath);
  const toDelete = [];

  for (const name of entries) {
    if (stopSignal) break;
    const fullPath = join(dirPath, name);
    let stat;
    try {
      stat = lstatSync(fullPath);
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      summary.errors += 1;
      continue;
    }

    if (!stat.isFile()) {
      summary.nonRegularSkipped += 1;
      continue;
    }

    summary.totalFilesBefore += 1;
    summary.totalBytesBefore += stat.size;

    const isProtected =
      name.endsWith(".tmp") ||
      protectedExact.has(name) ||
      protectedPrefixes.some((prefix) => name.startsWith(prefix));

    if (isProtected) {
      summary.protectedSkipped += 1;
      summary.keptFiles += 1;
      summary.keptBytes += stat.size;
      continue;
    }

    if (stat.mtimeMs < cutoffMs) {
      summary.eligibleFiles += 1;
      summary.eligibleBytes += stat.size;
      toDelete.push({ fullPath, size: stat.size });
    } else {
      summary.keptFiles += 1;
      summary.keptBytes += stat.size;
    }
  }

  if (apply && toDelete.length > 0) {
    const chunkSize = 500;
    for (let i = 0; i < toDelete.length; i += chunkSize) {
      if (stopSignal) break;
      const chunk = toDelete.slice(i, i + chunkSize);
      for (const item of chunk) {
        try {
          unlinkSync(item.fullPath);
          summary.deletedFiles += 1;
          summary.deletedBytes += item.size;
        } catch (error) {
          if (error?.code === "ENOENT") continue;
          summary.errors += 1;
        }
      }
      if (i + chunkSize < toDelete.length) {
        await sleep(20);
      }
    }
  }

  return summary;
}

async function runVarRetention(config, guards) {
  const cutoffMs = Date.now() - config.varDays * 86400 * 1000;
  const targets = [
    {
      key: "aiHarnessContext",
      dir: join(config.root, "var/ai-harness/context"),
      protectedExact: guards.protectedNames.context,
      protectedPrefixes: guards.protectedPrefixes.context,
    },
    {
      key: "aiHarnessOutbox",
      dir: join(config.root, "var/ai-harness/outbox"),
      protectedExact: guards.protectedNames.outbox,
      protectedPrefixes: guards.protectedPrefixes.outbox,
    },
    {
      key: "queueMaintenance",
      dir: join(config.root, "var/queue-maintenance"),
      protectedExact: guards.protectedNames.queueMaintenance,
      protectedPrefixes: guards.protectedPrefixes.queueMaintenance,
    },
  ];

  const results = {};
  let totalEligibleFiles = 0;
  let totalEligibleBytes = 0;
  let totalDeletedFiles = 0;
  let totalDeletedBytes = 0;

  for (const target of targets) {
    if (stopSignal) break;
    const res = await pruneVarDir(target.dir, {
      cutoffMs,
      apply: config.apply,
      protectedExact: target.protectedExact,
      protectedPrefixes: target.protectedPrefixes,
    });
    results[target.key] = res;
    totalEligibleFiles += res.eligibleFiles;
    totalEligibleBytes += res.eligibleBytes;
    totalDeletedFiles += res.deletedFiles;
    totalDeletedBytes += res.deletedBytes;
  }

  return {
    retentionDays: config.varDays,
    cutoffIso: new Date(cutoffMs).toISOString(),
    protectedDirectoriesUntouched: [join(config.root, "var/ai-harness/state")],
    activeRunIdGuarded: guards.activeRunId,
    lastSweepRunIdGuarded: guards.lastSweepRunId,
    totals: {
      eligibleFiles: totalEligibleFiles,
      eligibleBytes: totalEligibleBytes,
      deletedFiles: totalDeletedFiles,
      deletedBytes: totalDeletedBytes,
    },
    directories: results,
  };
}

async function main() {
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  const config = parseArgs(process.argv);
  const guards = loadVarGuards(config.root);

  const report = {
    ok: true,
    mode: config.mode,
    startedAt,
    finishedAt: null,
    durationMs: 0,
    interrupted: false,
    signal: null,
    policy: {
      batchSize: config.batchSize,
      pauseMs: config.pauseMs,
      fetchRetentionDays: config.fetchDays,
      harnessRetentionDays: config.harnessDays,
      varRetentionDays: config.varDays,
      vacuumStrategy: "standard_vacuum_analyze_only_never_vacuum_full",
      dbContainer: config.container,
      root: config.root,
    },
    database: null,
    varCleanup: null,
  };

  if (!config.skipDb) {
    const before = captureDbSnapshot(config.container);
    const eligibility = getDbEligibility(config.container, {
      fetchDays: config.fetchDays,
      harnessDays: config.harnessDays,
      activeRunId: guards.activeRunId,
    });

    const dbReport = {
      before,
      eligibility: {
        sourceFetchRuns: eligibility.sourceFetchRuns.eligibleTotal,
        sourceFetchRunsDistinctSources: eligibility.sourceFetchRuns.distinctSources,
        fetchJobsDone: eligibility.fetchJobs.eligibleDone,
        fetchJobsFailed: eligibility.fetchJobs.eligibleFailed,
        fetchJobsTotal: eligibility.fetchJobs.eligibleDone + eligibility.fetchJobs.eligibleFailed,
        aiHarnessEvents: eligibility.aiHarnessEvents.eligibleTotal,
        aiHarnessRuns: eligibility.aiHarnessRuns.eligibleTotal,
      },
      actions: {
        sourceFetchRuns: { deleted: 0, batches: 0, durationMs: 0 },
        sourceFetchRunsJobIdIndex: {
          indexName: "idx_source_fetch_runs_job_id",
          existedBefore: before.hasSourceFetchRunsJobIdIndex,
          ensured: false,
          durationMs: 0,
        },
        fetchJobs: { deleted: 0, byStatus: { done: 0, failed: 0 }, batches: 0, durationMs: 0 },
        aiHarnessEvents: { deleted: 0, batches: 0, durationMs: 0 },
        aiHarnessRuns: { deleted: 0, batches: 0, durationMs: 0 },
        vacuum: [],
      },
      after: null,
      protectedTablesVerified: null,
    };

    const deadTuplesBefore = new Map(
      (before.tables || []).map((t) => [t.table_name, Number(t.n_dead_tup || 0)]),
    );
    const needsVacuum = (tableName, deletedCount) =>
      !config.skipVacuum && (deletedCount > 0 || (deadTuplesBefore.get(tableName) || 0) > 10000);

    if (config.apply) {
      // 1. Prune source_fetch_runs first (keeping >= 1 latest run per source_id)
      if (!stopSignal && eligibility.sourceFetchRuns.eligibleTotal > 0) {
        dbReport.actions.sourceFetchRuns = await pruneSourceFetchRuns(
          config.container,
          eligibility.sourceFetchRuns.sourcesWithEligible,
          config,
        );
      }
      if (!stopSignal && needsVacuum("source_fetch_runs", dbReport.actions.sourceFetchRuns.deleted)) {
        dbReport.actions.vacuum.push(await vacuumAnalyzeTable(config.container, "source_fetch_runs"));
      }

      // 2. Ensure non-blocking index on source_fetch_runs(job_id) BEFORE pruning fetch_jobs
      //    so FK ON DELETE SET NULL never triggers sequential scans on source_fetch_runs.
      if (!stopSignal && !before.hasSourceFetchRunsJobIdIndex && dbReport.eligibility.fetchJobsTotal > 0) {
        const idxResult = await ensureSourceFetchRunsJobIdIndex(config.container);
        dbReport.actions.sourceFetchRunsJobIdIndex = {
          ...dbReport.actions.sourceFetchRunsJobIdIndex,
          ...idxResult,
        };
      }

      // 3. Prune fetch_jobs (status IN ('done','failed'))
      if (!stopSignal && dbReport.eligibility.fetchJobsTotal > 0) {
        dbReport.actions.fetchJobs = await pruneFetchJobs(config.container, config);
      }
      if (!stopSignal && needsVacuum("fetch_jobs", dbReport.actions.fetchJobs.deleted)) {
        dbReport.actions.vacuum.push(await vacuumAnalyzeTable(config.container, "fetch_jobs"));
      }

      // 4. Prune ai_harness_events
      if (!stopSignal && eligibility.aiHarnessEvents.eligibleTotal > 0) {
        dbReport.actions.aiHarnessEvents = await pruneAiHarnessEvents(config.container, {
          ...config,
          activeRunId: guards.activeRunId,
        });
      }
      if (!stopSignal && needsVacuum("ai_harness_events", dbReport.actions.aiHarnessEvents.deleted)) {
        dbReport.actions.vacuum.push(await vacuumAnalyzeTable(config.container, "ai_harness_events"));
      }

      // 5. Prune ai_harness_runs
      if (!stopSignal && eligibility.aiHarnessRuns.eligibleTotal > 0) {
        dbReport.actions.aiHarnessRuns = await pruneAiHarnessRuns(config.container, {
          ...config,
          activeRunId: guards.activeRunId,
        });
      }
      if (!stopSignal && needsVacuum("ai_harness_runs", dbReport.actions.aiHarnessRuns.deleted)) {
        dbReport.actions.vacuum.push(await vacuumAnalyzeTable(config.container, "ai_harness_runs"));
      }

      const after = captureDbSnapshot(config.container);
      dbReport.after = after;

      const decreased = [];
      for (const tbl of PROTECTED_TABLES) {
        if ((after.protectedExactCounts?.[tbl] ?? 0) < (before.protectedExactCounts?.[tbl] ?? 0)) {
          decreased.push({
            table: tbl,
            before: before.protectedExactCounts?.[tbl],
            after: after.protectedExactCounts?.[tbl],
          });
        }
      }
      dbReport.protectedTablesVerified = {
        allNonDecreasing: decreased.length === 0,
        decreased,
      };
      if (decreased.length > 0) {
        throw new Error(`protected_table_count_decreased:${JSON.stringify(decreased)}`);
      }
    }

    report.database = dbReport;
  }

  if (!config.skipVar && !stopSignal) {
    report.varCleanup = await runVarRetention(config, guards);
  }

  report.finishedAt = new Date().toISOString();
  report.durationMs = Date.now() - startedMs;
  if (stopSignal) {
    report.interrupted = true;
    report.signal = stopSignal;
  }

  if (config.apply) {
    const retentionDir = join(config.root, "var/retention");
    mkdirSync(retentionDir, { recursive: true, mode: 0o700 });
    atomicWriteJson(join(retentionDir, "last-run.json"), report);
  }

  console.log(JSON.stringify(report, null, 2));

  if (stopSignal === "SIGTERM") process.exit(143);
  if (stopSignal === "SIGINT") process.exit(130);
}

main().catch((error) => {
  console.error(
    JSON.stringify({
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    }),
  );
  process.exit(1);
});
