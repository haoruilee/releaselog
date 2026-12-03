#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";

const SAFE_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

export const DEFAULT_PUBLIC_TUNNEL_CONFIG = "/root/.cloudflared/releaselog-public-independent.yml";
export const DEFAULT_PUBLIC_ORIGIN_URL = "http://127.0.0.1:3006";
export const DEFAULT_PUBLIC_TUNNEL_READY_URL = "http://127.0.0.1:20451/ready";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

export function parsePublicTunnelConfig(yamlText) {
  const text = String(yamlText || "");
  let metricsReadyUrl = null;
  const metricsMatch = text.match(/^\s*metrics:\s*['"]?([^\s'"#]+)['"]?/m);
  if (metricsMatch?.[1]) {
    const raw = metricsMatch[1].trim();
    const candidate = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`;
    try {
      const parsed = new URL(candidate);
      if (LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
        metricsReadyUrl = `${parsed.origin}/ready`;
      }
    } catch {
      // Ignore malformed metrics URL and keep default.
    }
  }

  // Parse ingress list items (YAML blocks starting with `- ` under `ingress:`).
  const ingressIdx = text.search(/^\s*ingress:\s*(?:#.*)?$/m);
  const section = ingressIdx >= 0 ? text.slice(ingressIdx) : text;
  const entries = [];
  let current = null;

  for (const rawLine of section.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "");
    if (!line.trim()) continue;
    if (/^\s*-\s+/.test(line)) {
      if (current) entries.push(current);
      current = { hostname: null, service: null };
      const rest = line.replace(/^\s*-\s+/, "");
      const hostM = rest.match(/^hostname:\s*['"]?([^\s'"]+)['"]?/i);
      if (hostM) current.hostname = hostM[1].trim().toLowerCase();
      const svcM = rest.match(/^service:\s*['"]?([^\s'"]+)['"]?/i);
      if (svcM) current.service = svcM[1].trim();
      continue;
    }
    if (current) {
      const hostM = line.match(/^\s+hostname:\s*['"]?([^\s'"]+)['"]?/i);
      if (hostM) current.hostname = hostM[1].trim().toLowerCase();
      const svcM = line.match(/^\s+service:\s*['"]?([^\s'"]+)['"]?/i);
      if (svcM) current.service = svcM[1].trim();
    }
  }
  if (current) entries.push(current);

  const loopbackEntries = [];
  for (const entry of entries) {
    if (!entry.service || !/^https?:\/\//i.test(entry.service)) continue;
    try {
      const parsed = new URL(entry.service);
      const port = Number.parseInt(parsed.port || (parsed.protocol === "https:" ? "443" : "80"), 10);
      if (LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase()) && Number.isFinite(port) && port > 0 && port <= 65535) {
        loopbackEntries.push({
          hostname: entry.hostname,
          originUrl: parsed.origin,
          port,
        });
      }
    } catch {
      // Ignore non-URL service values like http_status:404.
    }
  }

  const preferred =
    loopbackEntries.find((e) => e.hostname === "releaselog.site") ||
    loopbackEntries.find((e) => e.hostname && e.hostname.endsWith(".releaselog.site")) ||
    loopbackEntries[0] ||
    null;

  return {
    originUrl: preferred?.originUrl ?? null,
    port: preferred?.port ?? null,
    hostname: preferred?.hostname ?? null,
    metricsReadyUrl,
  };
}

export function resolvePublicOrigin({
  explicitUrl = null,
  tunnelConfigPath = process.env.RELEASELOG_PUBLIC_TUNNEL_CONFIG || DEFAULT_PUBLIC_TUNNEL_CONFIG,
  fallbackUrl = DEFAULT_PUBLIC_ORIGIN_URL,
  fallbackMetricsReadyUrl = DEFAULT_PUBLIC_TUNNEL_READY_URL,
} = {}) {
  const trimmedExplicit = typeof explicitUrl === "string" ? explicitUrl.trim() : "";
  if (trimmedExplicit) {
    const parsed = new URL(trimmedExplicit);
    const port = Number.parseInt(parsed.port || (parsed.protocol === "https:" ? "443" : "80"), 10);
    return {
      url: parsed.origin,
      port,
      metricsReadyUrl: fallbackMetricsReadyUrl,
      tunnelConfigPath,
      source: "explicit",
    };
  }

  if (tunnelConfigPath && existsSync(tunnelConfigPath)) {
    try {
      const parsed = parsePublicTunnelConfig(readFileSync(tunnelConfigPath, "utf8"));
      if (parsed.originUrl && parsed.port) {
        return {
          url: parsed.originUrl,
          port: parsed.port,
          metricsReadyUrl: parsed.metricsReadyUrl || fallbackMetricsReadyUrl,
          tunnelConfigPath,
          source: "tunnel_config",
        };
      }
    } catch {
      // Fall through to safe fallback if tunnel config cannot be read/parsed.
    }
  }

  const fallbackParsed = new URL(fallbackUrl);
  return {
    url: fallbackParsed.origin,
    port: Number.parseInt(fallbackParsed.port || "3006", 10),
    metricsReadyUrl: fallbackMetricsReadyUrl,
    tunnelConfigPath,
    source: "fallback",
  };
}

export const SSR_ERROR_MARKERS = Object.freeze([
  "__next_error__",
  "NEXT_HTTP_ERROR_FALLBACK",
  "Application error: a server-side exception",
  "500: Internal Server Error",
  "<title>500",
  "<title>502",
  "<title>503",
  "<title>504",
]);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sqlLiteralList(ids) {
  if (!Array.isArray(ids) || ids.length === 0) return "";
  for (const id of ids) {
    if (typeof id !== "string" || !SAFE_ID_PATTERN.test(id)) {
      throw new Error(`invalid_identifier:${String(id)}`);
    }
  }
  return ids.map((id) => `'${id}'`).join(", ");
}

export function runReadOnlySqlJson(sqlBody, { dbContainer = process.env.RELEASELOG_DB_CONTAINER || "releaselog-db-1", timeoutMs = 20000 } = {}) {
  const sql = `set statement_timeout='15s'; begin isolation level repeatable read read only;\n${sqlBody}\ncommit;`;
  const result = spawnSync(
    "docker",
    ["exec", "-i", dbContainer, "sh", "-c", 'exec psql -X -qAt -U "$POSTGRES_USER" -d "$POSTGRES_DB"'],
    { input: sql, encoding: "utf8", timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 },
  );
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || "").trim().slice(0, 400);
    throw new Error(`db_query_failed:${detail || `exit_${result.status}`}`);
  }
  const output = String(result.stdout || "").trim();
  if (!output) return null;
  return JSON.parse(output);
}

export function queryPublishedReleasesByCandidates(candidateIds, options = {}) {
  if (!Array.isArray(candidateIds) || candidateIds.length === 0) return [];
  const inClause = sqlLiteralList(candidateIds);
  const query = `select coalesce(json_agg(row_to_json(t)), '[]'::json) from (
    select
      pr.id,
      pr.entity_id as "entityId",
      pr.date,
      pr.title,
      pr.source_url as "sourceUrl",
      pr.published_at as "publishedAt",
      pr.source_candidate_id as "sourceCandidateId",
      rc.status as "candidateStatus",
      rc.approved_release_id as "approvedReleaseId"
    from published_releases pr
    left join release_candidates rc on rc.id = pr.source_candidate_id
    where pr.source_candidate_id in (${inClause})
    order by pr.published_at desc, pr.id
  ) t;`;
  const runner = options.queryRunner || runReadOnlySqlJson;
  const rows = runner(query, options);
  return Array.isArray(rows) ? rows : [];
}

export function queryPublishedReleasesByIds(releaseIds, options = {}) {
  if (!Array.isArray(releaseIds) || releaseIds.length === 0) return [];
  const inClause = sqlLiteralList(releaseIds);
  const query = `select coalesce(json_agg(row_to_json(t)), '[]'::json) from (
    select
      pr.id,
      pr.entity_id as "entityId",
      pr.date,
      pr.title,
      pr.source_url as "sourceUrl",
      pr.published_at as "publishedAt",
      pr.source_candidate_id as "sourceCandidateId"
    from published_releases pr
    where pr.id in (${inClause})
    order by pr.published_at desc, pr.id
  ) t;`;
  const runner = options.queryRunner || runReadOnlySqlJson;
  const rows = runner(query, options);
  return Array.isArray(rows) ? rows : [];
}

export function queryLatestPublishedReleases(limit = 1, options = {}) {
  const safeLimit = Math.max(1, Math.min(20, Number.parseInt(String(limit), 10) || 1));
  const query = `select coalesce(json_agg(row_to_json(t)), '[]'::json) from (
    select
      pr.id,
      pr.entity_id as "entityId",
      pr.date,
      pr.title,
      pr.source_url as "sourceUrl",
      pr.published_at as "publishedAt",
      pr.source_candidate_id as "sourceCandidateId"
    from published_releases pr
    order by pr.published_at desc, pr.id
    limit ${safeLimit}
  ) t;`;
  const runner = options.queryRunner || runReadOnlySqlJson;
  const rows = runner(query, options);
  return Array.isArray(rows) ? rows : [];
}

export function inspectHtmlResponse({ url, status, contentType = "", body = "", minBytes = 1000 }) {
  const text = String(body || "");
  const normalizedType = String(contentType || "").toLowerCase();
  const matchedErrorMarkers = SSR_ERROR_MARKERS.filter((marker) => text.includes(marker));
  const hasHtmlEnvelope = /<html[\s>]/i.test(text) && /<\/html>/i.test(text);
  const hasTitle = /<title>[^<]+<\/title>/i.test(text);
  const reasons = [];

  if (status !== 200) reasons.push(`http_${status}`);
  if (normalizedType && !normalizedType.includes("text/html")) reasons.push(`unexpected_content_type:${normalizedType}`);
  if (text.length < minBytes) reasons.push(`body_too_short:${text.length}`);
  if (!hasHtmlEnvelope) reasons.push("missing_html_envelope");
  if (!hasTitle) reasons.push("missing_title");
  if (matchedErrorMarkers.length > 0) reasons.push(`ssr_error_markers:${matchedErrorMarkers.join(",")}`);

  return {
    ok: reasons.length === 0,
    url,
    status,
    contentType: normalizedType || null,
    bytes: text.length,
    hasHtmlEnvelope,
    hasTitle,
    matchedErrorMarkers,
    reasons,
  };
}

export function inspectAtomFeedResponse({ url, status, contentType = "", body = "", expectedReleases = [] }) {
  const text = String(body || "");
  const normalizedType = String(contentType || "").toLowerCase();
  const hasFeedRoot = text.includes("<feed") && text.includes("http://www.w3.org/2005/Atom") && text.includes("</feed>");
  const entryCount = (text.match(/<entry>/g) || []).length;
  const updatedMatch = text.match(/<feed[\s\S]*?<updated>([^<]+)<\/updated>/);
  const feedUpdatedAt = updatedMatch?.[1]?.trim() || null;

  const matchedIds = [];
  const missingIds = [];
  for (const rel of expectedReleases) {
    const fragment = `#feed-${rel.entityId}-${rel.id}`;
    const found = text.includes(fragment) || text.includes(`-${rel.id}</id>`);
    if (found) matchedIds.push(rel.id);
    else missingIds.push(rel.id);
  }

  const reasons = [];
  if (status !== 200) reasons.push(`http_${status}`);
  if (normalizedType && !normalizedType.includes("xml")) reasons.push(`unexpected_content_type:${normalizedType}`);
  if (!hasFeedRoot) reasons.push("invalid_atom_xml");
  if (entryCount === 0) reasons.push("empty_atom_feed");
  if (missingIds.length > 0) reasons.push(`missing_releases:${missingIds.join(",")}`);

  return {
    ok: reasons.length === 0,
    url,
    status,
    contentType: normalizedType || null,
    bytes: text.length,
    entryCount,
    feedUpdatedAt,
    expectedCount: expectedReleases.length,
    matchedIds,
    missingIds,
    reasons,
  };
}

