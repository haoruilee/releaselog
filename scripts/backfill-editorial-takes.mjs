#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const DEFAULT_INPUT = resolve(
  fileURLToPath(new URL('../data/editorial-takes-backfill-2026q4.json', import.meta.url))
);
const BANNED_CLAIMS_RE = /we measured|our benchmark results|guaranteed approval|passed (?:the )?adsense/i;

function parseArgs(argv) {
  let apply = false;
  let dryRun = false;
  let inputPath = DEFAULT_INPUT;
  let container = process.env.RELEASELOG_DB_CONTAINER || 'releaselog-db-1';

  for (const arg of argv) {
    if (arg === '--apply') apply = true;
    else if (arg === '--dry-run') dryRun = true;
    else if (arg.startsWith('--input=')) inputPath = resolve(arg.slice('--input='.length));
    else if (arg.startsWith('--container=')) container = arg.slice('--container='.length);
    else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/backfill-editorial-takes.mjs [--dry-run | --apply] [--input=PATH] [--container=NAME]'
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (apply && dryRun) {
    throw new Error('Cannot combine --dry-run and --apply');
  }

  return { mode: apply ? 'apply' : 'dry-run', inputPath, container };
}

function loadAndValidateItems(inputPath) {
  const raw = JSON.parse(readFileSync(inputPath, 'utf8'));
  const items = Array.isArray(raw) ? raw : raw?.items;
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error(`Input file contains no backfill items: ${inputPath}`);
  }

  const seen = new Set();
  for (const item of items) {
    if (!item || typeof item.id !== 'string' || !item.id.trim()) {
      throw new Error('Every backfill item must have a non-empty string id');
    }
    if (seen.has(item.id)) {
      throw new Error(`Duplicate release id in backfill dataset: ${item.id}`);
    }
    seen.add(item.id);

    const en = typeof item.editorialTake === 'string' ? item.editorialTake.trim() : '';
    const zh = typeof item.editorialTakeZh === 'string' ? item.editorialTakeZh.trim() : '';
    const enWords = en ? en.split(/\s+/).length : 0;
    const zhChars = zh.length;

    if (enWords < 25 || enWords > 75) {
      throw new Error(`editorialTake word count out of 25-75 bounds (${enWords}) for ${item.id}`);
    }
    if (zhChars < 40 || zhChars > 130) {
      throw new Error(`editorialTakeZh char length out of 40-130 bounds (${zhChars}) for ${item.id}`);
    }
    if (BANNED_CLAIMS_RE.test(en) || BANNED_CLAIMS_RE.test(zh)) {
      throw new Error(`Forbidden ungrounded claim phrase detected in ${item.id}`);
    }
  }

  return items.map((item) => ({
    id: item.id.trim(),
    editorialTake: item.editorialTake.trim(),
    editorialTakeZh: item.editorialTakeZh.trim(),
  }));
}

function b64Expr(value) {
  const encoded = Buffer.from(value, 'utf8').toString('base64');
  return `convert_from(decode('${encoded}', 'base64'), 'UTF8')`;
}

function runPsql(sql, { container }) {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  const cmd = databaseUrl ? 'psql' : 'docker';
  const args = databaseUrl
    ? ['-X', '-v', 'ON_ERROR_STOP=1', '-qAt', databaseUrl]
    : [
        'exec',
        '-i',
        container,
        'sh',
        '-c',
        'exec psql -X -v ON_ERROR_STOP=1 -qAt -U "${POSTGRES_USER:-releaselog}" -d "${POSTGRES_DB:-releaselog}"',
      ];

  const res = spawnSync(cmd, args, {
    input: sql,
    encoding: 'utf8',
    timeout: 30000,
    maxBuffer: 32 * 1024 * 1024,
  });

  if (res.error) {
    throw new Error(`Failed to execute ${cmd}: ${res.error.message}`);
  }
  if (res.status !== 0) {
    const stderr = (res.stderr || '').trim();
    throw new Error(`psql exited with code ${res.status}${stderr ? `: ${stderr}` : ''}`);
  }

  return {
    transport: databaseUrl ? 'psql:DATABASE_URL' : `docker:${container}`,
    stdout: (res.stdout || '').trim(),
  };
}

function checkConnectionAndSchema(opts) {
  const sql = `
SET statement_timeout = '15s';
SELECT json_build_object(
  'database', current_database(),
  'user', current_user,
  'checkedAt', now(),
  'tableExists', EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'published_releases'
  ),
  'columns', COALESCE((
    SELECT json_agg(column_name ORDER BY column_name)
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'published_releases'
      AND column_name IN ('editorial_take', 'editorial_take_zh')
  ), '[]'::json)
);
`;
  const { transport, stdout } = runPsql(sql, opts);
  const info = JSON.parse(stdout);
  const foundCols = new Set(info.columns || []);
  const required = ['editorial_take', 'editorial_take_zh'];
  const missingColumns = required.filter((col) => !foundCols.has(col));
  return { transport, ...info, columnsReady: info.tableExists && missingColumns.length === 0, missingColumns };
}

