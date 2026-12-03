# ReleaseLog Storage Retention & Container Hygiene

Effective: 2026-12-03 UTC.

This document records the database retention policy, `/root/releaselog/var/` file rotation, systemd timer hardening, preview container audit/cleanup, and before/after measurements on the shared production host.

---

## 1. Foreign Key & Index Audit

Before deleting any rows in `releaselog-db-1` (PostgreSQL 16.16, `db=releaselog`, `user=releaselog`), all foreign keys and indexes in `public` were audited.

### Target History Tables (Pruned)

| Table | Retention Window | Foreign Keys Out | Referenced By | Indexes | Notes |
|---|---|---|---|---|---|
| `source_fetch_runs` | 14 days (always keeps at least the latest run per `source_id`) | `source_id -> release_sources(id) ON DELETE CASCADE`; `job_id -> fetch_jobs(id) ON DELETE SET NULL` | None | `source_fetch_runs_pkey (id)`, `idx_source_fetch_runs_source_started (source_id, started_at DESC)`, `idx_source_fetch_runs_job_id (job_id)` *(added `CONCURRENTLY`)* | Pruned per `source_id` via Backward Index Scan on `idx_source_fetch_runs_source_started`. `xai-team:news` (disabled, latest run `2026-05-15`) retains its latest row. |
| `fetch_jobs` | 14 days (`status IN ('done', 'failed')` only) | `source_id -> release_sources(id) ON DELETE CASCADE` | `source_fetch_runs.job_id ON DELETE SET NULL` | `fetch_jobs_pkey (id)`, `idx_fetch_jobs_claim (status, run_after, priority DESC, created_at)` | Active `queued`/`running` jobs are never pruned. `source_fetch_runs` is pruned first, and `idx_source_fetch_runs_job_id` (~7.4 MB) was created `CONCURRENTLY` so Postgres's `ON DELETE SET NULL` RI trigger uses O(log N) index lookups instead of sequential scans. |
| `ai_harness_events` | 30 days | None | None | `ai_harness_events_pkey (id)`, `idx_ai_harness_events_created (created_at DESC)`, `idx_ai_harness_events_run_created (run_id, created_at DESC)` | Pruned via Backward Index Scan on `idx_ai_harness_events_created`; skips any active `run_id` from `var/ai-harness/state/active-run.json`. |
| `ai_harness_runs` | 30 days | None | None | `ai_harness_runs_pkey (id)`, `idx_ai_harness_runs_status_started (status, started_at DESC)` | Skips any active `run_id` from `var/ai-harness/state/active-run.json`. |

### Audited & Protected Tables (NEVER Pruned)

| Table | Before Count | After Count | Policy |
|---|---:|---:|---|
| `published_releases` | 856 | 856 | Protected — never pruned |
| `release_candidates` | 7,605 | 7,606 | Protected — never pruned (+1 live ingest) |
| `release_events` | 8,457 | 8,458 | Protected — never pruned (+1 live ingest) |
| `release_sources` | 29 | 29 | Protected — never pruned |
| `source_checkpoints` | 29 | 29 | Protected — never pruned |
| `users` | 4 | 4 | Protected — never pruned |
| `subscriptions` | 1 | 1 | Protected — never pruned |
| `sent_notifications` | 0 | 0 | Protected — never pruned |
| `sent_digests` | 0 | 0 | Protected — never pruned |
| `ai_review_runs` | 2,525 | 2,526 | Audited (2.4 MB, no FKs) — retained intact (+1 live dry-run) |

`scripts/retention-cleanup.mjs` verifies after every `--apply` run that no protected table row count decreased.

---

## 2. Retention Script & Systemd Automation

