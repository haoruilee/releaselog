# ReleaseLog Continuous Editorial Automation (Layer C)

Effective 2026-12-03. This document describes ReleaseLog's host-side unattended original commentary and weekly editorial briefing pipeline under `/root/releaselog`, complementing `docs/editorial-style-guide.md`, `docs/agent-harness.md`, and `docs/unattended-ops.md`.

All automated commentary and weekly analysis follows the **ReleaseLog × `khazix-skills` (`khazix-writer` + `hv-analysis`)** writing standard documented in [`docs/editorial-style-guide.md`](./editorial-style-guide.md) — concrete-first openings, plainspoken technical decoding, steelmanned horizontal/vertical analysis, grounded 6–12 month trajectories, zero AI-slop clichés, and strict zero-hallucination boundaries.

---

## 1. Per-Release `"ReleaseLog Take"` Commentary (`scripts/ai-autonomy.mjs`)

Every hourly `releaselog-ai-review.service` run generates original bilingual 3-layer commentary inside the existing `release_publish` review pass with **zero extra model calls**.

### Prompt & Schema Contract
- For every approved candidate with `importance >= 2`, the review contract (`autonomousReviewPolicy` & `releaseReviewContext`) requires two fields on `decision.release`, stored as **3 plain-prose paragraphs separated by `\n\n`** (zero inline `【】` brackets or Markdown `**` headers — UI and Atom feeds render clean layer labels automatically):
  - `editorialTake` (EN, prompt target **140–210 words**, hard validator bounds **110–260 words**, **exact 3 paragraphs**):
    1. **Paragraph 1 — What it actually is** (~45–70 words): concrete-first hook decoding what actually shipped beneath PR phrasing, exact mechanisms/limits/fine print (also doubles as homepage & guide 2-line preview).
    2. **Paragraph 2 — Industry impact** (~45–75 words): horizontal competitive cross-section — winners/losers, workflow/cost/lock-in trade-offs, steelmanning the vendor's rationale before calling out the catch.
    3. **Paragraph 3 — Future trend** (~40–65 words): grounded 6–12 month trajectory explicitly framed as analytical judgment plus 1 concrete observable signal to watch.
  - `editorialTakeZh` (ZH, prompt target **250–400 non-whitespace chars**, hard validator bounds **200–480 non-whitespace chars**, **`>= 120` CJK Han chars**, **exact 3 paragraphs**): idiomatic senior-engineer Chinese matching the exact 3-layer depth of `editorialTake`, with zero decorative `——`, zero prose `：`, and zero straight `""` crutches.
- For `importance === 1` approvals, `editorialTake` and `editorialTakeZh` are optional (encouraged when a concrete operational takeaway exists; `requiredParagraphs: 3` applies specifically to `importance >= 2` approvals).

### Validation & Normalization (`validateReleaseEditorialTake` & `normalizeAutonomousOutbox`)
- **Normalization (`normalizeTakeText`)**: Normalizes line endings (`\r\n`/`\r` -> `\n`), splits on blank lines (`/\n\s*\n+/`), collapses horizontal whitespace cleanly inside each paragraph, and rejoins paragraphs with `\n\n` so 3-layer structure is preserved end-to-end into Postgres. Also lifts top-level `decision.editorialTake` / `decision.editorialTakeZh` canonically onto `decision.release`.
- **Quality, Anti-AI-Slop & Anti-Hallucination Checks**:
  - Enforces word/character/Han bounds and `requiredParagraphs: 3` for `importance >= 2` (`EDITORIAL_TAKE_LIMITS`).
  - Rejects inline `【】` / Markdown `**` header markup (`INLINE_TAKE_MARKUP_PATTERN`).
  - Rejects prohibited first-hand/ungrounded claims (`BANNED_EDITORIAL_CLAIMS_PATTERN`: `we measured`, `our benchmark results`, `independently benchmarked`, `our lab tested`, `guaranteed approval`, `passed AdSense`, `我们实测`, etc.).
  - Rejects deterministic AI-slop clichés (`BANNED_AI_SLOP_EN_PATTERN`, `BANNED_AI_SLOP_ZH_PATTERN`) and Chinese decorative `——` / prose `：` (`BANNED_ZH_PROSE_PUNCTUATION_PATTERN`) per `docs/editorial-style-guide.md`.
  - Rejects verbatim repetition or substring copy-paste of `title`, `description`, `whatChanged`, `rawTitle`, or `rawBody`.
- **Fail-Safe Default vs Strict Mode**:
  - Default mode (`strictEditorialTake: false`): Strips any supplied `editorialTake` / `editorialTakeZh` that fails quality, anti-slop, or anti-hallucination checks so low-quality or ungrounded text never enters Postgres, while preserving verified high-confidence release approvals and backwards compatibility with existing harness tests.
  - Strict mode (`strictEditorialTake: true` or `AI_AUTONOMY_STRICT_EDITORIAL_TAKE=1`): Throws `autonomy_invalid_editorial_take:<candidateId>:<issues>` if any `importance >= 2` approval is missing valid bilingual 3-layer commentary or if any supplied take fails validation.
