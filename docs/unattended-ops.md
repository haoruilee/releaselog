# Unattended Operations, Failover, Post-Publish Verification & Watchdog

Effective 2026-12-03. This document complements `RUNBOOK.md`, `docs/agent-harness.md`, and `docs/news-queue-operations.md` with the unattended reliability hardening added to ReleaseLog.

## 1. Codex Fallback & tmux Exact Targeting

### Root causes fixed
1. **Interactive Codex startup update prompt**: `releaselog-ai-goal-session.service` and `scripts/ai-session-send.mjs` previously launched interactive `codex` without disabling startup update checks, causing the fallback session (`releaselog-ai-goal`) to block indefinitely on the interactive `"Update available · 0.166.0 -> ..."` prompt.
2. **tmux prefix-matching bug**: `tmux has-session -t releaselog-ai-goal` and `tmux kill-session -t releaselog-ai-goal` without the `=` exact-match prefix could match `releaselog-ai-goal-claude` whenever `releaselog-ai-goal` did not exist.
3. **No runtime provider failover**: `scripts/ai-harness.mjs` previously checked only whether a tmux session existed in `chooseProvider()` and never failed over from `claude` to `codex` on runtime errors (`outbox_timeout`, `outbox_run_id_mismatch`, `autonomy_incomplete_decisions`, malformed JSON, or early CLI exit).

### Current behavior
- **Idle fallback session** (`deploy/releaselog-ai-goal-session.service`, installed at `/etc/systemd/system/releaselog-ai-goal-session.service`, and `providerConfig("codex")` in `scripts/ai-session-send.mjs`):
  - Uses exact tmux targets (`-t =releaselog-ai-goal` for session commands, `-t =releaselog-ai-goal:` for pane/window commands).
  - Launches Codex with `-c check_for_update_on_startup=false -c suppress_unstable_features_warning=true` so startup modals never appear.
- **Unattended Codex prompt execution** (`providerPromptCommand("codex", ...)`):
  - Defaults to non-interactive `codex exec -c check_for_update_on_startup=false -c suppress_unstable_features_warning=true -C <cwd> --dangerously-bypass-approvals-and-sandbox --ephemeral --color never <prompt>` inside tmux with `remain-on-exit on`.
  - Set `AI_HARNESS_CODEX_INTERACTIVE=1` only if you intentionally need interactive TUI mode for manual debugging.
- **Runtime provider failover** (`scripts/ai-harness.mjs`):
  - Evaluates ordered providers `[primary, fallback]` (`claude` -> `codex`).
  - Splits `AI_HARNESS_WAIT_TIMEOUT_MS` cleanly (`AI_HARNESS_PRIMARY_WAIT_TIMEOUT_MS`, default 60% for primary and remaining budget for fallback) so failover completes inside systemd's `TimeoutStartSec=50min`.
  - Fails fast if the provider tmux pane exits without writing an outbox (`provider_session_exited:<exitCode>`), retries transient partial-JSON writes up to 3 times, and kills timed-out primary sessions before starting fallback.
  - Fallback writes to isolated paths `var/ai-harness/context/<runId>.retry-1-<provider>.md` and `var/ai-harness/outbox/<runId>.retry-1-<provider>.json` so failed primary artifacts are preserved and late writes cannot collide.
  - Records `provider_attempt_failed` and `provider_fallback` events in `ai_harness_events` and `fallbackUsed` / `providerAttempts` in `ai_harness_runs.metadata`.
  - **Fail-closed safety invariant**: `outbox_high_risk_blocked` NEVER triggers fallback.

## 2. Automated Post-Publish Verification Gate

Implemented in `scripts/publish-verify.mjs` and wired directly into the `release_publish` path of `scripts/ai-harness.mjs`.

