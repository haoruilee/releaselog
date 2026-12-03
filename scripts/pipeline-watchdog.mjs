#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_PUBLIC_TUNNEL_CONFIG,
  inspectAtomFeedResponse,
  inspectHtmlResponse,
  resolvePublicOrigin,
  runReadOnlySqlJson,
} from "./publish-verify.mjs";

const root = process.env.RELEASELOG_ROOT || "/root/releaselog";
const watchdogDir = process.env.WATCHDOG_STATE_DIR || join(root, "var/watchdog");
const statusPath = join(watchdogDir, "status.json");
const recoveryStatePath = join(watchdogDir, "recovery-state.json");
const historyPath = join(watchdogDir, "history.jsonl");
const maintenanceFlagPath = process.env.WATCHDOG_MAINTENANCE_FLAG || join(watchdogDir, "maintenance-suppress");

const localBaseUrl = (process.env.WATCHDOG_LOCAL_URL || process.env.AI_REVIEW_BASE_URL || "http://127.0.0.1:3000").replace(/\/$/, "");
const explicitPublicOriginUrl = process.env.WATCHDOG_PUBLIC_ORIGIN_URL?.trim() || null;
const publicTunnelConfigPath = process.env.RELEASELOG_PUBLIC_TUNNEL_CONFIG || DEFAULT_PUBLIC_TUNNEL_CONFIG;
const publicUrl = (process.env.WATCHDOG_PUBLIC_URL || "https://releaselog.site").replace(/\/$/, "");
const explicitPublicTunnelReadyUrl = process.env.WATCHDOG_PUBLIC_TUNNEL_READY_URL?.trim() || null;
const explicitPublicAppContainer = process.env.WATCHDOG_PUBLIC_APP_CONTAINER?.trim() || null;
const dbContainer = process.env.RELEASELOG_DB_CONTAINER || "releaselog-db-1";

export const DEFAULT_PUBLIC_APP_CONTAINER = "releaselog-app-field-notes-20261110";

export function buildRequiredContainers(publicAppContainer = DEFAULT_PUBLIC_APP_CONTAINER) {
  return Object.freeze([
    { name: "releaselog-db-1", role: "db", requireHealthy: true, recoverable: false },
    { name: "releaselog-browserless-1", role: "browserless", requireHealthy: false, recoverable: false },
    { name: "releaselog-app-1", role: "control_app", requireHealthy: false, recoverable: false },
    { name: publicAppContainer, role: "public_app", requireHealthy: false, recoverable: false },
    { name: "releaselog-source-scheduler-worker-1", role: "worker", requireHealthy: false, recoverable: true },
    { name: "releaselog-collector-worker-1", role: "worker", requireHealthy: false, recoverable: true },
    { name: "releaselog-send-worker-1", role: "worker", requireHealthy: false, recoverable: true },
    { name: "releaselog-weekly-digest-worker-1", role: "worker", requireHealthy: false, recoverable: true },
  ]);
}

export const REQUIRED_CONTAINERS = buildRequiredContainers(DEFAULT_PUBLIC_APP_CONTAINER);

export const RECOVERABLE_WORKER_ALLOWLIST = new Set(
  REQUIRED_CONTAINERS.filter((c) => c.recoverable).map((c) => c.name),
);

// Shared or stateful infrastructure that the watchdog must NEVER restart.
export const FORBIDDEN_RECOVERY_TARGETS = new Set([
  "cloudflared-releaselog.service",
  "cloudflared-releaselog-public.service",
  "docker.service",
  "postgresql.service",
  "releaselog-db-1",
  "releaselog-app-1",
  "releaselog-app-field-notes-20261110",
  "releaselog-browserless-1",
]);

function envNumber(name, fallback) {
  const parsed = Number(process.env[name]);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function loadWatchdogConfig() {
  return {
    fetchMaxLagSeconds: envNumber("WATCHDOG_FETCH_MAX_LAG_SEC", 900),
    fetchWarnErrorRate: envNumber("WATCHDOG_FETCH_WARN_RATE", 0.05),
    fetchFailErrorRate: envNumber("WATCHDOG_FETCH_FAIL_RATE", 0.15),
    pendingStaleHours: envNumber("WATCHDOG_PENDING_STALE_HOURS", 2),
    feedWarnStaleHours: envNumber("WATCHDOG_FEED_WARN_HOURS", 168),
    diskWarnPct: envNumber("WATCHDOG_DISK_WARN_PCT", 85),
    diskFailPct: envNumber("WATCHDOG_DISK_FAIL_PCT", 92),
    diskMinFreeBytes: envNumber("WATCHDOG_DISK_MIN_FREE_BYTES", 5 * 1024 ** 3),
    httpTimeoutMs: envNumber("WATCHDOG_HTTP_TIMEOUT_MS", 15000),
    recoveryEnabled: process.env.WATCHDOG_ENABLE_RECOVERY === "1" && !process.argv.includes("--check-only"),
    recoveryFailureThreshold: envNumber("WATCHDOG_RECOVERY_THRESHOLD", 2),
    recoveryCooldownMs: envNumber("WATCHDOG_RECOVERY_COOLDOWN_MS", 3600000),
    maxRecoveriesPerHour: envNumber("WATCHDOG_MAX_RECOVERIES_PER_HOUR", 2),
    pinnedWorkerImageId: process.env.WATCHDOG_PINNED_WORKER_IMAGE_ID || "",
    maxHistoryEntries: envNumber("WATCHDOG_MAX_HISTORY", 200),
  };
}

function atomicWriteJson(path, value) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o750 });
  const tempPath = `${path}.tmp.${process.pid}`;
  writeFileSync(tempPath, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o640 });
  renameSync(tempPath, path);
}

