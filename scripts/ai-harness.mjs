#!/usr/bin/env node
import { applyFreshnessPolicy } from "./queue-policy.mjs";
import { autonomousReviewPolicy, normalizeAutonomousOutbox, reviewFingerprint, skipUnchangedBlocked, compactReviewCandidates, selectReviewCandidates, rememberCandidateReviews, releaseReviewContext } from "./ai-autonomy.mjs";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  captureSessionTail,
  commandExists,
  ensureProviderSession,
  getSessionPaneState,
  loadEnvFile,
  restartProviderSessionWithPrompt,
  stopProviderSession,
} from "./ai-session-send.mjs";
import { resolvePublicOrigin, verifyPublishedReleases } from "./publish-verify.mjs";

const root = process.env.RELEASELOG_ROOT || "/root/releaselog";
const envFile = process.env.RELEASELOG_ENV_FILE || `${root}/.env.docker`;
loadEnvFile(envFile);

const baseUrl = (process.env.AI_REVIEW_BASE_URL || process.env.RELEASELOG_BASE_URL || "http://127.0.0.1:3000").replace(/\/$/, "");
const explicitPublicOriginUrl = process.env.AI_HARNESS_PUBLIC_ORIGIN_URL?.trim() || null;
const publicUrl = (process.env.AI_HARNESS_PUBLIC_URL || process.env.NEXT_PUBLIC_SITE_URL || "https://releaselog.site").replace(/\/$/, "");
const harnessRoot = process.env.AI_HARNESS_DIR || join(root, "var/ai-harness");
const contextDir = join(harnessRoot, "context");
const outboxDir = join(harnessRoot, "outbox");
const stateDir = join(harnessRoot, "state");
const activeRunPath = join(stateDir, "active-run.json");
const candidateCheckpointPath = join(stateDir, "candidate-review-checkpoint.json");
const reviewCheckpointPath = join(stateDir, "review-checkpoint.json");
const lastPublishVerifyPath = join(stateDir, "last-publish-verification.json");
const limit = Number.parseInt(process.env.AI_HARNESS_BATCH_LIMIT || process.env.AI_REVIEW_BATCH_LIMIT || "8", 10);
const dryRun = process.argv.includes("--dry-run") || process.env.AI_HARNESS_DRY_RUN === "1" || process.env.AI_REVIEW_DRY_RUN === "1";
const rawIntentArg = process.argv.find((arg) => arg.startsWith("--intent="))?.slice("--intent=".length);
const rawIntent = rawIntentArg || process.env.AI_HARNESS_INTENT || "auto";
const waitTimeoutMs = Number.parseInt(process.env.AI_HARNESS_WAIT_TIMEOUT_MS || "2700000", 10);
const primaryWaitTimeoutMsRaw = Number.parseInt(process.env.AI_HARNESS_PRIMARY_WAIT_TIMEOUT_MS || "", 10);
const pollMs = Number.parseInt(process.env.AI_HARNESS_POLL_MS || "5000", 10);
const busyTimeoutMs = Number.parseInt(process.env.AI_HARNESS_BUSY_TIMEOUT_MS || "3300000", 10);
const goalPrefix = process.env.AI_HARNESS_GOAL_PREFIX || "/goal";
const skipNoCandidateRecord = process.env.AI_HARNESS_SKIP_NO_CANDIDATE_RECORD === "1";
const disableFallback = process.env.AI_HARNESS_DISABLE_FALLBACK === "1";
const verifyPublishEnabled = process.env.AI_HARNESS_VERIFY_PUBLISH !== "0";

function ensureDirs() {
  for (const path of [contextDir, outboxDir, stateDir]) {
    mkdirSync(path, { recursive: true });
  }
}

function truncate(value, max = 6000) {
  const text = String(value ?? "");
  return text.length > max ? `${text.slice(0, max)}\n...[truncated ${text.length - max} chars]` : text;
}

function capture(command, args, options = {}) {
  const startedAt = Date.now();
  const result = spawnSync(command, args, {
    cwd: options.cwd || root,
    encoding: "utf8",
    timeout: options.timeout ?? 30000,
    maxBuffer: options.maxBuffer ?? 5 * 1024 * 1024,
    env: { ...process.env, ...(options.env ?? {}) },
  });
  return {
    command: [command, ...args].join(" "),
    exitCode: result.status,
    durationMs: Date.now() - startedAt,
    stdout: truncate(result.stdout, options.max ?? 6000),
    stderr: truncate(result.stderr, options.max ?? 3000),
  };
}

async function fetchText(url, options = {}) {
  const response = await fetch(url, options);
  const text = await response.text();
  return { status: response.status, ok: response.ok, text: truncate(text, 2000) };
}

async function fetchJson(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: {
      authorization: `Bearer ${process.env.CRON_SECRET ?? ""}`,
      "content-type": "application/json",
      ...(options.headers ?? {}),
    },
  });
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    throw new Error(`invalid_json_response:${response.status}:${text.slice(0, 300)}`);
  }
  if (!response.ok) {
    throw new Error(`http_${response.status}:${JSON.stringify(json)}`);
  }
  return json;
}