function inspectRows(items, columnsReady, opts) {
  const payloadB64 = Buffer.from(JSON.stringify(items), 'utf8').toString('base64');
  const selectFields = columnsReady
    ? `pr.id, pr.editorial_take, pr.editorial_take_zh`
    : `pr.id, NULL::text AS editorial_take, NULL::text AS editorial_take_zh`;

  const sql = `
SET statement_timeout = '15s';
WITH incoming AS (
  SELECT id
  FROM jsonb_to_recordset(convert_from(decode('${payloadB64}', 'base64'), 'UTF8')::jsonb)
    AS x(id text, "editorialTake" text, "editorialTakeZh" text)
)
SELECT COALESCE(json_agg(row_to_json(t)), '[]'::json)
FROM (
  SELECT ${selectFields}
  FROM published_releases pr
  JOIN incoming i ON i.id = pr.id
  ORDER BY pr.id
) t;
`;
  const { stdout } = runPsql(sql, opts);
  return JSON.parse(stdout);
}

function applyBackfill(items, opts) {
  const statements = items
    .map(
      (item) =>
        `EXECUTE backfill_take(${b64Expr(item.id)}, ${b64Expr(item.editorialTake)}, ${b64Expr(item.editorialTakeZh)});`
    )
    .join('\n');

  const sql = `
SET statement_timeout = '30s';
BEGIN;
PREPARE backfill_take(text, text, text) AS
  UPDATE published_releases
  SET editorial_take = $2,
      editorial_take_zh = $3
  WHERE id = $1
    AND (editorial_take IS DISTINCT FROM $2 OR editorial_take_zh IS DISTINCT FROM $3)
  RETURNING id;
${statements}
DEALLOCATE backfill_take;
COMMIT;
`;
  const { stdout } = runPsql(sql, opts);
  const updatedIds = stdout
    ? stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
    : [];
  return updatedIds;
}

function main() {
  const { mode, inputPath, container } = parseArgs(process.argv.slice(2));
  const items = loadAndValidateItems(inputPath);
  const schema = checkConnectionAndSchema({ container });

  if (!schema.tableExists) {
    console.log(
      JSON.stringify(
        {
          ok: false,
          mode,
          transport: schema.transport,
          database: schema.database,
          error: 'published_releases_table_missing',
        },
        null,
        2
      )
    );
    process.exit(1);
  }

  const dbRows = inspectRows(items, schema.columnsReady, { container });
  const dbMap = new Map(dbRows.map((row) => [row.id, row]));
  const missingIds = items.filter((item) => !dbMap.has(item.id)).map((item) => item.id);
  const matchedCount = items.length - missingIds.length;

  if (!schema.columnsReady) {
    const output = {
      ok: mode === 'dry-run',
      mode,
      status: mode === 'dry-run' ? 'dry_run_columns_pending' : 'missing_columns',
      transport: schema.transport,
      database: schema.database,
      inputPath,
      columnsReady: false,
      missingColumns: schema.missingColumns,
      totalItems: items.length,
      matchedInDb: matchedCount,
      missingInDb: missingIds.length,
      missingIds,
      wouldUpdate: matchedCount,
      updatedCount: 0,
      note: 'editorial_take / editorial_take_zh columns are not present yet; roll :3000 first before running --apply.',
    };
    console.log(JSON.stringify(output, null, 2));
    process.exit(mode === 'dry-run' ? 0 : 1);
  }

  const wouldUpdateIds = [];
  const alreadyUpToDateIds = [];
  for (const item of items) {
    const existing = dbMap.get(item.id);
    if (!existing) continue;
    if (
      existing.editorial_take !== item.editorialTake ||
      existing.editorial_take_zh !== item.editorialTakeZh
    ) {
      wouldUpdateIds.push(item.id);
    } else {
      alreadyUpToDateIds.push(item.id);
    }
  }

  if (mode === 'dry-run') {
    console.log(
      JSON.stringify(
        {
          ok: true,
          mode: 'dry-run',
          status: 'dry_run_ready',
          transport: schema.transport,
          database: schema.database,
          inputPath,
          columnsReady: true,
          totalItems: items.length,
          matchedInDb: matchedCount,
          missingInDb: missingIds.length,
          missingIds,
          wouldUpdateCount: wouldUpdateIds.length,
          alreadyUpToDateCount: alreadyUpToDateIds.length,
          updatedCount: 0,
        },
        null,
        2
      )
    );
    return;
  }

  const updatedIds = applyBackfill(items, { container });
  console.log(
    JSON.stringify(
      {
        ok: true,
        mode: 'apply',
        status: 'applied',
        transport: schema.transport,
        database: schema.database,
        inputPath,
        columnsReady: true,
        totalItems: items.length,
        matchedInDb: matchedCount,
        missingInDb: missingIds.length,
        missingIds,
        updatedCount: updatedIds.length,
        unchangedCount: matchedCount - updatedIds.length,
        updatedIds,
      },
      null,
      2
    )
  );
}

main();