async function fetchEndpoint(url, { fetchImpl = fetch, timeoutMs = 15000 } = {}) {
  const startedAt = Date.now();
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      headers: {
        "user-agent": "ReleaseLog-PostPublishVerify/1.0",
        accept: "*/*",
      },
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

export async function verifyPublishedReleases({
  approvedCandidateIds = [],
  expectedReleases = null,
  localBaseUrl = process.env.AI_REVIEW_BASE_URL || process.env.RELEASELOG_BASE_URL || "http://127.0.0.1:3000",
  publicOriginUrl = process.env.AI_HARNESS_PUBLIC_ORIGIN_URL || null,
  tunnelConfigPath = process.env.RELEASELOG_PUBLIC_TUNNEL_CONFIG || DEFAULT_PUBLIC_TUNNEL_CONFIG,
  publicUrl = process.env.AI_HARNESS_PUBLIC_URL || process.env.NEXT_PUBLIC_SITE_URL || "https://releaselog.site",
  dbContainer = process.env.RELEASELOG_DB_CONTAINER || "releaselog-db-1",
  attempts = Number.parseInt(process.env.AI_HARNESS_VERIFY_ATTEMPTS || "4", 10),
  baseDelayMs = Number.parseInt(process.env.AI_HARNESS_VERIFY_DELAY_MS || "2000", 10),
  timeoutMs = Number.parseInt(process.env.AI_HARNESS_VERIFY_TIMEOUT_MS || "15000", 10),
  minHtmlBytes = 1000,
  fetchImpl = fetch,
  queryRunner = null,
} = {}) {
  const startedAt = Date.now();
  const maxAttempts = Math.max(1, Number.isFinite(attempts) ? attempts : 4);
  const initialDelay = Math.max(0, Number.isFinite(baseDelayMs) ? baseDelayMs : 2000);
  const resolvedOrigin = resolvePublicOrigin({ explicitUrl: publicOriginUrl, tunnelConfigPath });
  const normLocal = localBaseUrl.replace(/\/$/, "");
  const normOrigin = resolvedOrigin.url.replace(/\/$/, "");
  const normPublic = publicUrl.replace(/\/$/, "");

  const uniqueCandidateIds = [...new Set(approvedCandidateIds.filter(Boolean))];
  let publishedReleases = [];
  let dbCheck = null;

  // Step (a): Verify DB published_releases rows exist
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      if (uniqueCandidateIds.length > 0) {
        const rows = queryPublishedReleasesByCandidates(uniqueCandidateIds, { dbContainer, queryRunner });
        const byCandidate = new Map(rows.map((r) => [r.sourceCandidateId, r]));
        const missingCandidates = uniqueCandidateIds.filter((id) => !byCandidate.has(id));
        const unlinkedCandidates = rows
          .filter((r) => r.candidateStatus && (r.candidateStatus !== "approved" || r.approvedReleaseId !== r.id))
          .map((r) => r.sourceCandidateId);
        publishedReleases = rows;
        dbCheck = {
          name: "db_published_releases",
          ok: missingCandidates.length === 0 && unlinkedCandidates.length === 0 && rows.length === uniqueCandidateIds.length,
          attempts: attempt,
          expectedCount: uniqueCandidateIds.length,
          foundCount: rows.length,
          missingCandidates,
          unlinkedCandidates,
          releaseIds: rows.map((r) => r.id),
        };
      } else if (Array.isArray(expectedReleases) && expectedReleases.length > 0) {
        const expectedIds = expectedReleases.map((r) => r.id);
        const rows = queryPublishedReleasesByIds(expectedIds, { dbContainer, queryRunner });
        const foundSet = new Set(rows.map((r) => r.id));
        const missingIds = expectedIds.filter((id) => !foundSet.has(id));
        publishedReleases = rows;
        dbCheck = {
          name: "db_published_releases",
          ok: missingIds.length === 0 && rows.length === expectedIds.length,
          attempts: attempt,
          expectedCount: expectedIds.length,
          foundCount: rows.length,
          missingIds,
          releaseIds: rows.map((r) => r.id),
        };
      } else {
        dbCheck = {
          name: "db_published_releases",
          ok: false,
          attempts: attempt,
          error: "no_expected_releases_or_candidates_supplied",
        };
      }
      if (dbCheck.ok) break;
    } catch (error) {
      dbCheck = {
        name: "db_published_releases",
        ok: false,
        attempts: attempt,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    if (attempt < maxAttempts && initialDelay > 0) {
      await sleep(initialDelay * 2 ** (attempt - 1));
    }
  }

  // Step (b) & (c): Verify Atom feeds and homepage SSR across :3000, active public origin, and public URL
  const targets = [
    { name: "local_3000_atom", kind: "atom", url: `${normLocal}/feeds/atom.xml` },
    { name: "public_origin_atom", kind: "atom", url: `${normOrigin}/feeds/atom.xml`, port: resolvedOrigin.port },
    { name: "public_site_atom", kind: "atom", url: `${normPublic}/feeds/atom.xml` },
    { name: "local_3000_home", kind: "html", url: `${normLocal}/` },
    { name: "public_origin_home", kind: "html", url: `${normOrigin}/`, port: resolvedOrigin.port },
    { name: "public_site_home", kind: "html", url: `${normPublic}/` },
  ];

  const resultsByName = new Map();
  let attemptsUsed = dbCheck?.attempts ?? 1;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const pendingTargets = targets.filter((t) => !resultsByName.get(t.name)?.ok);
    if (pendingTargets.length === 0) break;
    attemptsUsed = Math.max(attemptsUsed, attempt);

    const evaluated = await Promise.all(
      pendingTargets.map(async (target) => {
        const fetched = await fetchEndpoint(target.url, { fetchImpl, timeoutMs });
        if (!fetched.ok) {
          return {
            name: target.name,
            ok: false,
            url: target.url,
            ...(target.port ? { port: target.port } : {}),
            status: fetched.status,
            durationMs: fetched.durationMs,
            attempts: attempt,
            error: fetched.error,
          };
        }
        const inspected = target.kind === "atom"
          ? inspectAtomFeedResponse({
              url: target.url,
              status: fetched.status,
              contentType: fetched.contentType,
              body: fetched.body,
              expectedReleases: publishedReleases,
            })
          : inspectHtmlResponse({
              url: target.url,
              status: fetched.status,
              contentType: fetched.contentType,
              body: fetched.body,
              minBytes: minHtmlBytes,
            });
        return {
          name: target.name,
          ...inspected,
          ...(target.port ? { port: target.port } : {}),
          cfCacheStatus: fetched.cfCacheStatus,
          durationMs: fetched.durationMs,
          attempts: attempt,
        };
      }),
    );

    for (const item of evaluated) {
      resultsByName.set(item.name, item);
    }

    const stillFailing = targets.some((t) => !resultsByName.get(t.name)?.ok);
    if (!stillFailing) break;
    if (attempt < maxAttempts && initialDelay > 0) {
      await sleep(initialDelay * 2 ** (attempt - 1));
    }
  }

  const checks = [dbCheck, ...targets.map((t) => resultsByName.get(t.name))];
  const failedChecks = checks.filter((c) => !c?.ok).map((c) => c?.name || "unknown");

  return {
    ok: failedChecks.length === 0,
    verifiedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
    attemptsUsed,
    publicOrigin: {
      url: normOrigin,
      port: resolvedOrigin.port,
      source: resolvedOrigin.source,
    },
    approvedCandidateIds: uniqueCandidateIds,
    publishedReleases: publishedReleases.map((r) => ({
      id: r.id,
      entityId: r.entityId,
      date: r.date,
      title: r.title,
      sourceCandidateId: r.sourceCandidateId ?? null,
      publishedAt: r.publishedAt ?? null,
    })),
    checks,
    failedChecks,
  };
}