async function recordHarnessRun(input) {
  try {
    await fetchJson(`${baseUrl}/api/cron/ai-harness`, {
      method: "POST",
      body: JSON.stringify(input),
    });
  } catch (error) {
    console.warn(`ai-harness: failed to record run: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function recordHarnessEvent({ runId, provider, sessionName, intent, phase, level = "info", message, metadata = {} }) {
  try {
    await fetchJson(`${baseUrl}/api/cron/ai-harness`, {
      method: "POST",
      body: JSON.stringify({
        type: "event",
        runId,
        provider,
        sessionName,
        intent,
        phase,
        level,
        message,
        metadata,
      }),
    });
  } catch (error) {
    console.warn(`ai-harness: failed to record event ${phase}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function listCandidates() {
  const response = await fetchJson(`${baseUrl}/api/cron/ai-review?limit=50`);
  return response.candidates ?? [];
}

function readJsonFile(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function writeJsonFile(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const tempPath = `${path}.tmp.${process.pid}`;
  writeFileSync(tempPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameSync(tempPath, path);
}

function clearActiveRun() {
  try {
    unlinkSync(activeRunPath);
  } catch {
    // Nothing to clear.
  }
}

function currentActiveRun() {
  if (!existsSync(activeRunPath)) return null;
  try {
    return readJsonFile(activeRunPath);
  } catch {
    clearActiveRun();
    return null;
  }
}

function activeRunIsBusy(active) {
  if (!active?.runId || !active?.outboxPath || !active?.deadlineAt) return false;
  if (existsSync(active.outboxPath)) return false;
  return Date.now() < Date.parse(active.deadlineAt);
}

async function collectContext({ runId, intent, candidates, outboxPath, provider }) {
  const localHealth = await fetchText(`${baseUrl}/`).catch((error) => ({ status: 0, ok: false, text: String(error) }));
  const remoteHealth = await fetchText(`${publicUrl}/`).catch((error) => ({ status: 0, ok: false, text: String(error) }));
  if (intent === "release_publish") {
    let recentPublished = [];
    const sweepPath = join(root, "var/queue-maintenance/last-sweep.json");
    if (existsSync(sweepPath)) {
      const sweep = readJsonFile(sweepPath);
      if (sweep.status === "completed" && Date.now() - Date.parse(sweep.finishedAt) < 3600000)
        recentPublished = (sweep.recentPublished || []).filter(p => candidates.some(c => c.entityId === p.entityId) && p.date >= new Date(Date.now()-14*86400000).toISOString().slice(0,10)).sort((a,b) => b.date.localeCompare(a.date)).slice(0,80);
    }
    const text = releaseReviewContext({ runId, provider, outboxPath, candidates, recentPublished,
      localHealth: { ok: localHealth.ok, status: localHealth.status },
      remoteHealth: { ok: remoteHealth.ok, status: remoteHealth.status } });
    return { text, localHealth, remoteHealth };
  }
  const commands = [
    capture("docker", ["compose", "--env-file", ".env.docker", "-f", "compose.yaml", "-f", "compose.prod.yaml", "-f", "compose.workers.yaml", "ps"]),
    capture("systemctl", ["is-active", "releaselog-ai-review.timer"]),
    capture("systemctl", ["is-enabled", "releaselog-ai-review.timer"]),
    capture("systemctl", ["list-timers", "--all", "releaselog-ai-review*", "--no-pager"]),
    capture("git", ["status", "--short"]),
  ];

  const text = `# ReleaseLog AI Harness Context

Run ID: ${runId}
Intent: ${intent}
Provider: ${provider}
Generated at: ${new Date().toISOString()}
Repo root: ${root}
Outbox path: ${outboxPath}
Dry run: ${dryRun}

## Required Protocol

- You are running in a persistent interactive CLI session.
- Treat the first line ${goalPrefix} as the task goal marker, even if the CLI does not implement slash commands.
- Do not publish releases directly.
- Do not deploy Docker/systemd changes directly.
- Write exactly one JSON object to the outbox path when you believe the task is ready or blocked.
- Harness will validate the outbox, run gates, and execute publish/deploy.

## Environment Model

- Development environment: repo at ${root}; source changes happen in this working tree.
- Runtime environment: Docker Compose app/db/workers using .env.docker; public traffic reaches http://127.0.0.1:3000 through cloudflared.
- Data environment: release candidates, releases, queues, and harness logs live in Postgres behind the app API.
- Release publish path: POST ${baseUrl}/api/cron/ai-review with structured decisions.
- Deploy path: validate/build, Docker Compose rebuild, local/public HTTP health, worker status, timer status.

## Ready Definition

- You understand which changes affect dev only and which affect runtime.
- You have enough evidence to mark the run ready.
- riskLevel is low or medium.
- For release_publish, decisions are structured and high-confidence approvals use confidence >= 0.85.
- For code_deploy, you have made only necessary changes and expect the fixed harness gates to pass.

${intent === "release_publish" ? autonomousReviewPolicy : ""}

## Outbox Schema

Write this JSON file to ${outboxPath}:

\`\`\`json
{
  "runId": "${runId}",
  "intent": "${intent}",
  "provider": "${provider}",
  "ready": true,
  "summary": "string",
  "environmentUnderstanding": {
    "dev": "string",
    "runtime": "string",
    "data": "string"
  },
  "decisions": [],
  "proposedCommands": [],
  "riskLevel": "low",
  "checksExpected": ["build", "health", "queue", "public_http"]
}
\`\`\`

For release_publish, editorial uncertainty must produce a terminal reject decision. Use ready=false only for technical/environment failure. Never wait for a human scope ruling.

## Candidates

\`\`\`json
${JSON.stringify(intent === "release_publish" ? compactReviewCandidates(candidates) : candidates, null, 2)}
\`\`\`

## Runtime Snapshot

Local health: ${JSON.stringify(localHealth)}
Public health: ${JSON.stringify(remoteHealth)}

\`\`\`json
${JSON.stringify(commands, null, 2)}
\`\`\`
`;
  return { text, localHealth, remoteHealth };
}

function buildGoalPrompt(contextPath, context) {
  const outboxMatch = context.match(/Outbox path: (.+)/);
  const runIdMatch = context.match(/Run ID: (.+)/);
  const outboxPath = outboxMatch?.[1]?.trim() || "the outbox path named in the context file";
  const runIdHint = runIdMatch?.[1]?.trim() ? ` Copy runId "${runIdMatch[1].trim()}" verbatim.` : "";
  return `Goal marker ${goalPrefix}: ReleaseLog autonomous harness task. Read ${contextPath}, follow the Required Protocol, and write exactly one JSON object to ${outboxPath}.${runIdHint} Do not publish releases or deploy Docker/systemd directly; the harness will validate ready state and run gates.`;
}

function chooseIntent(candidates) {
  if (rawIntent === "release_publish" || rawIntent === "code_deploy") return rawIntent;
  return candidates.length > 0 ? "release_publish" : "code_deploy";
}

function resolveProviderOrder() {
  const primary = (process.env.AI_HARNESS_PRIMARY_CLI || process.env.AI_REVIEW_CLI || "codex").trim().toLowerCase();
  const rawFallback = process.env.AI_HARNESS_FALLBACK_CLI;
  const fallback = rawFallback !== undefined
    ? rawFallback.trim().toLowerCase()
    : (primary === "codex" ? "claude" : "codex");
  const candidates = disableFallback || fallback === "none" || fallback === ""
    ? [primary]
    : [primary, fallback];
  const ordered = [];
  for (const provider of candidates) {
    if ((provider === "codex" || provider === "claude") && !ordered.includes(provider)) {
      ordered.push(provider);
    }
  }
  return ordered;
}

function isNonFallbackError(error) {
  const message = error instanceof Error ? error.message : String(error);
  return message === "outbox_high_risk_blocked" || message === "tmux_not_found";
}

async function waitForOutbox(outboxPath, timeoutMs, { sessionName } = {}) {
  const deadline = Date.now() + timeoutMs;
  let parseFailures = 0;
  let missingSessionPolls = 0;

  while (Date.now() < deadline) {
    if (existsSync(outboxPath)) {
      try {
        return readJsonFile(outboxPath);
      } catch (error) {
        parseFailures += 1;
        if (parseFailures >= 3 || Date.now() + Math.min(pollMs, 500) >= deadline) {
          throw new Error(`outbox_invalid_json:${error instanceof Error ? error.message : String(error)}`);
        }
        await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, 500)));
        continue;
      }
    }

    if (sessionName) {
      const pane = getSessionPaneState(sessionName);
      if (pane.dead) {
        // Give the filesystem a brief grace beat in case the CLI wrote the outbox
        // immediately before exiting.
        await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, 250)));
        if (existsSync(outboxPath)) continue;
        if (pane.exists) {
          throw new Error(`provider_session_exited:${pane.exitCode ?? "unknown"}`);
        }
        missingSessionPolls += 1;
        if (missingSessionPolls >= 2) {
          throw new Error("provider_session_exited:session_missing");
        }
      } else {
        missingSessionPolls = 0;
      }
    }

    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }

  if (existsSync(outboxPath)) {
    try {
      return readJsonFile(outboxPath);
    } catch (error) {
      throw new Error(`outbox_invalid_json:${error instanceof Error ? error.message : String(error)}`);
    }
  }
  throw new Error(`outbox_timeout:${outboxPath}`);
}