function appendBoundedHistory(path, entry, maxEntries = 200) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o750 });
  let lines = [];
  if (existsSync(path)) {
    try {
      lines = readFileSync(path, "utf8").split(/\r?\n/).filter(Boolean);
    } catch {
      lines = [];
    }
  }
  lines.push(JSON.stringify(entry));
  if (lines.length > maxEntries) {
    lines = lines.slice(-maxEntries);
  }
  const tempPath = `${path}.tmp.${process.pid}`;
  writeFileSync(tempPath, `${lines.join("\n")}\n`, { encoding: "utf8", mode: 0o640 });
  renameSync(tempPath, path);
}

function readJsonSafe(path, fallback = null) {
  if (!existsSync(path)) return fallback;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return fallback;
  }
}

function runCmd(command, args, { timeout = 15000 } = {}) {
  const result = spawnSync(command, args, {
    cwd: root,
    encoding: "utf8",
    timeout,
    maxBuffer: 4 * 1024 * 1024,
  });
  return {
    status: result.status,
    stdout: String(result.stdout || "").trim(),
    stderr: String(result.stderr || "").trim(),
    error: result.error ? result.error.message : null,
  };
}

export function resolvePublicAppContainer({
  port,
  explicitContainer = null,
  fallbackContainer = DEFAULT_PUBLIC_APP_CONTAINER,
  cmdRunner = runCmd,
} = {}) {
  const trimmedExplicit = typeof explicitContainer === "string" ? explicitContainer.trim() : "";
  if (trimmedExplicit) {
    return { name: trimmedExplicit, source: "explicit", port };
  }

  const numericPort = Number(port);
  if (Number.isFinite(numericPort) && numericPort > 0) {
    // 1. Prefer a running container actively publishing the tunnel target port.
    const running = cmdRunner("docker", ["ps", "--filter", `publish=${numericPort}`, "--format", "{{.Names}}"], { timeout: 10000 });
    if (running.status === 0 && running.stdout) {
      const names = running.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      const preferred =
        names.find((n) => /^releaselog-app/i.test(n) && !/-rollback-/i.test(n)) ||
        names.find((n) => !/-rollback-/i.test(n)) ||
        names[0];
      if (preferred) {
        return { name: preferred, source: "docker_publish_port", port: numericPort };
      }
    }

    // 2. If no running container publishes the port, inspect all releaselog-app* containers
    //    for a non-rollback HostConfig.PortBindings match so a crashed public container is caught.
    const allApps = cmdRunner("docker", ["ps", "-a", "--filter", "name=^releaselog-app", "--format", "{{.Names}}"], { timeout: 10000 });
    if (allApps.status === 0 && allApps.stdout) {
      const appNames = allApps.stdout.split(/\r?\n/).map((s) => s.trim()).filter((n) => n && !/-rollback-/i.test(n));
      if (appNames.length > 0) {
        const inspected = cmdRunner("docker", ["inspect", ...appNames], { timeout: 10000 });
        if (inspected.status === 0 && inspected.stdout) {
          try {
            const parsed = JSON.parse(inspected.stdout);
            if (Array.isArray(parsed)) {
              const matches = parsed
                .filter((item) => {
                  const bindings = item?.HostConfig?.PortBindings || {};
                  return Object.values(bindings).some(
                    (arr) => Array.isArray(arr) && arr.some((b) => String(b?.HostPort || "") === String(numericPort)),
                  );
                })
                .sort((a, b) => Date.parse(b?.State?.StartedAt || 0) - Date.parse(a?.State?.StartedAt || 0));
              if (matches.length > 0) {
                const cleanName = String(matches[0].Name || "").replace(/^\//, "");
                if (cleanName) {
                  return { name: cleanName, source: "docker_port_binding_exited", port: numericPort };
                }
              }
            }
          } catch {
            // Fall through to default / unresolved fallback.
          }
        }
      }
    }

    if (numericPort !== 3006) {
      return { name: `releaselog-public-port-${numericPort}`, source: "unresolved_port_binding", port: numericPort };
    }
  }

  return { name: fallbackContainer, source: "fallback_default", port: Number.isFinite(numericPort) ? numericPort : 3006 };
}

function checkDockerContainers(requiredContainers = REQUIRED_CONTAINERS, publicAppInfo = null) {
  const names = requiredContainers.map((c) => c.name);
  const inspected = runCmd("docker", ["inspect", ...names], { timeout: 15000 });
  const byName = new Map();

  if (inspected.stdout) {
    try {
      const parsed = JSON.parse(inspected.stdout);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          const cleanName = String(item?.Name || "").replace(/^\//, "");
          byName.set(cleanName, item);
        }
      }
    } catch {
      // Handled below via missing container entries.
    }
  }

  const containers = requiredContainers.map((spec) => {
    const info = byName.get(spec.name);
    if (!info) {
      const unresolvedPort = spec.role === "public_app" && publicAppInfo?.source === "unresolved_port_binding";
      return {
        name: spec.name,
        role: spec.role,
        recoverable: spec.recoverable,
        ok: false,
        state: "missing",
        health: null,
        image: null,
        imageId: null,
        containerId: null,
        startedAt: null,
        restartCount: null,
        reason: unresolvedPort ? `no_container_publishing_port_${publicAppInfo.port}` : "container_missing",
      };
    }
    const state = info.State?.Status || "unknown";
    const health = info.State?.Health?.Status || null;
    const runningOk = state === "running";
    const healthOk = !spec.requireHealthy || health === "healthy";
    const ok = runningOk && healthOk;
    const reason = !runningOk
      ? `state_${state}`
      : !healthOk
        ? `health_${health || "unknown"}`
        : null;
    return {
      name: spec.name,
      role: spec.role,
      recoverable: spec.recoverable,
      ok,
      state,
      health,
      image: info.Config?.Image || null,
      imageId: info.Image ? String(info.Image).replace(/^sha256:/, "").slice(0, 12) : null,
      containerId: info.Id ? String(info.Id).slice(0, 12) : null,
      startedAt: info.State?.StartedAt || null,
      restartCount: info.RestartCount ?? 0,
      reason,
    };
  });

  const failed = containers.filter((c) => !c.ok).map((c) => `${c.name}:${c.reason}`);
  return {
    name: "docker_containers",
    ok: failed.length === 0,
    severity: failed.length === 0 ? "ok" : "fail",
    failed,
    containers,
  };
}