Whenever `ai-harness.mjs` applies one or more approved releases (non-dry-run):
1. **Dynamic public origin detection**: Reads `/root/.cloudflared/releaselog-public-independent.yml` (overridable via `RELEASELOG_PUBLIC_TUNNEL_CONFIG` or `AI_HARNESS_PUBLIC_ORIGIN_URL`) to discover the active blue/green loopback port for `releaselog.site` (e.g. `:3006` or `:3007`, falling back to `http://127.0.0.1:3006`).
2. **Database check (`db_published_releases`)**: Read-only repeatable-read SQL query confirms every approved candidate ID has a matching row in `published_releases` with `release_candidates.status = 'approved'` and `approved_release_id = published_releases.id`.
3. **Feed reflection (`local_3000_atom`, `public_origin_atom`, `public_site_atom`)**: Fetches `/feeds/atom.xml` from `http://127.0.0.1:3000`, the active public origin loopback port (`:3006`/`:3007`), and `https://releaselog.site`, verifying HTTP 200, valid Atom XML, and presence of every newly published release (`#feed-<entityId>-<releaseId>`).
4. **Homepage SSR integrity (`local_3000_home`, `public_origin_home`, `public_site_home`)**: Verifies HTTP 200, `text/html`, complete `<html>...</html>` envelope with `<title>`, and zero Next.js error markers (`__next_error__`, `NEXT_HTTP_ERROR_FALLBACK`, 5xx error pages).
5. **Retry / backoff**: Retries only failing checks with exponential backoff (default 4 attempts: immediate, +2s, +4s, +8s; configurable via `AI_HARNESS_VERIFY_ATTEMPTS`, `AI_HARNESS_VERIFY_DELAY_MS`, `AI_HARNESS_VERIFY_TIMEOUT_MS`).
6. **Receipts & state**:
   - Atomically writes `/root/releaselog/var/ai-harness/state/last-publish-verification.json`.
   - Records `post_publish_verify_started`, `post_publish_verify_passed` / `post_publish_verify_failed` in `ai_harness_events` and appends all 7 check results into `ai_harness_runs.checks` and `metadata.postPublishVerification`.
   - If verification fails after DB apply, `ai_harness_runs.status` is set to `publish_verification_failed`, the process exits non-zero so systemd/watchdog surface it, and `candidate-review-checkpoint.json` retains `published` so already-applied candidates are not re-reviewed.

Manual read-only verification CLI:
```bash
node /root/releaselog/scripts/publish-verify.mjs --latest
node /root/releaselog/scripts/publish-verify.mjs --candidate-ids=<uuid1>,<uuid2>
```

## 3. Unattended Pipeline Watchdog

Implemented in `scripts/pipeline-watchdog.mjs`, packaged in `deploy/releaselog-watchdog.{service,timer}`, and installed in `/etc/systemd/system/releaselog-watchdog.{service,timer}`.

### Schedule & Sandbox
- **Timer**: `releaselog-watchdog.timer` runs every 15 minutes at `:05, :20, :35, :50 UTC` (`OnCalendar=*-*-* *:05/15:00 UTC`, `RandomizedDelaySec=15s`, `Persistent=false`), deliberately offset from `releaselog-queue-maintenance.timer` (`:00/15`) and `releaselog-ai-review.timer` (`:00`).
- **Lock & Sandbox**: Dedicated `flock -n -E 0 /run/releaselog-watchdog/lock`, `UMask=0077`, `TimeoutStartSec=90s`, `KillSignal=SIGTERM`, `SendSIGKILL=no`, `NoNewPrivileges=true`, `PrivateTmp=true`, `BindReadOnlyPaths=-/tmp/tmux-0`, `ProtectSystem=strict`, `ProtectHome=read-only`, `ReadWritePaths=/root/releaselog/var/watchdog`, `MemoryMax=256M`.