function validateOutbox(outbox, { runId, intent, candidates }) {
  if (!outbox || typeof outbox !== "object") throw new Error("outbox_not_object");
  if (outbox.runId !== runId) throw new Error("outbox_run_id_mismatch");
  if (outbox.intent !== intent) throw new Error("outbox_intent_mismatch");
  if (!outbox.environmentUnderstanding?.dev || !outbox.environmentUnderstanding?.runtime || !outbox.environmentUnderstanding?.data) {
    throw new Error("outbox_missing_environment_understanding");
  }
  const risk = String(outbox.riskLevel || "").toLowerCase();
  if (!["low", "medium", "high"].includes(risk)) throw new Error("outbox_invalid_risk_level");
  if (risk === "high") throw new Error("outbox_high_risk_blocked");

  if (intent === "release_publish") {
    const validCandidateIds = new Set(candidates.map((candidate) => candidate.id));
    const decisions = Array.isArray(outbox.decisions) ? outbox.decisions : [];
    for (const decision of decisions) {
      if (!validCandidateIds.has(decision.candidateId)) throw new Error(`decision_unknown_candidate:${decision.candidateId}`);
      if (!["approve", "reject", "needs_review"].includes(decision.action)) throw new Error(`decision_invalid_action:${decision.candidateId}`);
      if (decision.action === "approve" && typeof decision.confidence !== "number") {
        throw new Error(`decision_missing_confidence:${decision.candidateId}`);
      }
    }
  }
}

async function publishReleaseDecisions({ provider, outbox }) {
  const decisions = Array.isArray(outbox.decisions) ? outbox.decisions : [];
  return fetchJson(`${baseUrl}/api/cron/ai-review`, {
    method: "POST",
    body: JSON.stringify({
      provider,
      model: outbox.model,
      command: "ai-harness",
      exitCode: 0,
      output: JSON.stringify({ summary: outbox.summary, riskLevel: outbox.riskLevel }),
      dryRun,
      decisions,
    }),
  });
}