### Script
- Path: `/root/releaselog/scripts/retention-cleanup.mjs` (pure Node.js stdlib, zero external dependencies).
- Modes: `--dry-run` (default, read-only) and `--apply`.
- Low-lock batching:
  - Deletes in small transactions (`--batch-size=5000`, `--pause-ms=100`, `SET lock_timeout = '3s'`, `SET statement_timeout = '30s'`, automatic retry with backoff on lock timeout so live workers win).
  - Handles `SIGTERM`/`SIGINT` gracefully between batches (finishes the active small batch and exits cleanly).
  - Connects via `docker exec -i releaselog-db-1 sh -c 'exec psql ...'` using container-internal `POSTGRES_USER`/`POSTGRES_DB` (matches `scripts/queue-maintenance.mjs`; avoids host Postgres on `127.0.0.1:5432` and needs no hardcoded credentials).
- Standard `VACUUM (ANALYZE, PARALLEL 0)` only (**never `VACUUM FULL`**):
  - Operational finding: `releaselog-db-1` runs with Docker's default 64 MB `/dev/shm`. On PostgreSQL 16, default parallel `VACUUM` (`maintenance_work_mem=64MB`) attempted to allocate a 67.1 MB DSM segment in `/dev/shm` and failed with `No space left on device`.
  - Fix: `retention-cleanup.mjs` sets `max_parallel_maintenance_workers = 0`, `max_parallel_workers_per_gather = 0`, `maintenance_work_mem = '32MB'`, and runs `VACUUM (ANALYZE, PARALLEL 0)` (and single-worker `CREATE INDEX CONCURRENTLY`), keeping memory/IO gentle on the shared host and completely avoiding `/dev/shm` exhaustion.
- `/root/releaselog/var/` retention (14-day mtime cutoff):
  - Allowlisted directories ONLY: `var/ai-harness/context`, `var/ai-harness/outbox`, `var/queue-maintenance`.
  - Never enters `var/ai-harness/state/` or `var/watchdog/`.
  - Always preserves `active-run.json`, any context/outbox file matching `active-run.json`'s `runId`/`contextPath`/`outboxPath`, `last-sweep.json`, any backup/run artifacts referenced by `last-sweep.json`, any `*.tmp` in-flight atomic files, symlinks, and subdirectories.
  - Writes an atomic receipt (`0600`) to `/root/releaselog/var/retention/last-run.json`.

### Systemd Units
- Source copies:
  - `/root/releaselog/deploy/releaselog-retention.service`
  - `/root/releaselog/deploy/releaselog-retention.timer`
- Installed units:
  - `/etc/systemd/system/releaselog-retention.service`
  - `/etc/systemd/system/releaselog-retention.timer` (enabled, runs daily off-peak at `03:22:00 UTC` + `RandomizedDelaySec=120`, `Persistent=true`, avoiding `:00` AI review and `:00/:15/:30/:45` queue-maintenance ticks).
- Hardening:
  - Exclusive `flock -n -E 0 /run/releaselog-retention/lock`
  - `KillSignal=SIGTERM`, `SendSIGKILL=no`, `TimeoutStopSec=45s`, `TimeoutStartSec=15min`
  - `Nice=15`, `IOSchedulingClass=best-effort`, `IOSchedulingPriority=7`, `MemoryMax=512M`
  - `UMask=0077`, `NoNewPrivileges=true`, `PrivateTmp=true`, `ProtectSystem=strict`, `ProtectHome=read-only`, `ProtectKernelTunables=true`, `ProtectKernelModules=true`, `ProtectControlGroups=true`, `RestrictSUIDSGID=true`
  - `ReadWritePaths` explicitly restricted to `/root/releaselog/var/ai-harness/context`, `/root/releaselog/var/ai-harness/outbox`, `/root/releaselog/var/queue-maintenance`, and `/root/releaselog/var/retention` (`/root/releaselog/var/ai-harness/state` is read-only at the kernel mount-namespace level).

---

## 3. Before / After Metrics (2026-12-03 UTC)

### Database Rows & Dead-Tuple Hygiene

