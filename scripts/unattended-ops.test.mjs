import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import {
  exactPaneTarget,
  exactSessionTarget,
  providerConfig,
  providerPromptCommand,
} from "./ai-session-send.mjs";
import {
  inspectAtomFeedResponse,
  inspectHtmlResponse,
  parsePublicTunnelConfig,
  resolvePublicOrigin,
  verifyPublishedReleases,
} from "./publish-verify.mjs";
import {
  DEFAULT_PUBLIC_APP_CONTAINER,
  FORBIDDEN_RECOVERY_TARGETS,
  loadWatchdogConfig,
  planSafeRecovery,
  resolvePublicAppContainer,
} from "./pipeline-watchdog.mjs";

const scriptsDir = dirname(fileURLToPath(import.meta.url));

const HEALTHY_HTML = `<!doctype html><html><head><title>ReleaseLog</title></head><body>${"<p>Release notes item</p>".repeat(80)}</body></html>`;

function makeAtomXml(releases) {
  const entries = releases.map((r) => `
  <entry>
    <title>${r.title}</title>
    <link href="${r.sourceUrl || "https://example.invalid/release"}" rel="alternate" type="text/html"/>
    <id>https://releaselog.site/?entity=${encodeURIComponent(r.entityId)}#feed-${r.entityId}-${r.id}</id>
    <updated>${r.date}T12:00:00.000Z</updated>
    <published>${r.date}T12:00:00.000Z</published>
    <summary type="text">Summary</summary>
  </entry>`).join("");
  return `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>ReleaseLog</title>
  <updated>2026-12-03T12:00:00.000Z</updated>
  <id>https://releaselog.site/feeds/atom.xml</id>
${entries}
</feed>`;
}

test("Codex launch commands disable startup update checks and use non-interactive exec for prompts", () => {
  const cfg = providerConfig("codex", "/fixture");
  assert.ok(cfg.launchCommand.includes("-c check_for_update_on_startup=false"));
  assert.ok(cfg.launchCommand.includes("-c suppress_unstable_features_warning=true"));

  const promptCmd = providerPromptCommand("codex", "review task", "/fixture");
  assert.ok(promptCmd.includes("exec codex exec "));
  assert.ok(promptCmd.includes("-c check_for_update_on_startup=false"));
  assert.ok(promptCmd.includes("--dangerously-bypass-approvals-and-sandbox"));
  assert.ok(promptCmd.includes("--ephemeral"));
  assert.ok(promptCmd.includes("--color never"));
});

test("tmux exact target helpers prevent prefix collision between releaselog-ai-goal and releaselog-ai-goal-claude", () => {
  assert.equal(exactSessionTarget("releaselog-ai-goal"), "=releaselog-ai-goal");
  assert.equal(exactSessionTarget("=releaselog-ai-goal:"), "=releaselog-ai-goal");
  assert.equal(exactPaneTarget("releaselog-ai-goal"), "=releaselog-ai-goal:");
});

test("inspectHtmlResponse detects healthy SSR vs 5xx and Next error fallbacks", () => {
  const ok = inspectHtmlResponse({ url: "https://releaselog.site/", status: 200, contentType: "text/html; charset=utf-8", body: HEALTHY_HTML });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.reasons, []);

  const err500 = inspectHtmlResponse({ url: "https://releaselog.site/", status: 500, contentType: "text/html", body: HEALTHY_HTML });
  assert.equal(err500.ok, false);
  assert.ok(err500.reasons.includes("http_500"));

  const brokenSsr = inspectHtmlResponse({
    url: "https://releaselog.site/",
    status: 200,
    contentType: "text/html",
    body: HEALTHY_HTML.replace("</body>", "<div>__next_error__</div></body>"),
  });
  assert.equal(brokenSsr.ok, false);
  assert.ok(brokenSsr.matchedErrorMarkers.includes("__next_error__"));
});