function decisionCounts(outbox) {
  const result = { approve: 0, reject: 0, needs_review: 0 };
  for (const decision of Array.isArray(outbox?.decisions) ? outbox.decisions : []) {
    if (decision?.action === "approve") result.approve += 1;
    if (decision?.action === "reject") result.reject += 1;
    if (decision?.action === "needs_review") result.needs_review += 1;
  }
  return result;
}

function checkResult(name, result, ok) {
  return { name, ok, ...result };
}

async function executeDeployGates({ runId, provider, sessionName, intent }) {
  const checks = [];
  const commands = [
    ["validate", "npm", ["run", "validate"], 120000],
    ["build", "npm", ["run", "build"], 900000],
  ];
  if (!dryRun) {
    commands.push([
      "docker_deploy",
      "docker",
      ["compose", "--env-file", ".env.docker", "-f", "compose.yaml", "-f", "compose.prod.yaml", "-f", "compose.workers.yaml", "up", "-d", "--build", "--remove-orphans"],
      1200000,
    ]);
  }
  for (const [name, command, args, timeout] of commands) {
    await recordHarnessEvent({ runId, provider, sessionName, intent, phase: "deploy_gate_started", message: `Running ${name}`, metadata: { name, command, args } });
    const result = capture(command, args, { timeout, max: 10000 });
    const check = checkResult(name, result, result.exitCode === 0);
    checks.push(check);
    await recordHarnessEvent({
      runId,
      provider,
      sessionName,
      intent,
      phase: check.ok ? "deploy_gate_passed" : "deploy_gate_failed",
      level: check.ok ? "info" : "error",
      message: `${name} ${check.ok ? "passed" : "failed"}`,
      metadata: { check },
    });
    if (!check.ok) {
      const error = new Error(`deploy_gate_failed:${name}`);
      error.checks = checks;
      throw error;
    }
  }

  const local = await fetchText(`${baseUrl}/`);
  checks.push({ name: "local_http", ok: local.ok, ...local });
  await recordHarnessEvent({ runId, provider, sessionName, intent, phase: local.ok ? "deploy_gate_passed" : "deploy_gate_failed", level: local.ok ? "info" : "error", message: "Local HTTP health", metadata: { check: checks.at(-1) } });
  if (!local.ok) {
    const error = new Error("deploy_gate_failed:local_http");
    error.checks = checks;
    throw error;
  }

  const remote = await fetchText(`${publicUrl}/`);
  checks.push({ name: "public_http", ok: remote.ok, ...remote });
  await recordHarnessEvent({ runId, provider, sessionName, intent, phase: remote.ok ? "deploy_gate_passed" : "deploy_gate_failed", level: remote.ok ? "info" : "error", message: "Public HTTP health", metadata: { check: checks.at(-1) } });
  if (!remote.ok) {
    const error = new Error("deploy_gate_failed:public_http");
    error.checks = checks;
    throw error;
  }

  const ps = capture("docker", ["compose", "--env-file", ".env.docker", "-f", "compose.yaml", "-f", "compose.prod.yaml", "-f", "compose.workers.yaml", "ps"]);
  const workerNames = ["source-scheduler-worker", "collector-worker", "send-worker", "weekly-digest-worker"];
  const workersOk = ps.exitCode === 0 && workerNames.every((name) => ps.stdout.includes(name) && ps.stdout.includes("Up"));
  checks.push(checkResult("workers_up", ps, workersOk));
  await recordHarnessEvent({ runId, provider, sessionName, intent, phase: workersOk ? "deploy_gate_passed" : "deploy_gate_failed", level: workersOk ? "info" : "error", message: "Worker containers health", metadata: { check: checks.at(-1) } });
  if (!workersOk) {
    const error = new Error("deploy_gate_failed:workers_up");
    error.checks = checks;
    throw error;
  }

  const active = capture("systemctl", ["is-active", "releaselog-ai-review.timer"]);
  checks.push(checkResult("ai_timer_active", active, active.exitCode === 0 && active.stdout.trim() === "active"));
  const enabled = capture("systemctl", ["is-enabled", "releaselog-ai-review.timer"]);
  checks.push(checkResult("ai_timer_enabled", enabled, enabled.exitCode === 0 && enabled.stdout.trim() === "enabled"));
  await recordHarnessEvent({
    runId,
    provider,
    sessionName,
    intent,
    phase: checks.at(-2)?.ok && checks.at(-1)?.ok ? "deploy_gate_passed" : "deploy_gate_failed",
    level: checks.at(-2)?.ok && checks.at(-1)?.ok ? "info" : "error",
    message: "AI timer health",
    metadata: { active: checks.at(-2), enabled: checks.at(-1) },
  });
  if (!checks.at(-2).ok || !checks.at(-1).ok) {
    const error = new Error("deploy_gate_failed:ai_timer");
    error.checks = checks;
    throw error;
  }

  return checks;
}