| Table | Rows Before | Rows After | Rows Pruned | Reduction | Dead Tuples Before | Dead Tuples After | Allocated Size (Before -> After) | Est. Live Payload After |
|---|---:|---:|---:|---:|---:|---:|---|---|
| `source_fetch_runs` | 2,123,718 | 128,190 | 1,995,566 | -94.0% | 48,345 | 68 | 1,212 MB -> 1,219 MB *(+7.4 MB `job_id` index)* | ~52 MB |
| `fetch_jobs` | 1,782,030 | 128,175 | 1,653,947 | -92.8% | 138,387 | 56 | 662 MB -> 662 MB | ~23 MB |
| `ai_harness_events` | 144,588 | 2,296 | 142,301 | -98.4% | 0 | 0 | 204 MB -> 204 MB | ~1.4 MB |
| `ai_harness_runs` | 25,028 | 293 | 24,736 | -98.8% | 2,933 | 0 | 73 MB -> 73 MB | ~607 KB |
| **Total (4 tables)** | **4,075,364** | **258,954** | **3,816,550** | **-93.6%** | **189,665** | **124** | **2,151 MB -> 2,158 MB** | **~77 MB** |

### Postgres Disk Space & Bloat Evaluation (Why `VACUUM FULL` Was Not Run)

- `pg_database_size('releaselog')` remained flat (`2,204 MB` -> `2,212 MB`, including the new `7.4 MB` `idx_source_fetch_runs_job_id` index).
- Why: All four history tables are append-only by time, so the surviving recent 14d/30d rows live at the tail of each heap/index file. Standard `VACUUM (ANALYZE, PARALLEL 0)` marks the freed 93–99% of pages reusable in PostgreSQL's Free Space Map (FSM) without taking an `ACCESS EXCLUSIVE` lock or creating a duplicate copy on disk.
- Practical effect:
  - Unbounded DB growth is stopped immediately: future rolling-window inserts reuse the ~2.08 GB of pre-allocated FSM space in place.
  - Query plans and table statistics are freshly analyzed (`last_vacuum` & `last_analyze` updated `2026-12-03 00:22–00:27 UTC`).
  - Temporary WAL generated by the one-time 3.8M-row initial delete (`pg_wal` = `1.1 GB` immediately post-run, `base` = `2.2 GB`, `max_wal_size = 1GB`, `checkpoint_timeout = 5min`) recycles automatically across scheduled checkpoints.
- Optional future OS-level disk reclamation (~2.0 GB): Only during a coordinated maintenance window with zero overlapping host backups/imports, either run `REINDEX INDEX CONCURRENTLY` one index at a time (reclaims ~600 MB with no write lock) or briefly pause `releaselog-source-scheduler-worker-1` and `releaselog-collector-worker-1` to compact one table at a time when disk headroom is verified.

### `/root/releaselog/var/` Cleanup

| Directory | Files Before | Files After | Files Deleted | Size Before | Size After | Notes |
|---|---:|---:|---:|---:|---:|---|
| `var/ai-harness/context` | 20,760 | 69 | 20,691 | 578.6 MB | 0.8 MB | 14d retention applied |
| `var/ai-harness/outbox` | 16,281 | 69 | 16,212 | 54.9 MB | 0.2 MB | 14d retention applied |
| `var/queue-maintenance` | 296 | 221 | 75 | 38.1 MB | 22.0 MB | `last-sweep.json` explicitly preserved |
| `var/ai-harness/state` | 4 | 4 | 0 | 60 KB | 60 KB | Untouched (read-only in systemd sandbox) |
| `var/retention` | 0 | 1 | 0 | 0 | 15 KB | Stores `last-run.json` receipt |
| **Total `/root/releaselog/var`** | **37,341** | **367** *(incl. 3 watchdog files)* | **36,978** | **699 MB** | **26 MB** | **-673 MB (-96.3%) freed immediately** |

### Host Root Disk (`/`)

