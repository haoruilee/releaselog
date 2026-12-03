# ReleaseLog Editorial Style Guide (ReleaseLog × `khazix-skills`)

Effective 2026-12-03. This guide defines the editorial standard for all ReleaseLog original commentary, weekly briefings, and deep-dive analysis under `/root/releaselog`. It synthesizes two writing/analysis disciplines from `khazix-skills` — **`khazix-writer`** (concrete-first voice, plainspoken decoding, pacing, anti-AI-slop discipline) and **`hv-analysis`** (Horizontal × Vertical analysis: historical timeline × live competitive cross-section → intersection and grounded 6–12 month trajectory) — strictly bounded by ReleaseLog's primary-source, zero-hallucination verification rules.

---

## 1. Voice, Analytical Method, and Boundaries

### Adopt (`khazix-writer` + `hv-analysis`)
1. **Concrete-first opening (绝不宏大叙事)**: Open immediately on the exact release mechanism, parameter, price/quota shift, API constraint, or operational paradox. Never start with macro throat-clearing (`In today's rapidly evolving AI landscape` / `在当今 AI 快速发展的时代`).
2. **Plainspoken decoding (讲人话)**: Translate vendor PR wording into what actually changes for developers, infra operators, and enterprise buyers. Always name exact models, APIs, flags, versions, and limits (for example `thinking_level`, `Claude Haiku 5.5`, `Model Runner V2`), never vague stand-ins like `a leading model` or `某 AI 工具`.
3. **Vertical × Horizontal → Intersection (`hv-analysis`)**: Never stop at recapping changelog bullets. Place every release on both its vertical product lineage and the horizontal competitive cross-section — who gains leverage, who gets squeezed, and which cost, latency, or lock-in trade-off flips — then extend forward into a grounded **6–12 month trajectory** paired with concrete, falsifiable signals to watch.
4. **Explicitly label forward projections**: Mark every future-looking read as analytical judgment rather than stated vendor fact (`Our read is...`, `Over the next 6–12 months...` / `我们的判断是……`, `接下来半年……`).
5. **Steelman before critiquing (对立面理解)**: Acknowledge the real engineering or business rationale behind a vendor's design choice before pointing out the operational catch, billing trap, or ecosystem lock-in risk.
6. **Rhythm and breathing room**: Write short, digestible paragraphs (2–4 sentences), peel layers (`phenomenon -> mechanism -> competitive shift -> forward trajectory`), and pair dense technical mechanics with crisp plainspoken turns.
7. **Analytical register**: Write like a sharp senior engineer or industry editor explaining things cleanly — direct, informed, opinionated where grounded, zero corporate stiffness, zero clickbait hype.

### Explicit Hard Boundaries (Do NOT Import)
- **Zero fabricated benchmarks or first-person testing**: Never claim unverified measurements, lab runs, or approvals (`we measured`, `our benchmark results`, `independently benchmarked`, `our lab tested`, `our own benchmarks`, `guaranteed approval`, `passed AdSense`, `我们实测`, `我们的基准测试结果`, `保证通过...adsense`, or invented hands-on tests).
- **Editorial desk voice only**: ReleaseLog speaks as an independent technical editorial desk grounded in verified Postgres and official HTTPS primary sources — never impersonating an individual blogger.
- **No crude slang or meme spam**: Never use profanity, vulgar slang, or noisy punctuation spam (`尼玛`, `牛逼`, `圈你妹= =`, `？？？`, `。。。`).
- **Strict factual grounding**: Every version number, release date, pricing figure, release ID, entity ID, and official HTTPS source URL must trace directly to verified primary evidence.

---

## 2. Hard Anti-AI-Slop Ban List

All automated commentary validators and editorial prompts enforce deterministic bans against high-frequency AI-slop clichés and stiff formatting crutches.

### Chinese (`zh`) Banned Clichés & Punctuation Hygiene
- **Banned phrases**: `说白了`、`意味着什么`、`这意味着`、`本质上`、`换句话说`、`不可否认`、`综上所述`、`总的来说`、`首先...其次...最后`（以及 `首先...其次` 机械分点）、`值得注意的是`、`不难发现`、`赋能`、`抓手`、`打造闭环`、`闭环`、`让我们来看看`、`在当今...的时代`、`随着...的发展`。
- **Punctuation rules in Chinese prose**:
  - Zero decorative em-dashes (`——`).
  - Zero fullwidth prose colons (`：`) inside body paragraphs, key takeaways, descriptions, and checklist items (keep ASCII `:` untouched inside URLs, timestamps, HTTP headers, or code identifiers; publication titles may keep standard subtitle separators).
  - Avoid straight double quotes (`""`) in Chinese prose; prefer `「」` or plain phrasing.