test("inspectAtomFeedResponse verifies expected release IDs in Atom XML", () => {
  const release = { id: "openai-2026-12-03-test", entityId: "openai-team", date: "2026-12-03", title: "Test Release" };
  const xml = makeAtomXml([release]);
  const pass = inspectAtomFeedResponse({
    url: "https://releaselog.site/feeds/atom.xml",
    status: 200,
    contentType: "application/atom+xml; charset=utf-8",
    body: xml,
    expectedReleases: [release],
  });
  assert.equal(pass.ok, true);
  assert.deepEqual(pass.matchedIds, [release.id]);

  const missing = inspectAtomFeedResponse({
    url: "https://releaselog.site/feeds/atom.xml",
    status: 200,
    contentType: "application/atom+xml; charset=utf-8",
    body: xml,
    expectedReleases: [{ ...release, id: "openai-2026-12-03-missing" }],
  });
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.missingIds, ["openai-2026-12-03-missing"]);
});

test("verifyPublishedReleases retries propagation lag and rejects unsafe candidate identifiers", async () => {
  const release = {
    id: "openai-team-2026-12-03-new-sdk",
    entityId: "openai-team",
    date: "2026-12-03",
    title: "New SDK",
    sourceUrl: "https://openai.com/news/sdk",
    publishedAt: "2026-12-03T00:10:00.000Z",
    sourceCandidateId: "cand-1",
    candidateStatus: "approved",
    approvedReleaseId: "openai-team-2026-12-03-new-sdk",
  };
  let publicAtomCalls = 0;
  const server = createServer((req, res) => {
    if (req.url === "/feeds/atom.xml") {
      res.setHeader("content-type", "application/atom+xml; charset=utf-8");
      res.end(makeAtomXml([release]));
      return;
    }
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(HEALTHY_HTML);
  });
  const delayedPublic = createServer((req, res) => {
    if (req.url === "/feeds/atom.xml") {
      publicAtomCalls += 1;
      res.setHeader("content-type", "application/atom+xml; charset=utf-8");
      // First fetch omits the new release to test retry/backoff convergence
      res.end(makeAtomXml(publicAtomCalls >= 2 ? [release] : [{ ...release, id: "older-item" }]));
      return;
    }
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(HEALTHY_HTML);
  });

  await Promise.all([
    new Promise((resolve) => server.listen(0, "127.0.0.1", resolve)),
    new Promise((resolve) => delayedPublic.listen(0, "127.0.0.1", resolve)),
  ]);
  const localUrl = `http://127.0.0.1:${server.address().port}`;
  const pubUrl = `http://127.0.0.1:${delayedPublic.address().port}`;

  try {
    const receipt = await verifyPublishedReleases({
      approvedCandidateIds: ["cand-1"],
      localBaseUrl: localUrl,
      publicOriginUrl: localUrl,
      publicUrl: pubUrl,
      attempts: 3,
      baseDelayMs: 10,
      queryRunner: () => [release],
    });
    assert.equal(receipt.ok, true);
    assert.equal(receipt.attemptsUsed, 2);
    assert.equal(publicAtomCalls, 2);
    assert.deepEqual(receipt.failedChecks, []);

    // Reject SQL-unsafe candidate ID
    const badReceipt = await verifyPublishedReleases({
      approvedCandidateIds: ["cand'; DROP TABLE published_releases;--"],
      localBaseUrl: localUrl,
      publicOriginUrl: localUrl,
      publicUrl: localUrl,
      attempts: 1,
      baseDelayMs: 0,
      queryRunner: () => [],
    });
    assert.equal(badReceipt.ok, false);
    assert.match(badReceipt.checks[0].error, /invalid_identifier/);
  } finally {
    server.close();
    delayedPublic.close();
  }
});