- Before: `104G / 144G` (`33G` available, `77%`).
- Immediately after initial apply + container cleanup (while transient 1.1 GB `pg_wal` from the one-time 3.8M-row prune awaits automatic 5-minute checkpoint recycling): `105G / 144G` (`34.57 GB` / `33G` available, `77%`); once `pg_wal` recycles back to baseline (~100 MB), net host `/` reduction is ~1.5–1.6 GB plus ~37K freed inodes, and ongoing daily growth is capped flat.

---

## 4. Cloudflared, Proxy & Container Audit

### Cloudflared & Proxy Findings (Read-Only Audit)

| Service / Config | Status | Routing / Findings | Action Taken |
|---|---|---|---|
| `cloudflared-releaselog-public.service` (PID 4600, up since `2026-11-19 06:43:24 UTC`) | Active | `/root/.cloudflared/releaselog-public-independent.yml` routes `releaselog.site -> http://127.0.0.1:3006` (`releaselog-app-field-notes-20261110`); metrics on `127.0.0.1:20451`. | **Untouched** |
| `cloudflared-releaselog.service` (PID 4602, up since `2026-11-19 06:43:24 UTC`) | Active (SHARED) | `/root/.cloudflared/config.yml` serves `etfnav.org`, `*.orangeapi.chat`, `grok.releaselog.site`, `temp-mail.releaselog.site`, plus legacy `releaselog.site -> http://127.0.0.1:3000`. Does **not** reference `:3001–3005`. | **Untouched — NOT edited or restarted** |
| `cloudflared.service` (`/etc/cloudflared/config.yml`) | Active (SHARED) | Same shared ingress list; does **not** reference `:3001–3005`. | **Untouched** |
| `cloudflared-releaselog-transition.service` / `cloudflared-quick.service` | Inactive | Point to `:3006` / `:3000`; no `:3001–3005` refs. | **Untouched** |
| Caddy (`langfuse-pro-e2e-tls`) | Active (unrelated) | Proxies `127.0.0.1:19900 -> 127.0.0.1:19888` only. No nginx or host caddy installed. | **Untouched** |
| Cron / systemd / `/root/releaselog/` scripts | Audited | Zero runtime references to `:3001–3005` (`3001` only appears in `.env.docker.example` dev comment). | — |

### Container Cleanup Inventory

All 4 removed running containers had zero active connections (`ss -tanp`), zero ingress references, zero HTTP requests in `docker logs` since `2026-11-19T06:43:41Z`, isolated static bind mounts, and had been superseded 2–5 releases ago.

#### Stopped (graceful `SIGTERM`, 15s grace) & Removed (5 obsolete containers)
| Container | Prior Port / State | Image | Reason Removed |
|---|---|---|---|
| `releaselog-app-privacy-20261110` | `127.0.0.1:3004` (Up 13d, 14.3 MiB) | `releaselog/app:privacy-20261110-994d731` | Superseded 2 releases ago (`editorial` -> `field-notes`); unreferenced |
| `releaselog-app-sidebar-20261105` | `127.0.0.1:3003` (Up 13d, 16.0 MiB) | `releaselog/app:sidebar-20261105-agentize` | Superseded 3 releases ago; unreferenced |
| `releaselog-app-light-20261103` | `127.0.0.1:3002` (Up 13d, 14.1 MiB) | `releaselog/app:mobbin-light-20261103-r3` | Superseded 4 releases ago; unreferenced |
| `releaselog-app-green-20261103` | `127.0.0.1:3001` (Up 13d, 16.1 MiB) | `releaselog/app:site-refresh-20261103-r4` | Superseded 5 releases ago; unreferenced |
| `releaselog-app-sidebar-20261103` | Exited (1) 3 weeks ago | `releaselog/app:sidebar-20261103-r1` | Superseded Nov 5 (`sidebar-20261105`) and Nov 10; unreferenced |