if (process.argv[1] && basename(fileURLToPath(import.meta.url)) === basename(process.argv[1])) {
  const candidateArg = process.argv.find((a) => a.startsWith("--candidate-ids="))?.slice("--candidate-ids=".length);
  const releaseArg = process.argv.find((a) => a.startsWith("--release-ids="))?.slice("--release-ids=".length);
  const latestFlag = process.argv.includes("--latest");
  const latestCountArg = process.argv.find((a) => a.startsWith("--latest="))?.slice("--latest=".length);

  let approvedCandidateIds = [];
  let expectedReleases = null;

  if (candidateArg) {
    approvedCandidateIds = candidateArg.split(",").map((s) => s.trim()).filter(Boolean);
  } else if (releaseArg) {
    const ids = releaseArg.split(",").map((s) => s.trim()).filter(Boolean);
    expectedReleases = queryPublishedReleasesByIds(ids);
    if (expectedReleases.length === 0) {
      expectedReleases = ids.map((id) => ({ id, entityId: "unknown" }));
    }
  } else if (latestFlag || latestCountArg) {
    const count = latestCountArg ? Number.parseInt(latestCountArg, 10) : 1;
    expectedReleases = queryLatestPublishedReleases(count);
  } else {
    expectedReleases = queryLatestPublishedReleases(1);
  }

  const receipt = await verifyPublishedReleases({ approvedCandidateIds, expectedReleases });
  console.log(JSON.stringify(receipt, null, 2));
  process.exit(receipt.ok ? 0 : 1);
}