### Checks Performed
1. `publicOrigin` (dynamic blue/green discovery): Reads `/root/.cloudflared/releaselog-public-independent.yml` (readable under `ProtectHome=read-only` inside the systemd sandbox) to detect the active public loopback port and tunnel metrics endpoint, then queries Docker (`docker ps --filter publish=<port>`, with exited non-rollback `HostConfig.PortBindings` fallback) to identify the active public app container (falling back to `:3006` / `releaselog-app-field-notes-20261110`). Survives `:3006 -> :3007` cutovers and rollbacks with zero manual config edits.
2. `docker_containers`: Verifies all 8 required ReleaseLog production containers (`releaselog-db-1` healthy, `releaselog-browserless-1`, `releaselog-app-1`, the dynamically resolved active public app container, and all 4 cron workers) and records pinned container/image IDs.
3. `http_endpoints`: Verifies HTTP 200 + SSR integrity on `:3000/`, the active public origin port (`:3006`/`:3007`), and `https://releaselog.site/`, plus dedicated tunnel readiness at `http://127.0.0.1:20451/ready`.
4. `atom_feeds`: Verifies `/feeds/atom.xml` across `:3000`, the active public origin port, and `https://releaselog.site` reflects the latest DB `published_releases` row and tracks publication freshness age.
5. `db_pipeline`: Single read-only repeatable-read SQL snapshot (`statement_timeout=15s`) using the indexed `(source_id, started_at DESC)` LATERAL scan on `source_fetch_runs` (~20ms, zero full table scans). Checks fetch advancement (`runs15m > 0`, lag <= 15m), 60m error rate (`<= 15%` fail / `<= 5%` warn), stuck pending candidates (`> 2h`), stale `fetch_jobs`, latest `published_releases`, and recent `ai_harness_runs`.
6. `systemd_units`: Verifies `releaselog-ai-review.timer` and `releaselog-queue-maintenance.timer` are enabled+active, their oneshot services are not in `failed` state, `releaselog-ai-review-fast.timer` remains disabled, and `cloudflared-releaselog-public.service` is active (read-only).
7. `host_disk`: Monitors `/` disk usage and free GiB (`warn >= 85%`, `fail >= 92%` or `< 5 GiB`).
8. `ai_sessions`: Verifies `releaselog-ai-goal-claude` and `releaselog-ai-goal` tmux sessions exist, Codex is not stuck on an interactive update prompt, and surfaces latest queue-maintenance sweep & post-publish verification summaries.

### State & Safe Service-Specific Recovery Guardrails
- Structured status report: `/root/releaselog/var/watchdog/status.json`
- Bounded ring history (max 200 entries): `/root/releaselog/var/watchdog/history.jsonl`
- Recovery state: `/root/releaselog/var/watchdog/recovery-state.json`
- Maintenance suppression flag: create `/root/releaselog/var/watchdog/maintenance-suppress` during planned maintenance to suppress all recovery planning/execution.
- **Default mode is `WATCHDOG_ENABLE_RECOVERY=0` (`observe_only`)**. Per `/root/AGENTS.md`, real recovery must remain disabled until explicitly validated with isolated fixtures on the build host. Even when enabled, `planSafeRecovery()` strictly enforces:
  - Hard allowlist of only the 4 stateless HTTP cron worker containers in `exited`/`created`/`dead` state; NEVER touches shared infra (`cloudflared-*`, `docker.service`, host `postgresql`, Canvas, OrangeAPI), `releaselog-db-1`, `releaselog-app-1`, `releaselog-app-field-notes-20261110`, or `releaselog-browserless-1`.
  - Repeated failure confirmation (`>= 2` consecutive ticks), dependency & disk headroom gates (`db` healthy, `:3000` HTTP 200, `/` free `>= 5 GiB`), optional pinned worker image ID verification, per-target cooldown (`1h`), global rate limit (`2/hour`), and graceful-only actions (no `SIGKILL`).

### Operator Commands
```bash
# Inspect latest watchdog status
cat /root/releaselog/var/watchdog/status.json

# Run a live read-only check without modifying state files
node /root/releaselog/scripts/pipeline-watchdog.mjs --check-only --no-write

# Trigger the sandboxed systemd unit manually
systemctl start releaselog-watchdog.service
journalctl -u releaselog-watchdog.service -n 30 --no-pager

# Suppress recovery during maintenance
touch /root/releaselog/var/watchdog/maintenance-suppress
# Remove suppression after maintenance
rm -f /root/releaselog/var/watchdog/maintenance-suppress
```

## 4. Rollback

- Disable watchdog timer if needed:
  ```bash
  systemctl disable --now releaselog-watchdog.timer
  rm -f /etc/systemd/system/releaselog-watchdog.{service,timer}
  systemctl daemon-reload
  ```
- Revert `scripts/ai-harness.mjs`, `scripts/ai-session-send.mjs`, and `deploy/releaselog-ai-goal-session.service` via `git checkout` (Wait for any active `releaselog-ai-review.service` run to finish first).
- None of these changes modify database schemas, Docker images, public containers, or shared tunnels.