#### Kept Intentionally (Rollback Safety & Active Production)
| Container | State / Port | Why Kept |
|---|---|---|
| `releaselog-app-field-notes-20261110` | Running (`127.0.0.1:3006`) | Active public production origin (`cloudflared-releaselog-public.service`) |
| `releaselog-app-1` | Running (`127.0.0.1:3000`) | Active internal API for Docker workers & AI harness |
| `releaselog-db-1`, `releaselog-browserless-1`, 4 workers (`source-scheduler`, `collector`, `send`, `weekly-digest`) | Running | Active production data & worker plane |
| `releaselog-app-editorial-20261110` | Running (`127.0.0.1:3005`, 11 MiB RAM) | **Active documented live traffic rollback target** (`RUNBOOK.md` & `/root/ops-private/releaselog-field-notes-20261110/switch-public.py 3005`). Verified HTTP 200 after cleanup. |
| `releaselog-app-field-notes-20261110-rollback-node-20261119` | Exited (0 RAM, 3.88 MB) | Immediate pre-Node-security-patch rollback container for `:3006` (`security-sharp-20261119`) |
| `releaselog-app-field-notes-20261110-rollback-security-20261119` | Exited (0 RAM, 2.38 MB) | Pre-20261119 `field-notes-20261110-579c90a` rollback container for `:3006` |
| `releaselog-app-1-rollback-runtime-20261119` | Exited (0 RAM, 53 KB) | Pre-20261119 runtime-mount rollback container for `:3000` |
| `releaselog-db-1-rollback-security-20261119` | Exited (0 RAM, 41 KB) | Pre-20261119 Postgres rollback container (`postgres:16-alpine`) |

#### Docker Images
- **No Docker images were pruned** (preserves all production & rollback images).
- Optional future cleanup: the 5 unreferenced Nov 3–10 preview images (`privacy-20261110-994d731`, `sidebar-20261105-agentize`, `sidebar-20261103-r1`, `mobbin-light-20261103-r3`, `site-refresh-20261103-r4`) remain on disk and may be explicitly removed by tag in a future owner-approved cleanup if additional `/` space is needed; never run global `docker image prune` on this shared host.

---

## 5. Verification & Operations

```bash
# Read-only dry-run (safe any time)
node /root/releaselog/scripts/retention-cleanup.mjs --dry-run

# Inspect last systemd run receipt and timer schedule
cat /root/releaselog/var/retention/last-run.json
systemctl list-timers --all 'releaselog-retention*' --no-pager
journalctl -u releaselog-retention.service -n 50 --no-pager

# Disable retention timer (rollback of automation without data mutation)
systemctl disable --now releaselog-retention.timer
```

### Verification Summary (2026-12-03 UTC)
- `node --check /root/releaselog/scripts/retention-cleanup.mjs`: OK.
- Isolated `/tmp` synthetic `var/` test (15 protection assertions for `state/`, `active-run.json`, active run files, `last-sweep.json`, referenced sweep backup, `*.tmp`, symlinks, recent files + idempotency): PASSED.
- `systemd-analyze verify` on both unit files: OK.
- Hardened sandbox dry-run probes (`systemd-run` matching exact unit security properties for both `var/` and Postgres): PASSED (`status=0`).
- Live `systemctl start releaselog-retention.service`: PASSED (`status=0/SUCCESS`, `ok: true`, `protectedTablesVerified.allNonDecreasing: true`).
- Post-apply `--dry-run`: `varCleanup.totals.eligibleFiles: 0`; DB shows only newly aged rolling-window rows (idempotent).
- All 29 `release_sources` retain `>= 1` row in `source_fetch_runs` (including disabled `xai-team:news`); live fetches actively advancing (`28` runs in last 2 min).
- Live endpoints post-cleanup: `:3000` = `200`, `:3005` (rollback) = `200`, `:3006` (prod) = `200`, `https://releaselog.site/` = `200`, `https://releaselog.site/feeds/atom.xml` = `200`.
- Shared tunnels uninterrupted: `cloudflared-releaselog.service` (PID 4602) & `cloudflared-releaselog-public.service` (PID 4600) both active since `2026-11-19 06:43:24 UTC`.