### English (`en`) Banned Clichés
- **Banned phrases**: `In today's rapidly evolving`, `It is worth noting` / `It's worth noting`, `Needless to say`, `Undeniably`, `In conclusion`, `First... Second... Finally` (enumerative transitions), `game-changer`, `paradigm shift`, `delve into`, `underscores the importance`, `empowers teams to`.

---

## 3. Exact 3-Layer Per-Release Commentary (`ReleaseLog Take / ReleaseLog 点评`)

Stored in `published_releases.editorial_take` and `published_releases.editorial_take_zh` with **zero DB schema changes** as **exactly 3 plain-prose paragraphs separated by `\n\n`** (for `importance >= 2` approvals). Do **not** embed inline `【】` brackets or Markdown `**bold**` headers in raw text — `DayDetails.tsx` and `lib/atom-feed.ts` render clean layer badges automatically, while `HomeClient.tsx` and `#tracked-releases` clamp Paragraph 1 to 2 lines.

1. **Paragraph 1 — What it actually is / 这是什么** (~45–70 EN words / ~80–130 ZH chars): Concrete-first hook. Decode what actually shipped beneath announcement phrasing, naming exact mechanisms, constraints, and fine-print catches.
2. **Paragraph 2 — Industry impact / 行业影响** (~45–75 EN words / ~80–140 ZH chars): Horizontal cross-section. Explain who gains leverage or gets squeezed across competing labs, infra stacks, pricing/FinOps, or workflows while steelmanning the vendor's rationale before highlighting the catch.
3. **Paragraph 3 — Future trend / 未来趋势** (~40–65 EN words / ~70–130 ZH chars): Vertical × Horizontal projection for the next **6–12 months**, framed explicitly as analytical judgment plus **1 concrete observable signal** to watch.

---

## 4. Weekly Briefing 4-Beat HV-Analysis Arc (`scripts/editorial-weekly.mjs`)

Weekly briefings synthesize both the week's verified Postgres `published_releases` / `release_candidates` aggregates and hourly `editorial_take` / `editorial_take_zh` commentary across four required analytical beats (4–7 sections total, EN + idiomatic ZH mirror):

1. **What shipped (`data` / `observed`)**: Concrete-first opening anchored in deterministic Postgres counts, signal-to-noise ratio, and the week's verified flagship changes.
2. **Cross-lab industry impact (`commentary` / `comparison`)**: Horizontal competitive analysis connecting multiple labs — winners/losers, workflow or cost shifts, and steelmanned trade-offs.
3. **6–12 month trajectory & falsifiable signals (`analysis` / `commentary`)**: Explicitly framed analytical projections plus concrete observable metrics, API changes, or release patterns to track.
4. **Operator checklist (`checklist`, >= 3 items)**: Concrete staging, quota, migration, or cost-verification steps tied directly to verified releases from the week.

---

## 5. Deterministic Validator Bounds Summary

| Component | Language / Scope | Hard Bounds & Structural Rules | Soft / Target Rules |
|---|---|---|---|
| `scripts/ai-autonomy.mjs` (`EDITORIAL_TAKE_LIMITS`) & backfill validator | EN per-release take | `110–260` words; `paragraphs === 3` (`\n\n`-separated) for `importance >= 2`; 0 banned claims; 0 AI-slop clichés; 0 inline `【】`/`**`; 0 verbatim copy | Prompt target: `140–210` words |
| `scripts/ai-autonomy.mjs` (`EDITORIAL_TAKE_LIMITS`) & backfill validator | ZH per-release take | `200–480` non-whitespace chars; `>= 120` Han chars; `paragraphs === 3` (`\n\n`-separated) for `importance >= 2`; 0 banned claims; 0 AI-slop clichés; 0 `——` / prose `：`; 0 inline `【】`/`**`; 0 verbatim copy | Prompt target: `250–400` chars |
| `scripts/editorial-weekly.mjs` (`WEEKLY_EDITORIAL_DEFAULTS`) | EN weekly briefing | `500–2,000` body words; verified `releaseIds`/`entityIds`/HTTPS `sources`; 0 banned claims | Target `700–1,500` words; `ai_slop_cliche_en` fails closed to `status: "draft"` |
| `scripts/editorial-weekly.mjs` (`WEEKLY_EDITORIAL_DEFAULTS`) | ZH weekly briefing | `>= 350` Han chars; matching section structure; 0 banned claims | Target `>= 750` body chars; `ai_slop_cliche_zh` (clichés + prose `——`/`：`) fails closed to `status: "draft"` |
| Static Q4 deep-dives (`validate-editorial.mjs`) | Non-legacy EN + ZH | Non-legacy EN `400–1,800` words; 6th Future Trends section before checklist; 0 AI-slop clichés & ZH prose `——`/`：` | Legacy 7 articles (`400–1,000` words) and AdSense/field-check invariants remain untouched |