async function fetchUrl(url, timeoutMs = 15000, fetchImpl = fetch) {
  const startedAt = Date.now();
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      headers: { "user-agent": "ReleaseLog-Watchdog/1.0", accept: "*/*" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = await response.text();
    return {
      ok: true,
      url,
      status: response.status,
      contentType: response.headers?.get?.("content-type") || "",
      cfCacheStatus: response.headers?.get?.("cf-cache-status") || null,
      body,
      durationMs: Date.now() - startedAt,
    };
  } catch (error) {
    return {
      ok: false,
      url,
      status: 0,
      contentType: "",
      cfCacheStatus: null,
      body: "",
      durationMs: Date.now() - startedAt,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function checkHttpAndFeeds({ latestRelease, config, publicOrigin, publicTunnelReadyUrl, fetchImpl = fetch }) {
  const expectedReleases = [];
  if (latestRelease?.id && latestRelease?.entityId && latestRelease?.publishedAt) {
    const ageDays = (Date.now() - Date.parse(latestRelease.publishedAt)) / 86400000;
    if (Number.isFinite(ageDays) && ageDays <= 30) {
      expectedReleases.push(latestRelease);
    }
  }

  const originUrl = publicOrigin.url.replace(/\/$/, "");
  const [home3000, homeOrigin, homePublic, atom3000, atomOrigin, atomPublic, tunnelReady] = await Promise.all([
    fetchUrl(`${localBaseUrl}/`, config.httpTimeoutMs, fetchImpl),
    fetchUrl(`${originUrl}/`, config.httpTimeoutMs, fetchImpl),
    fetchUrl(`${publicUrl}/`, config.httpTimeoutMs, fetchImpl),
    fetchUrl(`${localBaseUrl}/feeds/atom.xml`, config.httpTimeoutMs, fetchImpl),
    fetchUrl(`${originUrl}/feeds/atom.xml`, config.httpTimeoutMs, fetchImpl),
    fetchUrl(`${publicUrl}/feeds/atom.xml`, config.httpTimeoutMs, fetchImpl),
    fetchUrl(publicTunnelReadyUrl, 5000, fetchImpl),
  ]);

  const evalHtml = (name, res, extra = {}) => (
    !res.ok
      ? { name, ok: false, url: res.url, ...extra, status: 0, durationMs: res.durationMs, error: res.error }
      : { name, ...inspectHtmlResponse(res), ...extra, cfCacheStatus: res.cfCacheStatus, durationMs: res.durationMs }
  );

  const evalAtom = (name, res, extra = {}) => (
    !res.ok
      ? { name, ok: false, url: res.url, ...extra, status: 0, durationMs: res.durationMs, error: res.error }
      : { name, ...inspectAtomFeedResponse({ ...res, expectedReleases }), ...extra, cfCacheStatus: res.cfCacheStatus, durationMs: res.durationMs }
  );

  let tunnelResult;
  if (!tunnelReady.ok) {
    tunnelResult = { name: "public_tunnel_ready", ok: false, url: publicTunnelReadyUrl, status: 0, error: tunnelReady.error };
  } else {
    try {
      const parsed = JSON.parse(tunnelReady.body);
      const readyConnections = Number(parsed?.readyConnections ?? 0);
      tunnelResult = {
        name: "public_tunnel_ready",
        ok: tunnelReady.status === 200 && readyConnections >= 1,
        url: publicTunnelReadyUrl,
        status: tunnelReady.status,
        readyConnections,
        durationMs: tunnelReady.durationMs,
      };
    } catch {
      tunnelResult = { name: "public_tunnel_ready", ok: false, url: publicTunnelReadyUrl, status: tunnelReady.status, error: "invalid_ready_json" };
    }
  }

  const endpoints = [
    evalHtml("local_3000_home", home3000),
    evalHtml("public_origin_home", homeOrigin, { port: publicOrigin.port }),
    evalHtml("public_site_home", homePublic),
    tunnelResult,
  ];
  const feeds = [
    evalAtom("local_3000_atom", atom3000),
    evalAtom("public_origin_atom", atomOrigin, { port: publicOrigin.port }),
    evalAtom("public_site_atom", atomPublic),
  ];

  const latestPublishedAgeHours = latestRelease?.publishedAt
    ? Number(((Date.now() - Date.parse(latestRelease.publishedAt)) / 3600000).toFixed(2))
    : null;
  const feedStaleWarn = latestPublishedAgeHours !== null && latestPublishedAgeHours > config.feedWarnStaleHours;

  const failedEndpoints = endpoints.filter((e) => !e.ok).map((e) => e.name);
  const failedFeeds = feeds.filter((f) => !f.ok).map((f) => f.name);

  return {
    httpCheck: {
      name: "http_endpoints",
      ok: failedEndpoints.length === 0,
      severity: failedEndpoints.length === 0 ? "ok" : "fail",
      failed: failedEndpoints,
      endpoints,
    },
    feedCheck: {
      name: "atom_feeds",
      ok: failedFeeds.length === 0,
      severity: failedFeeds.length > 0 ? "fail" : feedStaleWarn ? "warn" : "ok",
      failed: failedFeeds,
      latestReleaseChecked: expectedReleases[0]?.id ?? null,
      latestPublishedAt: latestRelease?.publishedAt ?? null,
      latestPublishedAgeHours,
      feedStaleWarn,
      feeds,
    },
  };
}

function checkDatabasePipeline(config, { activeRun }) {
  // Uses release_sources -> LATERAL idx_source_fetch_runs_source_started so we
  // never trigger a full sequential scan across historical source_fetch_runs.
  const staleHours = Math.max(1, Math.floor(config.pendingStaleHours));
  const sql = `select json_build_object(
    'capturedAt', now(),
    'enabledSources', (select count(*)::int from release_sources where enabled = true),
    'totalSources', (select count(*)::int from release_sources),
    'fetchWindow', (
      select json_build_object(
        'runs60m', count(*)::int,
        'runs15m', count(*) filter (where r.started_at > now() - interval '15 minutes')::int,
        'ok60m', count(*) filter (where r.status = 'ok')::int,
        'err60m', count(*) filter (where r.status != 'ok')::int,
        'latestFetchAt', max(coalesce(r.finished_at, r.started_at))
      )
      from release_sources s
      join lateral (
        select status, started_at, finished_at
        from source_fetch_runs r
        where r.source_id = s.id
          and r.started_at > now() - interval '60 minutes'
      ) r on true
    ),
    'pendingQueue', (
      select json_build_object(
        'pendingTotal', count(*)::int,
        'pendingStale', count(*) filter (where created_at < now() - interval '${staleHours} hours')::int,
        'oldestPendingAt', min(created_at),
        'staleSampleIds', coalesce(
          (select json_agg(id) from (
            select id from release_candidates
            where status = 'pending' and created_at < now() - interval '${staleHours} hours'
            order by created_at asc
            limit 5
          ) stale),
          '[]'::json
        )
      )
      from release_candidates
      where status = 'pending'
    ),
    'fetchJobs', (
      select json_build_object(
        'activeCount', count(*)::int,
        'stale30m', count(*) filter (where created_at < now() - interval '30 minutes')::int,
        'oldestActiveAt', min(created_at)
      )
      from fetch_jobs
      where status in ('queued', 'running')
    ),
    'publishedReleases', (
      select json_build_object(
        'totalCount', (select count(*)::int from published_releases),
        'latest', (
          select row_to_json(p) from (
            select id, entity_id as "entityId", date, title, published_at as "publishedAt", source_candidate_id as "sourceCandidateId"
            from published_releases
            order by published_at desc, id
            limit 1
          ) p
        )
      )
    ),
    'harnessRuns', (
      select json_build_object(
        'failures24h', (
          select count(*)::int from ai_harness_runs
          where started_at > now() - interval '24 hours'
            and status in ('failed', 'publish_verification_failed')
        ),
        'recent', coalesce(
          (select json_agg(row_to_json(h)) from (
            select id, provider, status, ready, left(error, 160) as error, started_at as "startedAt", finished_at as "finishedAt"
            from ai_harness_runs
            order by started_at desc
            limit 5
          ) h),
          '[]'::json
        )
      )
    )
  );`;

  try {
    const snap = runReadOnlySqlJson(sql, { dbContainer, timeoutMs: 20000 });
    const fw = snap.fetchWindow || {};
    const runs60m = Number(fw.runs60m || 0);
    const runs15m = Number(fw.runs15m || 0);
    const err60m = Number(fw.err60m || 0);
    const failureRate60m = runs60m > 0 ? Number((err60m / runs60m).toFixed(4)) : 0;
    const latestFetchMs = fw.latestFetchAt ? Date.parse(fw.latestFetchAt) : NaN;
    const fetchLagSeconds = Number.isFinite(latestFetchMs) ? Math.max(0, Math.round((Date.now() - latestFetchMs) / 1000)) : null;

    const pq = snap.pendingQueue || {};
    const pendingStale = Number(pq.pendingStale || 0);
    const activeRunBusy = Boolean(
      activeRun?.runId &&
      activeRun?.outboxPath &&
      !existsSync(activeRun.outboxPath) &&
      Date.parse(activeRun.deadlineAt) > Date.now(),
    );

    const fj = snap.fetchJobs || {};
    const staleJobs30m = Number(fj.stale30m || 0);
    const latestHarnessRun = snap.harnessRuns?.recent?.[0] || null;

    const failReasons = [];
    const warnReasons = [];

    if (snap.enabledSources > 0 && (runs15m === 0 || (fetchLagSeconds !== null && fetchLagSeconds > config.fetchMaxLagSeconds))) {
      failReasons.push(`source_fetch_stalled:runs15m=${runs15m},lagSec=${fetchLagSeconds}`);
    }
    if (runs60m > 0 && failureRate60m > config.fetchFailErrorRate) {
      failReasons.push(`source_fetch_error_rate_high:${failureRate60m}`);
    } else if (runs60m > 0 && failureRate60m > config.fetchWarnErrorRate) {
      warnReasons.push(`source_fetch_error_rate_elevated:${failureRate60m}`);
    }

    if (pendingStale > 0) {
      if (activeRunBusy) {
        warnReasons.push(`pending_candidates_stale_while_review_active:${pendingStale}`);
      } else {
        failReasons.push(`pending_candidates_stuck_over_${staleHours}h:${pendingStale}`);
      }
    }

    if (staleJobs30m > 20) {
      failReasons.push(`fetch_jobs_backlog_stale:${staleJobs30m}`);
    } else if (staleJobs30m > 0) {
      warnReasons.push(`fetch_jobs_stale:${staleJobs30m}`);
    }

    if (latestHarnessRun && ["failed", "publish_verification_failed"].includes(latestHarnessRun.status)) {
      warnReasons.push(`latest_harness_run_${latestHarnessRun.status}:${latestHarnessRun.id}`);
    }

    return {
      check: {
        name: "db_pipeline",
        ok: failReasons.length === 0,
        severity: failReasons.length > 0 ? "fail" : warnReasons.length > 0 ? "warn" : "ok",
        failReasons,
        warnReasons,
        enabledSources: snap.enabledSources,
        totalSources: snap.totalSources,
        fetchWindow: { ...fw, failureRate60m, fetchLagSeconds },
        pendingQueue: { ...pq, activeRunBusy },
        fetchJobs: fj,
        publishedReleases: snap.publishedReleases,
        harnessRuns: snap.harnessRuns,
      },
      latestRelease: snap.publishedReleases?.latest || null,
    };
  } catch (error) {
    return {
      check: {
        name: "db_pipeline",
        ok: false,
        severity: "fail",
        failReasons: [`db_probe_error:${error instanceof Error ? error.message : String(error)}`],
        warnReasons: [],
      },
      latestRelease: null,
    };
  }
}

function inspectSystemdUnit(unit) {
  const show = runCmd("systemctl", [
    "show",
    unit,
    "-p", "LoadState",
    "-p", "ActiveState",
    "-p", "SubState",
    "-p", "UnitFileState",
    "-p", "Result",
  ]);
  const props = {};
  for (const line of show.stdout.split(/\r?\n/)) {
    const idx = line.indexOf("=");
    if (idx > 0) props[line.slice(0, idx)] = line.slice(idx + 1);
  }
  return {
    unit,
    loadState: props.LoadState || "unknown",
    activeState: props.ActiveState || "unknown",
    subState: props.SubState || "unknown",
    unitFileState: props.UnitFileState || "unknown",
    result: props.Result || "unknown",
  };
}

function checkSystemdUnits() {
  const requiredTimers = [
    "releaselog-ai-review.timer",
    "releaselog-queue-maintenance.timer",
  ];
  const watchedServices = [
    "releaselog-ai-review.service",
    "releaselog-queue-maintenance.service",
  ];
  const disabledTimers = [
    "releaselog-ai-review-fast.timer",
  ];
  const requiredRunningServices = [
    "cloudflared-releaselog-public.service",
  ];

  const units = [];
  const failReasons = [];
  const warnReasons = [];

  for (const name of requiredTimers) {
    const u = inspectSystemdUnit(name);
    const ok = u.unitFileState === "enabled" && u.activeState === "active";
    if (!ok) failReasons.push(`${name}:enabled=${u.unitFileState},active=${u.activeState}`);
    units.push({ ...u, expectation: "enabled_active", ok });
  }

  for (const name of watchedServices) {
    const u = inspectSystemdUnit(name);
    const failed = u.activeState === "failed" || (u.result !== "success" && u.result !== "unknown" && u.activeState !== "activating");
    const ok = !failed;
    if (!ok) failReasons.push(`${name}:active=${u.activeState},result=${u.result}`);
    units.push({ ...u, expectation: "not_failed", ok });
  }

  for (const name of disabledTimers) {
    const u = inspectSystemdUnit(name);
    const ok = u.activeState !== "active" && u.unitFileState !== "enabled";
    if (!ok) warnReasons.push(`${name}:expected_disabled,got=${u.unitFileState}/${u.activeState}`);
    units.push({ ...u, expectation: "disabled_inactive", ok });
  }

  for (const name of requiredRunningServices) {
    const u = inspectSystemdUnit(name);
    const ok = u.activeState === "active";
    if (!ok) failReasons.push(`${name}:active=${u.activeState}`);
    units.push({ ...u, expectation: "active_readonly", ok });
  }

  return {
    name: "systemd_units",
    ok: failReasons.length === 0,
    severity: failReasons.length > 0 ? "fail" : warnReasons.length > 0 ? "warn" : "ok",
    failReasons,
    warnReasons,
    units,
  };
}

function checkHostDisk(config) {
  const df = runCmd("df", ["-PB1", "/"], { timeout: 5000 });
  const lines = df.stdout.split(/\r?\n/).filter(Boolean);
  const parts = (lines[1] || "").trim().split(/\s+/);
  if (df.status !== 0 || parts.length < 5) {
    return {
      name: "host_disk",
      ok: false,
      severity: "fail",
      error: df.stderr || "df_parse_failed",
    };
  }
  const totalBytes = Number(parts[1]);
  const usedBytes = Number(parts[2]);
  const availBytes = Number(parts[3]);
  const usedPct = Number(String(parts[4]).replace("%", ""));
  const availGiB = Number((availBytes / (1024 ** 3)).toFixed(2));

  const fail = usedPct >= config.diskFailPct || availBytes < config.diskMinFreeBytes;
  const warn = !fail && (usedPct >= config.diskWarnPct || availGiB < 10);

  return {
    name: "host_disk",
    ok: !fail,
    severity: fail ? "fail" : warn ? "warn" : "ok",
    mount: "/",
    totalBytes,
    usedBytes,
    availBytes,
    availGiB,
    usedPct,
  };
}

function checkAiSessionsAndArtifacts() {
  const tmuxAvailable = runCmd("sh", ["-lc", "command -v tmux"], { timeout: 5000 }).status === 0;
  const claudeExists = tmuxAvailable && runCmd("tmux", ["has-session", "-t", "=releaselog-ai-goal-claude"], { timeout: 5000 }).status === 0;
  const codexExists = tmuxAvailable && runCmd("tmux", ["has-session", "-t", "=releaselog-ai-goal"], { timeout: 5000 }).status === 0;

  let codexBlockedByUpdatePrompt = false;
  if (codexExists) {
    const pane = runCmd("tmux", ["capture-pane", "-p", "-t", "=releaselog-ai-goal:", "-S", "-40"], { timeout: 5000 });
    if (pane.status === 0 && /Update available/i.test(pane.stdout) && /Update now/i.test(pane.stdout)) {
      codexBlockedByUpdatePrompt = true;
    }
  }

  const lastSweep = readJsonSafe(join(root, "var/queue-maintenance/last-sweep.json"));
  const lastPublishVerify = readJsonSafe(join(root, "var/ai-harness/state/last-publish-verification.json"));

  const warnReasons = [];
  if (!claudeExists) warnReasons.push("claude_tmux_session_missing");
  if (!codexExists) warnReasons.push("codex_tmux_session_missing");
  if (codexBlockedByUpdatePrompt) warnReasons.push("codex_blocked_on_update_prompt");
  if (lastPublishVerify && lastPublishVerify.ok === false) {
    warnReasons.push(`last_publish_verification_failed:${(lastPublishVerify.failedChecks || []).join(",")}`);
  }

  return {
    name: "ai_sessions",
    ok: !codexBlockedByUpdatePrompt && !(lastPublishVerify && lastPublishVerify.ok === false),
    severity: codexBlockedByUpdatePrompt || (lastPublishVerify && lastPublishVerify.ok === false)
      ? "fail"
      : warnReasons.length > 0
        ? "warn"
        : "ok",
    warnReasons,
    claudeSessionPresent: claudeExists,
    codexSessionPresent: codexExists,
    codexBlockedByUpdatePrompt,
    lastQueueSweep: lastSweep
      ? { status: lastSweep.status, finishedAt: lastSweep.finishedAt, remaining: lastSweep.remaining }
      : null,
    lastPublishVerification: lastPublishVerify
      ? { runId: lastPublishVerify.runId, ok: lastPublishVerify.ok, verifiedAt: lastPublishVerify.verifiedAt, failedChecks: lastPublishVerify.failedChecks || [] }
      : null,
  };
}

/**
 * Pure, deterministic recovery planner enforcing /root/AGENTS.md guardrails:
 * - Separate maintenance suppression flag
 * - Explicit worker-only allowlist (never shared infra, never DB, never web apps)
 * - Pinned container/image identity check
 * - Repeated failure confirmation (consecutiveFailures >= threshold)
 * - Dependency health (DB healthy, :3000 up) + disk headroom gate
 * - Per-target cooldown and global hourly rate limit
 * - Graceful operations only (start exited allowlisted worker; never SIGKILL)
 */
export function planSafeRecovery({
  dockerCheck,
  httpCheck,
  diskCheck,
  recoveryState = {},
  config,
  maintenanceSuppressed = false,
  now = Date.now(),
}) {
  const prevFailures = recoveryState?.consecutiveFailures ?? {};
  const prevLastRecovery = recoveryState?.lastRecoveryAt ?? {};
  const prevHistory = Array.isArray(recoveryState?.recoveryTimestamps) ? recoveryState.recoveryTimestamps : [];
  const recentRecoveryTimestamps = prevHistory.filter((ts) => Number.isFinite(ts) && now - ts < 3600000);

  const nextFailures = {};
  const nextLastRecovery = { ...prevLastRecovery };
  const actions = [];
  const skipped = [];

  const containers = dockerCheck?.containers ?? [];
  const dbHealthy = containers.some((c) => c.name === "releaselog-db-1" && c.ok);
  const controlAppUp = (httpCheck?.endpoints ?? []).some((e) => e.name === "local_3000_home" && e.ok);
  const diskOk = Boolean(diskCheck?.ok && (diskCheck.availBytes ?? 0) >= config.diskMinFreeBytes);

  for (const c of containers) {
    if (!c.ok) {
      nextFailures[c.name] = (prevFailures[c.name] || 0) + 1;
    } else {
      nextFailures[c.name] = 0;
    }

    if (c.ok) continue;
    if (c.role === "public_app" || FORBIDDEN_RECOVERY_TARGETS.has(c.name) || !RECOVERABLE_WORKER_ALLOWLIST.has(c.name)) {
      skipped.push({ target: c.name, reason: "not_in_recoverable_allowlist" });
      continue;
    }
    if (maintenanceSuppressed) {
      skipped.push({ target: c.name, reason: "maintenance_suppressed" });
      continue;
    }
    if (nextFailures[c.name] < config.recoveryFailureThreshold) {
      skipped.push({
        target: c.name,
        reason: `awaiting_repeated_failure:${nextFailures[c.name]}/${config.recoveryFailureThreshold}`,
      });
      continue;
    }
    if (!dbHealthy || !controlAppUp || !diskOk) {
      skipped.push({
        target: c.name,
        reason: `dependency_or_disk_gate_failed:db=${dbHealthy},app3000=${controlAppUp},disk=${diskOk}`,
      });
      continue;
    }
    if (config.pinnedWorkerImageId && c.imageId && c.imageId !== config.pinnedWorkerImageId) {
      skipped.push({
        target: c.name,
        reason: `image_identity_mismatch:expected=${config.pinnedWorkerImageId},actual=${c.imageId}`,
      });
      continue;
    }
    if (!["exited", "created", "dead"].includes(c.state)) {
      skipped.push({ target: c.name, reason: `non_exited_state_requires_operator:${c.state}` });
      continue;
    }
    const lastAt = prevLastRecovery[c.name];
    if (Number.isFinite(lastAt) && now - lastAt < config.recoveryCooldownMs) {
      skipped.push({ target: c.name, reason: "cooldown_active" });
      continue;
    }
    if (recentRecoveryTimestamps.length + actions.length >= config.maxRecoveriesPerHour) {
      skipped.push({ target: c.name, reason: "hourly_recovery_rate_limit" });
      continue;
    }

    actions.push({
      target: c.name,
      action: "docker_start_exited_worker",
      command: ["docker", "start", c.name],
      containerId: c.containerId,
      imageId: c.imageId,
      consecutiveFailures: nextFailures[c.name],
      gracefulOnly: true,
    });
  }

  return {
    actions,
    skipped,
    nextState: {
      version: 1,
      updatedAt: new Date(now).toISOString(),
      consecutiveFailures: nextFailures,
      lastRecoveryAt: nextLastRecovery,
      recoveryTimestamps: recentRecoveryTimestamps,
    },
  };
}

export async function runWatchdog() {
  const startedAt = Date.now();
  const config = loadWatchdogConfig();
  const maintenanceSuppressed = existsSync(maintenanceFlagPath);
  const activeRun = readJsonSafe(join(root, "var/ai-harness/state/active-run.json"));
  const prevRecoveryState = readJsonSafe(recoveryStatePath, {});

  const publicOrigin = resolvePublicOrigin({
    explicitUrl: explicitPublicOriginUrl,
    tunnelConfigPath: publicTunnelConfigPath,
  });
  const publicTunnelReadyUrl = explicitPublicTunnelReadyUrl || publicOrigin.metricsReadyUrl;
  const publicAppInfo = resolvePublicAppContainer({
    port: publicOrigin.port,
    explicitContainer: explicitPublicAppContainer,
  });
  const requiredContainers = buildRequiredContainers(publicAppInfo.name);

  const dockerCheck = checkDockerContainers(requiredContainers, publicAppInfo);
  const dbOutcome = checkDatabasePipeline(config, { activeRun });
  const { httpCheck, feedCheck } = await checkHttpAndFeeds({
    latestRelease: dbOutcome.latestRelease,
    config,
    publicOrigin,
    publicTunnelReadyUrl,
  });
  const systemdCheck = checkSystemdUnits();
  const diskCheck = checkHostDisk(config);
  const aiSessionsCheck = checkAiSessionsAndArtifacts();

  const plan = planSafeRecovery({
    dockerCheck,
    httpCheck,
    diskCheck,
    recoveryState: prevRecoveryState,
    config,
    maintenanceSuppressed,
  });

  const executedRecoveries = [];
  const nextState = plan.nextState;

  if (config.recoveryEnabled && plan.actions.length > 0) {
    for (const item of plan.actions) {
      const [cmd, ...args] = item.command;
      const res = runCmd(cmd, args, { timeout: 30000 });
      const nowTs = Date.now();
      executedRecoveries.push({
        ...item,
        executedAt: new Date(nowTs).toISOString(),
        ok: res.status === 0,
        exitCode: res.status,
        stderr: res.stderr || undefined,
      });
      nextState.lastRecoveryAt[item.target] = nowTs;
      nextState.recoveryTimestamps.push(nowTs);
    }
  }

  const checks = [
    dockerCheck,
    httpCheck,
    feedCheck,
    dbOutcome.check,
    systemdCheck,
    diskCheck,
    aiSessionsCheck,
  ];
  const failedChecks = checks.filter((c) => !c.ok).map((c) => c.name);
  const warnChecks = checks.filter((c) => c.ok && c.severity === "warn").map((c) => c.name);
  const overall = failedChecks.length > 0 ? "fail" : warnChecks.length > 0 ? "warn" : "ok";

  const statusReport = {
    schemaVersion: 1,
    checkedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
    overall,
    ok: failedChecks.length === 0,
    failedChecks,
    warnChecks,
    publicOrigin: {
      url: publicOrigin.url,
      port: publicOrigin.port,
      source: publicOrigin.source,
      tunnelConfigPath: publicOrigin.tunnelConfigPath,
      metricsReadyUrl: publicTunnelReadyUrl,
      container: publicAppInfo.name,
      containerSource: publicAppInfo.source,
    },
    recovery: {
      mode: config.recoveryEnabled ? "safe_allowlist_enabled" : "observe_only",
      maintenanceSuppressed,
      maintenanceFlagPath,
      plannedActions: plan.actions,
      skipped: plan.skipped,
      executed: executedRecoveries,
    },
    checks: Object.fromEntries(checks.map((c) => [c.name, c])),
  };

  if (!process.argv.includes("--no-write")) {
    atomicWriteJson(statusPath, statusReport);
    atomicWriteJson(recoveryStatePath, nextState);
    appendBoundedHistory(
      historyPath,
      {
        checkedAt: statusReport.checkedAt,
        overall: statusReport.overall,
        durationMs: statusReport.durationMs,
        publicOriginPort: publicOrigin.port,
        publicAppContainer: publicAppInfo.name,
        failedChecks,
        warnChecks,
        runs15m: dbOutcome.check.fetchWindow?.runs15m ?? null,
        pendingStale: dbOutcome.check.pendingQueue?.pendingStale ?? null,
        diskUsedPct: diskCheck.usedPct ?? null,
      },
      config.maxHistoryEntries,
    );
  }

  return statusReport;
}

if (process.argv[1] && basename(fileURLToPath(import.meta.url)) === basename(process.argv[1])) {
  const report = await runWatchdog();
  console.log(JSON.stringify({
    ok: report.ok,
    overall: report.overall,
    checkedAt: report.checkedAt,
    durationMs: report.durationMs,
    publicOriginPort: report.publicOrigin.port,
    publicOriginSource: report.publicOrigin.source,
    publicAppContainer: report.publicOrigin.container,
    failedChecks: report.failedChecks,
    warnChecks: report.warnChecks,
    statusPath,
    recoveryMode: report.recovery.mode,
    plannedRecoveries: report.recovery.plannedActions.length,
  }));
  process.exit(report.ok ? 0 : 1);
}