- **Rollout Compatibility**: `lib/ai-review.ts` and `lib/releases-store.ts` preserve `\n\n` into `published_releases.editorial_take` / `published_releases.editorial_take_zh`; `DayDetails.tsx` splits on `/\n\s*\n+/` to display the 3 labeled layers while `HomeClient.tsx` and `#tracked-releases` clamp Paragraph 1.

---

## 2. Unattended Weekly Original Analysis Briefing (`scripts/editorial-weekly.mjs`)

Generates a grounded, bilingual cross-lab weekly original analysis briefing (`weekly-briefing-YYYY-MM-DD`) and publishes it directly into Postgres via `POST /api/cron/editorial` with **zero Docker rebuilds**.

### Execution Pipeline
1. **7-Day UTC Window & Read-Only Postgres Grounding**:
   - Computes inclusive 7-day UTC window (`[weekEnd - 6d, weekEnd]`, default `weekEnd` = today UTC, overridable via `--week-end=YYYY-MM-DD`).
   - Runs a single repeatable-read read-only SQL query against `releaselog-db-1` (`statement_timeout='15s'`, reusing `runReadOnlySqlJson` from `scripts/publish-verify.mjs`) fetching verified `published_releases` (IDs, entities, dates, titles, descriptions, whatChanged, **`editorial_take`**, **`editorial_take_zh`**, official source/doc URLs, importance, status, tags) and `release_candidates` signal-to-noise aggregates so weekly briefings synthesize hourly ReleaseLog Takes alongside primary release metadata.
2. **Minimum Volume Skip Gate (Zero Wasted Tokens)**:
   - If fewer than `3` verified releases exist in the window (`EDITORIAL_WEEKLY_MIN_RELEASES=3`), exits cleanly (`status: "skipped_insufficient_releases"`, `noModelRequest: true`) and writes an atomic `0600` receipt.
3. **Strict Anti-Hallucination Grounding Packet & 4-Beat HV-Analysis Prompt**:
   - Builds deterministic verified sets (`verifiedReleaseIds`, `verifiedEntityIds`, `allowedSourceUrls` — HTTPS only, zero credentials), entity/candidate aggregates, and hourly take summaries (`releasesWithTakeCount`).
   - Mandates the **4-beat HV-analysis arc** from `docs/editorial-style-guide.md` across 4–7 sections: `What shipped` -> `Cross-lab industry impact` -> `6–12 month trajectory & falsifiable signals` -> `Operator checklist`, with explicit Khazix anti-slop rules and zero verbatim copying of hourly takes.
   - Writes `var/editorial-weekly/context/<runId>.md` (`0600`).
4. **Provider Generation with `claude -> codex` tmux Failover**:
   - Reuses `scripts/ai-session-send.mjs` on isolated weekly tmux session names (`releaselog-editorial-weekly-claude` / `releaselog-editorial-weekly-codex`) so hourly `releaselog-ai-goal-claude` / `releaselog-ai-goal` sessions are never disrupted.
   - Restricts Claude via `AI_HARNESS_INTENT=release_publish` (`--tools Read,Write --disable-slash-commands --permission-mode dontAsk`) and uses non-interactive `codex exec` on fallback with isolated `.retry-1-<provider>.{md,json}` artifact paths.
   - Handles `SIGTERM`/`SIGINT` cleanly by stopping active weekly tmux sessions and exiting immediately (compatible with systemd `SendSIGKILL=no`).
5. **Two-Tier Deterministic Validator (`validateWeeklyBriefing`)**:
   - **Hard Errors** (reject outbox & trigger provider failover; never persisted):
     - Invalid envelope (`runId` mismatch, `intent !== "editorial_weekly"`, `ready !== true`).
     - Slug mismatch (must equal `weekly-briefing-YYYY-MM-DD` matching `^[a-z0-9][a-z0-9-]{2,120}$`) or `genre !== "weekly-briefing"`.
     - Any `releaseIds` entry not present verbatim in the grounding packet's Postgres release IDs.
     - Any `entityIds` entry not present in the week's active entities.
     - Any `sources[].url` not present in the grounding packet's verified official HTTPS source URLs, or undeclared `sourceIds`.
     - Missing native Chinese mirror (`article.zh`) or insufficient CJK characters (`< 350` Han chars).
     - Any match against `BANNED_EDITORIAL_CLAIMS_PATTERN` in EN or ZH text.
     - English body word count outside hard bounds (`500–2,000` words) or invalid dates.
   - **Soft Quality Warnings** (valid grounded output -> **fail-closed to `status: "draft"`**):
     - English word count outside preferred band (`700–1,500` words).
     - Thin Chinese body (`< 750` non-whitespace chars).
     - `ai_slop_cliche_en` (EN banned AI-slop clichés from `BANNED_AI_SLOP_EN_PATTERN`).
     - `ai_slop_cliche_zh` (ZH banned AI-slop clichés from `BANNED_AI_SLOP_ZH_PATTERN` or prose decorative `——` / `：` from `BANNED_ZH_PROSE_PUNCTUATION_PATTERN`).
     - Fewer than 3 `keyTakeaways` (EN or ZH), missing/malformed `dataTables`, EN/ZH section count mismatch, narrow entity coverage, or missing `data`/`observed`, `commentary`/`analysis`, or `checklist` (`>= 3` items) section diversity.