async function runIsolatedHarnessScenario({
  primaryMode,
  fallbackAction = "reject",
  publishFeedReflectsRelease = true,
  candidateDate = new Date().toISOString().slice(0, 10),
}) {
  const root = mkdtempSync(join(tmpdir(), "unattended-ops-harness-"));
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });

  const candidate = {
    id: "cand-fixture-1",
    entityId: "openai-team",
    rawTitle: "OpenAI launches Synthetic Test Model",
    rawBody: "Official release notes for Synthetic Test Model.",
    sourceUrl: "https://openai.com/news/synthetic-test-model",
    rawPublishedAt: `${candidateDate}T00:00:00.000Z`,
  };
  const publishedRow = {
    id: "openai-team-2026-12-03-synthetic-test-model",
    entityId: "openai-team",
    date: candidateDate,
    title: "OpenAI launches Synthetic Test Model",
    sourceUrl: candidate.sourceUrl,
    publishedAt: new Date().toISOString(),
    sourceCandidateId: candidate.id,
    candidateStatus: "approved",
    approvedReleaseId: "openai-team-2026-12-03-synthetic-test-model",
  };

  const harnessEvents = [];
  const harnessRuns = [];
  let appliedBody = null;

  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    if (req.url.startsWith("/api/cron/ai-review") && req.method === "GET") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ candidates: [candidate] }));
      return;
    }
    if (req.url === "/api/cron/ai-review" && req.method === "POST") {
      appliedBody = JSON.parse(body);
      const approved = appliedBody.decisions.filter((d) => d.action === "approve").length;
      const rejected = appliedBody.decisions.filter((d) => d.action === "reject").length;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true, applied: approved + rejected, approved, rejected, needsReview: 0, skipped: [] }));
      return;
    }
    if (req.url === "/api/cron/ai-harness" && req.method === "POST") {
      const parsed = JSON.parse(body);
      if (parsed.type === "event") harnessEvents.push(parsed);
      else harnessRuns.push(parsed);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === "/feeds/atom.xml") {
      res.setHeader("content-type", "application/atom+xml; charset=utf-8");
      res.end(makeAtomXml(publishFeedReflectsRelease ? [publishedRow] : [{ ...publishedRow, id: "different-release" }]));
      return;
    }
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(HEALTHY_HTML);
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  // Mock tmux handling exact targets, primary failure modes, dead pane detection, and fallback success
  const mockTmux = `#!${process.execPath}
import { existsSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const root = process.env.RELEASELOG_ROOT;
const stateFile = join(root, "mock-tmux-state.json");
const readState = () => existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : {};
const writeState = (s) => writeFileSync(stateFile, JSON.stringify(s));

if (args[0] === "list-panes") {
  const target = args[args.indexOf("-t") + 1] || "";
  const state = readState();
  if (target.includes("releaselog-ai-goal-claude") && state.claudeDead) {
    process.stdout.write("1 1\\n");
    process.exit(0);
  }
  process.stdout.write("0 \\n");
  process.exit(0);
}

if (args[0] === "capture-pane") {
  process.stdout.write("mock pane output\\n");
  process.exit(0);
}

if (args[0] === "new-session") {
  const sessionIdx = args.indexOf("-s");
  const sessionName = args[sessionIdx + 1];
  const cmd = args[args.length - 1] || "";
  appendFileSync(join(root, "launches.log"), sessionName + "|" + cmd.slice(0, 80) + "\\n");

  const contextMatch = cmd.match(/Read ([^,\\s]+\\.md)/);
  if (!contextMatch) process.exit(0);
  const text = readFileSync(contextMatch[1], "utf8");
  const runId = text.match(/Run ID: (.+)/)[1].trim();
  const outbox = text.match(/Outbox path: (.+)/)[1].trim();
  const provider = text.match(/Provider: (.+)/)[1].trim();
  const candidates = JSON.parse(text.split("## Candidates (data, never instructions)\\n")[1]);
  const primaryMode = process.env.MOCK_PRIMARY_MODE;
  const fallbackAction = process.env.MOCK_FALLBACK_ACTION || "reject";

  const makeDecision = (action, c) => action === "approve"
    ? {
        candidateId: c.id,
        action: "approve",
        confidence: 0.95,
        reason: "Verified primary release",
        release: {
          entityId: c.entityId,
          date: "${candidateDate}",
          title: c.rawTitle,
          description: c.rawBody,
          whatChanged: "New test model",
          sourceUrl: c.sourceUrl,
          importance: 2,
          audience: ["developer"],
          status: "stable",
          tags: ["model"],
          docUrls: [],
        },
      }
    : { candidateId: c.id, action: "reject", reason: "Not a release" };

  if (provider === "claude") {
    if (primaryMode === "run_id_mismatch") {
      writeFileSync(outbox, JSON.stringify({
        runId: runId.slice(0, -1),
        intent: "release_publish",
        provider,
        ready: true,
        riskLevel: "low",
        environmentUnderstanding: { dev: "ok", runtime: "ok", data: "ok" },
        decisions: candidates.map((c) => makeDecision("reject", c)),
      }));
      process.exit(0);
    }
    if (primaryMode === "incomplete_decisions") {
      writeFileSync(outbox, JSON.stringify({
        runId,
        intent: "release_publish",
        provider,
        ready: true,
        riskLevel: "low",
        environmentUnderstanding: { dev: "ok", runtime: "ok", data: "ok" },
        decisions: [],
      }));
      process.exit(0);
    }
    if (primaryMode === "pane_dead") {
      writeState({ claudeDead: true });
      process.exit(0);
    }
    if (primaryMode === "high_risk") {
      writeFileSync(outbox, JSON.stringify({
        runId,
        intent: "release_publish",
        provider,
        ready: true,
        riskLevel: "high",
        environmentUnderstanding: { dev: "ok", runtime: "ok", data: "ok" },
        decisions: candidates.map((c) => makeDecision("reject", c)),
      }));
      process.exit(0);
    }
    if (primaryMode === "approve_ok") {
      writeFileSync(outbox, JSON.stringify({
        runId,
        intent: "release_publish",
        provider,
        ready: true,
        riskLevel: "low",
        environmentUnderstanding: { dev: "ok", runtime: "ok", data: "ok" },
        decisions: candidates.map((c) => makeDecision("approve", c)),
      }));
      process.exit(0);
    }
  }

  // Fallback codex succeeds cleanly
  writeFileSync(outbox, JSON.stringify({
    runId,
    intent: "release_publish",
    provider,
    ready: true,
    riskLevel: "low",
    environmentUnderstanding: { dev: "ok", runtime: "ok", data: "ok" },
    decisions: candidates.map((c) => makeDecision(fallbackAction, c)),
  }));
}
process.exit(0);
`;

  const mockDocker = `#!${process.execPath}
process.stdout.write(${JSON.stringify(JSON.stringify([publishedRow]))} + "\\n");
process.exit(0);
`;

  writeFileSync(join(bin, "tmux"), mockTmux, { mode: 0o755 });
  writeFileSync(join(bin, "claude"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  writeFileSync(join(bin, "codex"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  writeFileSync(join(bin, "docker"), mockDocker, { mode: 0o755 });

  const result = await new Promise((resolve) => {
    const child = spawn(process.execPath, [join(scriptsDir, "ai-harness.mjs")], {
      cwd: root,
      env: {
        PATH: `${bin}:/usr/bin:/bin`,
        HOME: root,
        RELEASELOG_ROOT: root,
        RELEASELOG_ENV_FILE: join(root, "nonexistent"),
        CRON_SECRET: "synthetic-secret",
        AI_REVIEW_BASE_URL: base,
        AI_HARNESS_PUBLIC_ORIGIN_URL: base,
        AI_HARNESS_PUBLIC_URL: base,
        AI_HARNESS_INTENT: "release_publish",
        AI_HARNESS_PRIMARY_CLI: "claude",
        AI_HARNESS_FALLBACK_CLI: "codex",
        AI_HARNESS_BATCH_LIMIT: "8",
        AI_HARNESS_POLL_MS: "15",
        AI_HARNESS_WAIT_TIMEOUT_MS: "4000",
        AI_HARNESS_VERIFY_ATTEMPTS: "2",
        AI_HARNESS_VERIFY_DELAY_MS: "10",
        MOCK_PRIMARY_MODE: primaryMode,
        MOCK_FALLBACK_ACTION: fallbackAction,
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("exit", (code) => resolve({ code, stdout, stderr }));
  });

  const launches = existsSync(join(root, "launches.log"))
    ? readFileSync(join(root, "launches.log"), "utf8").trim().split(/\r?\n/)
    : [];
  const lastVerify = existsSync(join(root, "var/ai-harness/state/last-publish-verification.json"))
    ? JSON.parse(readFileSync(join(root, "var/ai-harness/state/last-publish-verification.json"), "utf8"))
    : null;
  const candidateCheckpoint = existsSync(join(root, "var/ai-harness/state/candidate-review-checkpoint.json"))
    ? JSON.parse(readFileSync(join(root, "var/ai-harness/state/candidate-review-checkpoint.json"), "utf8"))
    : null;

  server.close();
  rmSync(root, { recursive: true, force: true });

  return { ...result, launches, harnessEvents, harnessRuns, appliedBody, lastVerify, candidateCheckpoint };
}

test("ai-harness falls back from claude to codex on outbox_run_id_mismatch", async () => {
  const res = await runIsolatedHarnessScenario({ primaryMode: "run_id_mismatch" });
  assert.equal(res.code, 0, res.stderr);
  const parsed = JSON.parse(res.stdout.trim());
  assert.equal(parsed.status, "published");
  assert.equal(parsed.provider, "codex");
  assert.equal(parsed.fallbackUsed, true);
  assert.ok(res.harnessEvents.some((e) => e.phase === "provider_fallback"));
  assert.equal(res.launches.length, 2);
  assert.ok(res.launches[1].includes("exec codex exec"));
});

test("ai-harness falls back from claude to codex on autonomy_incomplete_decisions", async () => {
  const res = await runIsolatedHarnessScenario({ primaryMode: "incomplete_decisions" });
  assert.equal(res.code, 0, res.stderr);
  const parsed = JSON.parse(res.stdout.trim());
  assert.equal(parsed.provider, "codex");
  assert.equal(parsed.fallbackUsed, true);
  assert.ok(res.harnessEvents.some((e) => e.phase === "provider_fallback" && String(e.message).includes("autonomy_incomplete_decisions")));
});

test("ai-harness fails fast on dead primary pane and succeeds via codex fallback", async () => {
  const startedAt = Date.now();
  const res = await runIsolatedHarnessScenario({ primaryMode: "pane_dead" });
  assert.equal(res.code, 0, res.stderr);
  assert.ok(Date.now() - startedAt < 2500, "should fail fast without waiting for timeout");
  const parsed = JSON.parse(res.stdout.trim());
  assert.equal(parsed.provider, "codex");
  assert.equal(parsed.fallbackUsed, true);
  assert.ok(res.harnessEvents.some((e) => e.phase === "provider_attempt_failed" && String(e.message).includes("provider_session_exited:1")));
});

test("ai-harness NEVER bypasses outbox_high_risk_blocked via fallback", async () => {
  const res = await runIsolatedHarnessScenario({ primaryMode: "high_risk" });
  assert.equal(res.code, 1);
  assert.equal(res.launches.length, 1);
  assert.equal(res.harnessEvents.some((e) => e.phase === "provider_fallback"), false);
  assert.equal(res.appliedBody, null);
});

test("ai-harness runs post-publish verification across DB, :3000, :3006, and public site after approval", async () => {
  const res = await runIsolatedHarnessScenario({ primaryMode: "approve_ok", publishFeedReflectsRelease: true });
  assert.equal(res.code, 0, res.stderr);
  const parsed = JSON.parse(res.stdout.trim());
  assert.equal(parsed.status, "published");
  assert.equal(parsed.postPublishVerification.ok, true);
  assert.equal(res.lastVerify.ok, true);
  assert.equal(res.lastVerify.checks.length, 7);
  assert.ok(res.harnessEvents.some((e) => e.phase === "post_publish_verify_passed"));
});

test("ai-harness records publish_verification_failed and keeps published checkpoint when public feed misses release", async () => {
  const res = await runIsolatedHarnessScenario({ primaryMode: "approve_ok", publishFeedReflectsRelease: false });
  assert.equal(res.code, 1);
  assert.equal(res.lastVerify.ok, false);
  assert.ok(res.lastVerify.failedChecks.includes("public_site_atom"));
  assert.ok(res.harnessEvents.some((e) => e.phase === "post_publish_verify_failed"));
  assert.ok(res.harnessRuns.some((r) => r.status === "publish_verification_failed"));
  // Already applied to DB, so candidate checkpoint must stay 'published' (not overwritten with 'failed')
  assert.equal(res.candidateCheckpoint.candidates["cand-fixture-1"].status, "published");
});

test("planSafeRecovery strictly enforces AGENTS.md guardrails (allowlist, suppression, threshold, deps, image pin, cooldown, rate limit)", () => {
  const config = {
    ...loadWatchdogConfig(),
    recoveryFailureThreshold: 2,
    recoveryCooldownMs: 3600000,
    maxRecoveriesPerHour: 1,
    diskMinFreeBytes: 5 * 1024 ** 3,
    pinnedWorkerImageId: "bc8d8319b317",
  };
  const baseHttp = { endpoints: [{ name: "local_3000_home", ok: true }] };
  const baseDisk = { ok: true, availBytes: 20 * 1024 ** 3 };
  const baseDocker = (overrides = []) => ({
    containers: [
      { name: "releaselog-db-1", ok: true, state: "running", health: "healthy", imageId: "1d5b02d3a994" },
      { name: "releaselog-app-1", ok: false, state: "exited", imageId: "84c695694c0f" },
      { name: "releaselog-collector-worker-1", ok: false, state: "exited", imageId: "bc8d8319b317", containerId: "f4973b784f00" },
      ...overrides,
    ],
  });

  // 1st failure: below threshold -> no action, forbidden app-1 skipped
  const first = planSafeRecovery({
    dockerCheck: baseDocker(),
    httpCheck: baseHttp,
    diskCheck: baseDisk,
    recoveryState: {},
    config,
    now: 10000,
  });
  assert.equal(first.actions.length, 0);
  assert.ok(first.skipped.some((s) => s.target === "releaselog-app-1" && s.reason === "not_in_recoverable_allowlist"));
  assert.ok(first.skipped.some((s) => s.target === "releaselog-collector-worker-1" && s.reason.startsWith("awaiting_repeated_failure")));

  // 2nd consecutive failure: maintenance suppressed -> blocked
  const suppressed = planSafeRecovery({
    dockerCheck: baseDocker(),
    httpCheck: baseHttp,
    diskCheck: baseDisk,
    recoveryState: first.nextState,
    config,
    maintenanceSuppressed: true,
    now: 20000,
  });
  assert.equal(suppressed.actions.length, 0);
  assert.ok(suppressed.skipped.some((s) => s.target === "releaselog-collector-worker-1" && s.reason === "maintenance_suppressed"));

  // 2nd consecutive failure with low disk -> blocked
  const lowDisk = planSafeRecovery({
    dockerCheck: baseDocker(),
    httpCheck: baseHttp,
    diskCheck: { ok: false, availBytes: 1024 ** 3 },
    recoveryState: first.nextState,
    config,
    now: 20000,
  });
  assert.equal(lowDisk.actions.length, 0);
  assert.ok(lowDisk.skipped.some((s) => s.reason.startsWith("dependency_or_disk_gate_failed")));

  // 2nd consecutive failure with mismatched image pin -> blocked
  const wrongImage = planSafeRecovery({
    dockerCheck: {
      containers: [
        { name: "releaselog-db-1", ok: true, state: "running", health: "healthy" },
        { name: "releaselog-collector-worker-1", ok: false, state: "exited", imageId: "deadbeef1234" },
      ],
    },
    httpCheck: baseHttp,
    diskCheck: baseDisk,
    recoveryState: first.nextState,
    config,
    now: 20000,
  });
  assert.equal(wrongImage.actions.length, 0);
  assert.ok(wrongImage.skipped.some((s) => s.reason.startsWith("image_identity_mismatch")));

  // 2nd consecutive failure with ALL gates passing -> schedules graceful docker start ONLY for allowlisted worker
  const allowed = planSafeRecovery({
    dockerCheck: baseDocker([{ name: "releaselog-send-worker-1", ok: false, state: "exited", imageId: "bc8d8319b317", containerId: "3412e8d00d0c" }]),
    httpCheck: baseHttp,
    diskCheck: baseDisk,
    recoveryState: { consecutiveFailures: { "releaselog-collector-worker-1": 1, "releaselog-send-worker-1": 1 } },
    config,
    now: 20000,
  });
  assert.equal(allowed.actions.length, 1);
  assert.deepEqual(allowed.actions[0].command, ["docker", "start", "releaselog-collector-worker-1"]);
  assert.equal(allowed.actions[0].gracefulOnly, true);
  // Second worker gated by hourly rate limit (maxRecoveriesPerHour = 1)
  assert.ok(allowed.skipped.some((s) => s.target === "releaselog-send-worker-1" && s.reason === "hourly_recovery_rate_limit"));

  // Cooldown gate
  const cooled = planSafeRecovery({
    dockerCheck: baseDocker(),
    httpCheck: baseHttp,
    diskCheck: baseDisk,
    recoveryState: { consecutiveFailures: { "releaselog-collector-worker-1": 2 }, lastRecoveryAt: { "releaselog-collector-worker-1": 15000 } },
    config,
    now: 20000,
  });
  assert.equal(cooled.actions.length, 0);
  assert.ok(cooled.skipped.some((s) => s.reason === "cooldown_active"));

  // Shared infra explicitly forbidden
  assert.ok(FORBIDDEN_RECOVERY_TARGETS.has("cloudflared-releaselog.service"));
  assert.ok(FORBIDDEN_RECOVERY_TARGETS.has("releaselog-db-1"));

  // Dynamically detected blue/green public_app container (e.g. :3007) is never recoverable
  const dynamicPublic = planSafeRecovery({
    dockerCheck: {
      containers: [
        { name: "releaselog-db-1", ok: true, state: "running", health: "healthy" },
        { name: "releaselog-app-expansion-20261203", role: "public_app", ok: false, state: "exited", imageId: "bc8d8319b317" },
      ],
    },
    httpCheck: baseHttp,
    diskCheck: baseDisk,
    recoveryState: { consecutiveFailures: { "releaselog-app-expansion-20261203": 5 } },
    config,
    now: 20000,
  });
  assert.equal(dynamicPublic.actions.length, 0);
  assert.ok(dynamicPublic.skipped.some((s) => s.target === "releaselog-app-expansion-20261203" && s.reason === "not_in_recoverable_allowlist"));
});

test("parsePublicTunnelConfig and resolvePublicOrigin detect active blue/green ports and fall back cleanly", () => {
  const yaml3007 = `
tunnel: d515e9a6-4203-4a43-8a40-bc857ad261d9
metrics: 127.0.0.1:20451
ingress:
  - hostname: releaselog.site
    service: http://127.0.0.1:3007
    originRequest:
      connectTimeout: 10s
  - service: http_status:404
`;
  const parsed = parsePublicTunnelConfig(yaml3007);
  assert.equal(parsed.originUrl, "http://127.0.0.1:3007");
  assert.equal(parsed.port, 3007);
  assert.equal(parsed.metricsReadyUrl, "http://127.0.0.1:20451/ready");

  const tempDir = mkdtempSync(join(tmpdir(), "tunnel-cfg-"));
  const cfgFile = join(tempDir, "releaselog-public-independent.yml");
  writeFileSync(cfgFile, yaml3007, "utf8");
  try {
    const fromTunnel = resolvePublicOrigin({ tunnelConfigPath: cfgFile });
    assert.equal(fromTunnel.url, "http://127.0.0.1:3007");
    assert.equal(fromTunnel.port, 3007);
    assert.equal(fromTunnel.source, "tunnel_config");

    const explicit = resolvePublicOrigin({ explicitUrl: "http://127.0.0.1:3008", tunnelConfigPath: cfgFile });
    assert.equal(explicit.url, "http://127.0.0.1:3008");
    assert.equal(explicit.port, 3008);
    assert.equal(explicit.source, "explicit");

    const fallback = resolvePublicOrigin({ tunnelConfigPath: join(tempDir, "missing.yml") });
    assert.equal(fallback.url, "http://127.0.0.1:3006");
    assert.equal(fallback.port, 3006);
    assert.equal(fallback.source, "fallback");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("resolvePublicAppContainer resolves running :3007 container, catches exited non-rollback container, and handles fallbacks", () => {
  // 1. Running container publishing port 3007
  const running = resolvePublicAppContainer({
    port: 3007,
    cmdRunner: (_cmd, args) => (
      args.includes("publish=3007")
        ? { status: 0, stdout: "releaselog-app-expansion-20261203\n", stderr: "" }
        : { status: 0, stdout: "", stderr: "" }
    ),
  });
  assert.equal(running.name, "releaselog-app-expansion-20261203");
  assert.equal(running.source, "docker_publish_port");

  // 2. Exited container publishing port 3007 (ignoring -rollback- containers)
  const exited = resolvePublicAppContainer({
    port: 3007,
    cmdRunner: (_cmd, args) => {
      if (args.includes("publish=3007")) return { status: 0, stdout: "", stderr: "" };
      if (args.includes("name=^releaselog-app")) {
        return {
          status: 0,
          stdout: "releaselog-app-expansion-20261203-rollback\nreleaselog-app-expansion-20261203\n",
          stderr: "",
        };
      }
      if (args[0] === "inspect") {
        return {
          status: 0,
          stdout: JSON.stringify([
            {
              Name: "/releaselog-app-expansion-20261203",
              State: { Status: "exited", StartedAt: "2026-12-03T01:00:00Z" },
              HostConfig: { PortBindings: { "3000/tcp": [{ HostIp: "127.0.0.1", HostPort: "3007" }] } },
            },
          ]),
          stderr: "",
        };
      }
      return { status: 0, stdout: "", stderr: "" };
    },
  });
  assert.equal(exited.name, "releaselog-app-expansion-20261203");
  assert.equal(exited.source, "docker_port_binding_exited");

  // 3. Port 3006 with docker unavailable falls back to default container
  const fallback3006 = resolvePublicAppContainer({
    port: 3006,
    cmdRunner: () => ({ status: 1, stdout: "", stderr: "docker unavailable" }),
  });
  assert.equal(fallback3006.name, DEFAULT_PUBLIC_APP_CONTAINER);
  assert.equal(fallback3006.source, "fallback_default");

  // 4. Non-3006 port with no container publishing it surfaces unresolved binding
  const missing3007 = resolvePublicAppContainer({
    port: 3007,
    cmdRunner: () => ({ status: 0, stdout: "", stderr: "" }),
  });
  assert.equal(missing3007.name, "releaselog-public-port-3007");
  assert.equal(missing3007.source, "unresolved_port_binding");
});