async function main() {
  ensureDirs();
  if (!process.env.CRON_SECRET?.trim()) {
    throw new Error(`CRON_SECRET missing from ${envFile}`);
  }
  if (!commandExists("tmux")) {
    throw new Error("tmux_not_found");
  }

  const pending = await listCandidates();
  const intent = chooseIntent(pending);
  let candidateCheckpoint = {};
  try { if (existsSync(candidateCheckpointPath)) candidateCheckpoint = readJsonFile(candidateCheckpointPath); } catch { /* corrupt cache must not prevent review */ }
  const candidates = intent === "release_publish"
    ? selectReviewCandidates(pending, candidateCheckpoint, Number.isFinite(limit) ? limit : 8)
    : pending.slice(0, Number.isFinite(limit) ? limit : 8);
  const runId = randomUUID();
  const contextPath = join(contextDir, `${runId}.md`);
  const outboxPath = join(outboxDir, `${runId}.json`);
  const active = currentActiveRun();
  if (activeRunIsBusy(active)) {
    await recordHarnessRun({
      id: runId,
      provider: active.provider || "unknown",
      sessionName: active.sessionName ?? null,
      intent,
      status: "busy",
      ready: false,
      outboxPath,
      error: `active_run:${active.runId}`,
      metadata: { activeRun: active },
      finished: true,
    });
    await recordHarnessEvent({
      runId,
      provider: active.provider || "unknown",
      sessionName: active.sessionName ?? null,
      intent,
      phase: "busy",
      level: "warn",
      message: `Skipped because run ${active.runId} is still active`,
      metadata: { activeRun: active },
    });
    console.log(JSON.stringify({ ok: true, status: "busy", activeRun: active.runId }));
    return;
  }
  clearActiveRun();

  if (intent === "release_publish" && candidates.length === 0) {
    if (skipNoCandidateRecord) {
      console.log(JSON.stringify({ ok: true, status: "no_pending_candidates", recorded: false }));
      return;
    }
    await recordHarnessRun({
      id: runId,
      provider: "harness",
      intent,
      status: "completed",
      ready: false,
      metadata: { reason: "no_pending_candidates", dryRun },
      finished: true,
    });
    await recordHarnessEvent({
      runId,
      provider: "harness",
      intent,
      phase: "no_candidates",
      message: "No pending release candidates",
      metadata: { dryRun },
    });
    console.log(JSON.stringify({ ok: true, status: "no_pending_candidates" }));
    return;
  }

  const fingerprint = intent === "release_publish" ? reviewFingerprint(candidates) : null;
  let checkpoint = null;
  try { if (existsSync(reviewCheckpointPath)) checkpoint = readJsonFile(reviewCheckpointPath); } catch { /* stale checkpoint cannot block review */ }
  if (fingerprint && skipUnchangedBlocked(checkpoint, fingerprint)) {
    await recordHarnessRun({ id: runId, provider: "harness", intent, status: "blocked", ready: false, error: "unchanged_batch_cooldown", metadata: { fingerprint, previousRun: checkpoint.runId, noModelRequest: true }, finished: true });
    console.log(JSON.stringify({ ok: true, status: "unchanged_batch_cooldown", noModelRequest: true }));
    return;
  }
  const rememberReview = (status) => {
    if (fingerprint && !dryRun) {
      writeJsonFile(reviewCheckpointPath, { fingerprint, status, runId, at: Date.now() });
      candidateCheckpoint = rememberCandidateReviews(candidateCheckpoint, candidates, status, runId);
      writeJsonFile(candidateCheckpointPath, candidateCheckpoint);
    }
  };

  const providerOrder = resolveProviderOrder();
  if (providerOrder.length === 0) {
    throw new Error("no_ai_cli_provider_configured");
  }

  const overallDeadline = Date.now() + waitTimeoutMs;
  const providerAttempts = [];
  let activeSession = null;
  let activeContextPath = contextPath;
  let activeOutboxPath = outboxPath;
  let outbox = null;
  let checks = [];

  try {
    for (let attemptIndex = 0; attemptIndex < providerOrder.length; attemptIndex += 1) {
      const candidateProvider = providerOrder[attemptIndex];
      const hasMoreProviders = attemptIndex < providerOrder.length - 1;
      const attemptContextPath = attemptIndex === 0
        ? contextPath
        : join(contextDir, `${runId}.retry-${attemptIndex}-${candidateProvider}.md`);
      const attemptOutboxPath = attemptIndex === 0
        ? outboxPath
        : join(outboxDir, `${runId}.retry-${attemptIndex}-${candidateProvider}.json`);
      const remainingMs = Math.max(200, overallDeadline - Date.now());
      const attemptTimeoutMs = hasMoreProviders
        ? Math.min(
            remainingMs,
            Number.isFinite(primaryWaitTimeoutMsRaw) && primaryWaitTimeoutMsRaw > 0
              ? primaryWaitTimeoutMsRaw
              : Math.max(200, Math.floor(waitTimeoutMs * 0.6)),
          )
        : remainingMs;

      let goalSession = null;
      let attemptOutbox = null;
      const attemptStartedAt = Date.now();
      try {
        const ensured = await ensureProviderSession(candidateProvider, { root });
        activeSession = ensured;
        activeContextPath = attemptContextPath;
        activeOutboxPath = attemptOutboxPath;

        if (attemptIndex === 0) {
          await recordHarnessRun({
            id: runId,
            provider: ensured.provider,
            sessionName: ensured.sessionName,
            intent,
            status: "queued",
            ready: null,
            contextPath: attemptContextPath,
            outboxPath: attemptOutboxPath,
            metadata: { dryRun, candidateCount: candidates.length, providerOrder },
          });
          await recordHarnessEvent({
            runId,
            provider: ensured.provider,
            sessionName: ensured.sessionName,
            intent,
            phase: "queued",
            message: "Harness run queued",
            metadata: { dryRun, candidateCount: candidates.length, providerOrder },
          });
        }

        const collected = await collectContext({
          runId,
          intent,
          candidates,
          outboxPath: attemptOutboxPath,
          provider: ensured.provider,
        });
        writeFileSync(attemptContextPath, collected.text, "utf8");
        await recordHarnessEvent({
          runId,
          provider: ensured.provider,
          sessionName: ensured.sessionName,
          intent,
          phase: "context_written",
          message: "Dev/runtime context written for agent",
          metadata: {
            attempt: attemptIndex + 1,
            contextPath: attemptContextPath,
            outboxPath: attemptOutboxPath,
            contextBytes: collected.text.length,
          },
        });

        const prompt = buildGoalPrompt(attemptContextPath, collected.text);
        goalSession = await restartProviderSessionWithPrompt(ensured.provider, prompt, { root });
        activeSession = goalSession;
        const deadlineAt = new Date(Math.min(overallDeadline, Date.now() + Math.min(attemptTimeoutMs, busyTimeoutMs))).toISOString();
        writeJsonFile(activeRunPath, {
          runId,
          provider: goalSession.provider,
          sessionName: goalSession.sessionName,
          intent,
          outboxPath: attemptOutboxPath,
          attempt: attemptIndex + 1,
          injectedAt: new Date().toISOString(),
          deadlineAt,
        });
        await recordHarnessRun({
          id: runId,
          provider: goalSession.provider,
          sessionName: goalSession.sessionName,
          intent,
          status: "injected",
          ready: null,
          contextPath: attemptContextPath,
          outboxPath: attemptOutboxPath,
          metadata: { deadlineAt, attempt: attemptIndex + 1, providerAttempts },
        });
        await recordHarnessEvent({
          runId,
          provider: goalSession.provider,
          sessionName: goalSession.sessionName,
          intent,
          phase: "goal_injected",
          message: "Agent session started with harness goal",
          metadata: {
            attempt: attemptIndex + 1,
            contextPath: attemptContextPath,
            outboxPath: attemptOutboxPath,
            deadlineAt,
            prompt,
          },
        });

        if (process.env.AI_HARNESS_INJECT_ONLY === "1") {
          console.log(JSON.stringify({ ok: true, status: "injected", runId, provider: goalSession.provider, outboxPath: attemptOutboxPath }));
          return;
        }

        await recordHarnessEvent({
          runId,
          provider: goalSession.provider,
          sessionName: goalSession.sessionName,
          intent,
          phase: "waiting_for_outbox",
          message: "Waiting for agent ready outbox",
          metadata: { attempt: attemptIndex + 1, outboxPath: attemptOutboxPath, timeoutMs: attemptTimeoutMs },
        });

        const rawOutbox = await waitForOutbox(attemptOutboxPath, attemptTimeoutMs, { sessionName: goalSession.sessionName });
        attemptOutbox = normalizeAutonomousOutbox(rawOutbox, candidates);
        attemptOutbox = applyFreshnessPolicy(attemptOutbox, candidates);
        await recordHarnessEvent({
          runId,
          provider: goalSession.provider,
          sessionName: goalSession.sessionName,
          intent,
          phase: "outbox_received",
          message: attemptOutbox.summary || "Agent wrote outbox",
          metadata: { attempt: attemptIndex + 1, outbox: attemptOutbox, decisionCounts: decisionCounts(attemptOutbox) },
        });
        validateOutbox(attemptOutbox, { runId, intent, candidates });
        await recordHarnessEvent({
          runId,
          provider: goalSession.provider,
          sessionName: goalSession.sessionName,
          intent,
          phase: "outbox_validated",
          message: "Outbox passed harness validation",
          metadata: {
            attempt: attemptIndex + 1,
            riskLevel: attemptOutbox.riskLevel,
            ready: attemptOutbox.ready,
            decisionCounts: decisionCounts(attemptOutbox),
          },
        });

        // If primary returned ready=false while local/remote health are both ok,
        // give the fallback provider one chance in case the primary hit a provider/API outage.
        if (attemptOutbox.ready !== true && hasMoreProviders && collected.localHealth.ok && collected.remoteHealth.ok) {
          throw new Error(`provider_reported_not_ready:${truncate(attemptOutbox.summary || "ready_false", 200)}`);
        }

        outbox = attemptOutbox;
        providerAttempts.push({
          attempt: attemptIndex + 1,
          provider: goalSession.provider,
          sessionName: goalSession.sessionName,
          status: outbox.ready === true ? "ready" : "blocked",
          durationMs: Date.now() - attemptStartedAt,
          outboxPath: attemptOutboxPath,
        });
        break;
      } catch (attemptError) {
        const reason = attemptError instanceof Error ? attemptError.message : String(attemptError);
        const sessionNameForDiag = goalSession?.sessionName || activeSession?.sessionName || null;
        const paneTail = sessionNameForDiag ? captureSessionTail(sessionNameForDiag, 30, 1500) : "";
        if (reason.startsWith("outbox_timeout:") && sessionNameForDiag) {
          stopProviderSession(sessionNameForDiag);
        }
        providerAttempts.push({
          attempt: attemptIndex + 1,
          provider: candidateProvider,
          sessionName: sessionNameForDiag,
          status: "failed",
          error: reason,
          durationMs: Date.now() - attemptStartedAt,
          outboxPath: attemptOutboxPath,
        });
        outbox = attemptOutbox;

        await recordHarnessEvent({
          runId,
          provider: candidateProvider,
          sessionName: sessionNameForDiag,
          intent,
          phase: "provider_attempt_failed",
          level: "warn",
          message: `Provider ${candidateProvider} failed: ${reason}`,
          metadata: {
            attempt: attemptIndex + 1,
            provider: candidateProvider,
            error: reason,
            outboxPath: attemptOutboxPath,
            paneTail: paneTail || undefined,
          },
        });

        if (hasMoreProviders && !isNonFallbackError(attemptError)) {
          const nextProvider = providerOrder[attemptIndex + 1];
          console.warn(`ai-harness: ${candidateProvider} failed (${reason}); falling back to ${nextProvider}`);
          await recordHarnessEvent({
            runId,
            provider: nextProvider,
            sessionName: null,
            intent,
            phase: "provider_fallback",
            level: "warn",
            message: `Falling back from ${candidateProvider} to ${nextProvider} after ${reason}`,
            metadata: {
              failedProvider: candidateProvider,
              fallbackProvider: nextProvider,
              reason,
              failedOutboxPath: attemptOutboxPath,
              attempt: attemptIndex + 2,
            },
          });
          outbox = null;
          continue;
        }

        throw attemptError;
      }
    }

    if (!activeSession || !outbox) {
      throw new Error("no_ai_cli_session_available");
    }

    const fallbackUsed = providerAttempts.length > 1;
    await recordHarnessRun({
      id: runId,
      provider: activeSession.provider,
      sessionName: activeSession.sessionName,
      intent,
      status: outbox.ready === true ? "ready" : "blocked",
      ready: outbox.ready === true,
      riskLevel: outbox.riskLevel ?? null,
      contextPath: activeContextPath,
      outboxPath: activeOutboxPath,
      metadata: {
        summary: outbox.summary,
        checksExpected: outbox.checksExpected ?? [],
        fallbackUsed,
        providerAttempts,
      },
    });

    if (outbox.ready !== true) {
      rememberReview("blocked");
      clearActiveRun();
      await recordHarnessRun({
        id: runId,
        provider: activeSession.provider,
        sessionName: activeSession.sessionName,
        intent,
        status: "blocked",
        ready: false,
        riskLevel: outbox.riskLevel ?? null,
        contextPath: activeContextPath,
        outboxPath: activeOutboxPath,
        error: outbox.summary || "ready_false",
        metadata: { outbox, decisionCounts: decisionCounts(outbox), fallbackUsed, providerAttempts },
        finished: true,
      });
      await recordHarnessEvent({
        runId,
        provider: activeSession.provider,
        sessionName: activeSession.sessionName,
        intent,
        phase: "blocked",
        level: "warn",
        message: outbox.summary || "Agent returned ready=false",
        metadata: { outbox, decisionCounts: decisionCounts(outbox), fallbackUsed, providerAttempts },
      });
      console.log(JSON.stringify({ ok: true, status: "blocked", runId, provider: activeSession.provider, fallbackUsed }));
      return;
    }

    if (intent === "release_publish") {
      await recordHarnessEvent({
        runId,
        provider: activeSession.provider,
        sessionName: activeSession.sessionName,
        intent,
        phase: "apply_started",
        message: "Applying AI review decisions through app API",
        metadata: { decisionCounts: decisionCounts(outbox), dryRun, fallbackUsed },
      });
      const apply = await publishReleaseDecisions({ provider: activeSession.provider, outbox });
      if (apply.needsReview > 0 || apply.skipped?.length > 0) throw new Error("automatic_review_not_terminal:" + JSON.stringify({ needsReview: apply.needsReview, skipped: apply.skipped }));
      rememberReview("published");
      checks = [{ name: "ai_review_apply", ok: true, response: apply }];
      await recordHarnessEvent({
        runId,
        provider: activeSession.provider,
        sessionName: activeSession.sessionName,
        intent,
        phase: "apply_completed",
        message: "AI review apply completed",
        metadata: { apply, dryRun, fallbackUsed },
      });

      const approvedCandidateIds = (Array.isArray(outbox.decisions) ? outbox.decisions : [])
        .filter((d) => d.action === "approve")
        .map((d) => d.candidateId);

      let postPublishVerification;
      if (!dryRun && verifyPublishEnabled && apply.approved > 0 && approvedCandidateIds.length > 0) {
        const resolvedPublicOrigin = resolvePublicOrigin({ explicitUrl: explicitPublicOriginUrl });
        await recordHarnessEvent({
          runId,
          provider: activeSession.provider,
          sessionName: activeSession.sessionName,
          intent,
          phase: "post_publish_verify_started",
          message: `Verifying ${approvedCandidateIds.length} newly published release(s) across DB, :3000, :${resolvedPublicOrigin.port}, and public site`,
          metadata: {
            approvedCandidateIds,
            localBaseUrl: baseUrl,
            publicOriginUrl: resolvedPublicOrigin.url,
            publicOriginPort: resolvedPublicOrigin.port,
            publicOriginSource: resolvedPublicOrigin.source,
            publicUrl,
          },
        });

        postPublishVerification = await verifyPublishedReleases({
          approvedCandidateIds,
          localBaseUrl: baseUrl,
          publicOriginUrl: explicitPublicOriginUrl,
          publicUrl,
        });

        writeJsonFile(lastPublishVerifyPath, {
          runId,
          provider: activeSession.provider,
          fallbackUsed,
          ...postPublishVerification,
        });
        checks.push(...postPublishVerification.checks);

        await recordHarnessEvent({
          runId,
          provider: activeSession.provider,
          sessionName: activeSession.sessionName,
          intent,
          phase: postPublishVerification.ok ? "post_publish_verify_passed" : "post_publish_verify_failed",
          level: postPublishVerification.ok ? "info" : "error",
          message: postPublishVerification.ok
            ? `Verified ${postPublishVerification.publishedReleases.length} published release(s) on DB, :3000, :${resolvedPublicOrigin.port}, and ${publicUrl}`
            : `Post-publish verification failed: ${postPublishVerification.failedChecks.join(", ")}`,
          metadata: { postPublishVerification },
        });

        if (!postPublishVerification.ok) {
          const verifyErrorMessage = `post_publish_verification_failed:${postPublishVerification.failedChecks.join(",")}`;
          await recordHarnessRun({
            id: runId,
            provider: activeSession.provider,
            sessionName: activeSession.sessionName,
            intent,
            status: "publish_verification_failed",
            ready: true,
            riskLevel: outbox.riskLevel,
            contextPath: activeContextPath,
            outboxPath: activeOutboxPath,
            checks,
            error: verifyErrorMessage,
            metadata: {
              apply,
              decisionCounts: decisionCounts(outbox),
              fallbackUsed,
              providerAttempts,
              postPublishVerification,
            },
            finished: true,
          });
          clearActiveRun();
          console.log(JSON.stringify({
            ok: false,
            status: "publish_verification_failed",
            runId,
            provider: activeSession.provider,
            fallbackUsed,
            apply,
            postPublishVerification,
          }));
          const verifyError = new Error(verifyErrorMessage);
          verifyError.alreadyRecorded = true;
          throw verifyError;
        }
      } else {
        postPublishVerification = {
          ok: true,
          skipped: true,
          reason: dryRun ? "dry_run" : !verifyPublishEnabled ? "disabled" : "no_approved_releases",
        };
        checks.push({ name: "post_publish_verify", ...postPublishVerification });
      }

      await recordHarnessRun({
        id: runId,
        provider: activeSession.provider,
        sessionName: activeSession.sessionName,
        intent,
        status: dryRun ? "dry_run" : "published",
        ready: true,
        riskLevel: outbox.riskLevel,
        contextPath: activeContextPath,
        outboxPath: activeOutboxPath,
        checks,
        metadata: {
          apply,
          decisionCounts: decisionCounts(outbox),
          fallbackUsed,
          providerAttempts,
          postPublishVerification,
        },
        finished: true,
      });
      await recordHarnessEvent({
        runId,
        provider: activeSession.provider,
        sessionName: activeSession.sessionName,
        intent,
        phase: dryRun ? "dry_run_completed" : "published",
        message: dryRun ? "Dry run completed" : "Harness published release decisions",
        metadata: { apply, decisionCounts: decisionCounts(outbox), fallbackUsed, postPublishVerification },
      });
      clearActiveRun();
      console.log(JSON.stringify({
        ok: true,
        status: dryRun ? "dry_run" : "published",
        runId,
        provider: activeSession.provider,
        fallbackUsed,
        apply,
        postPublishVerification,
      }));
      return;
    }

    checks = await executeDeployGates({ runId, provider: activeSession.provider, sessionName: activeSession.sessionName, intent });
    await recordHarnessRun({
      id: runId,
      provider: activeSession.provider,
      sessionName: activeSession.sessionName,
      intent,
      status: dryRun ? "dry_run" : "deployed",
      ready: true,
      riskLevel: outbox.riskLevel,
      contextPath: activeContextPath,
      outboxPath: activeOutboxPath,
      checks,
      metadata: { summary: outbox.summary, decisionCounts: decisionCounts(outbox), fallbackUsed, providerAttempts },
      finished: true,
    });
    await recordHarnessEvent({
      runId,
      provider: activeSession.provider,
      sessionName: activeSession.sessionName,
      intent,
      phase: dryRun ? "dry_run_completed" : "deployed",
      message: dryRun ? "Deploy dry run completed" : "Harness deploy gates completed",
      metadata: { checks, fallbackUsed },
    });
    clearActiveRun();
    console.log(JSON.stringify({ ok: true, status: dryRun ? "dry_run" : "deployed", runId, provider: activeSession.provider, fallbackUsed }));
  } catch (error) {
    if (error?.alreadyRecorded) {
      throw error;
    }
    rememberReview("failed");
    clearActiveRun();
    checks = error?.checks ?? checks;
    const failedProvider = activeSession?.provider || providerOrder[0] || "unknown";
    const failedSessionName = activeSession?.sessionName ?? null;
    await recordHarnessRun({
      id: runId,
      provider: failedProvider,
      sessionName: failedSessionName,
      intent,
      status: "failed",
      ready: false,
      riskLevel: outbox?.riskLevel ?? null,
      contextPath: activeContextPath,
      outboxPath: activeOutboxPath,
      checks,
      error: error instanceof Error ? error.message : String(error),
      metadata: {
        outbox: outbox ?? null,
        decisionCounts: decisionCounts(outbox),
        fallbackUsed: providerAttempts.length > 1,
        providerAttempts,
      },
      finished: true,
    });
    await recordHarnessEvent({
      runId,
      provider: failedProvider,
      sessionName: failedSessionName,
      intent,
      phase: "failed",
      level: "error",
      message: error instanceof Error ? error.message : String(error),
      metadata: {
        checks,
        outbox: outbox ?? null,
        decisionCounts: decisionCounts(outbox),
        providerAttempts,
      },
    });
    throw error;
  }
}

main().catch((error) => {
  console.error(`ai-harness: ${error instanceof Error ? error.stack || error.message : String(error)}`);
  process.exit(1);
});