6. **Direct DB Publish & Live Reflection Verification**:
   - Enforces loopback-only control endpoint (`http://127.0.0.1:3000/api/cron/editorial`) so `CRON_SECRET` can never be sent to a remote host.
   - POSTs `{ article: { slug, genre: "weekly-briefing", status: "published" | "draft", ... } }` with `Authorization: Bearer <CRON_SECRET>`.
   - When `status === "published"`, dynamically discovers the active blue/green public origin via `resolvePublicOrigin()` (`scripts/publish-verify.mjs`, reading `/root/.cloudflared/releaselog-public-independent.yml`) and verifies HTTP 200 + content markers with exponential backoff across `:3000`, active public origin (`:3007`/`:3008`/`:3009`), and `https://releaselog.site` for both `/guides/<slug>` and `/feeds/editorial.xml`.
   - When `status === "draft"`, skips public live reflection cleanly (`reason: "published_as_draft"`).
7. **Atomic `0600` Receipts**:
   - Writes per-run audit receipt to `/root/releaselog/var/editorial-weekly/runs/<runId>.json` (`0600`) and latest pointer to `/root/releaselog/var/editorial-weekly/last-run.json` (`0600`).

---

## 3. Systemd Schedule & Hardening

Units live in `/root/releaselog/deploy/releaselog-editorial-weekly.{service,timer}` and install to `/etc/systemd/system/`:

- **Timer**: `OnCalendar=Sun *-*-* 03:30:00 UTC`, `RandomizedDelaySec=60`, `Persistent=true` (deliberately offset from hourly `:00` `ai-review`, `:00/15` `queue-maintenance`, `:05/15` `watchdog`, and daily `03:22` `retention`).
- **Concurrency & Signals**: `flock -n -E 0 /run/releaselog-editorial-weekly/lock`, `TimeoutStartSec=35min`, `TimeoutStopSec=45s`, `KillSignal=SIGTERM`, `SendSIGKILL=no`.
- **Sandbox**: `UMask=0077`, `NoNewPrivileges=true`, `PrivateTmp=true`, `BindReadOnlyPaths=-/tmp/tmux-0`, `ProtectSystem=strict`, `ProtectHome=read-only`, `ReadWritePaths=/root/releaselog/var/editorial-weekly /root/releaselog/var/ai-harness`, `ProtectKernelTunables=true`, `ProtectKernelModules=true`, `ProtectControlGroups=true`, `RestrictSUIDSGID=true`, `MemoryMax=512M`.

---

## 4. Operator Commands

```bash
# Safe read-only grounding check (default --dry-run: queries DB, writes context packet & 0600 receipt, zero model calls, zero publish)
node /root/releaselog/scripts/editorial-weekly.mjs --dry-run
node /root/releaselog/scripts/editorial-weekly.mjs --dry-run --no-write
node /root/releaselog/scripts/editorial-weekly.mjs --dry-run --week-end=2026-12-03

# Validate a pre-generated JSON outbox against the week's Postgres grounding packet without publishing
node /root/releaselog/scripts/editorial-weekly.mjs --dry-run --week-end=2026-12-03 --outbox-file=/path/to/outbox.json

# Test live model generation + validation without posting to /api/cron/editorial
node /root/releaselog/scripts/editorial-weekly.mjs --dry-run --invoke-model

# Live publish (ONLY after :3000 exposes POST /api/cron/editorial)
node /root/releaselog/scripts/editorial-weekly.mjs --publish

# Inspect latest receipt
cat /root/releaselog/var/editorial-weekly/last-run.json

# Verify & enable systemd timer (after :3000 rollout)
systemd-analyze verify /etc/systemd/system/releaselog-editorial-weekly.service /etc/systemd/system/releaselog-editorial-weekly.timer
systemctl enable --now releaselog-editorial-weekly.timer
systemctl list-timers --all 'releaselog-editorial-weekly*' --no-pager

# Run full automation test suite
node --test /root/releaselog/scripts/*.test.mjs
```

---

## 5. Rollback

```bash
# Disable weekly timer without touching shared services or hourly review
systemctl disable --now releaselog-editorial-weekly.timer
rm -f /etc/systemd/system/releaselog-editorial-weekly.{service,timer}
systemctl daemon-reload

# Revert scripts/ai-autonomy.mjs (confirm releaselog-ai-review.service is inactive first)
systemctl is-active releaselog-ai-review.service
git -C /root/releaselog checkout -- scripts/ai-autonomy.mjs scripts/ai-autonomy.test.mjs
```
