import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import {
  buildGroundingPacket,
  buildWeeklyContextMarkdown,
  computeWeekWindow,
  generateWithFailover,
  inspectEditorialFeedResponse,
  inspectGuidePageResponse,
  parseCliArgs,
  publishWeeklyArticle,
  queryWeeklyWindowData,
  runWeeklyEditorial,
  validateWeeklyBriefing,
  WEEKLY_EDITORIAL_DEFAULTS,
} from "./editorial-weekly.mjs";

function makeFixtureDbData(releaseCount = 4) {
  const allReleases = [
    {
      id: "openai-team-2026-12-02-responses-batch-routing",
      entityId: "openai-team",
      date: "2026-12-02",
      title: "OpenAI launches deterministic batch routing in Responses API",
      shortTitle: "Responses batch routing",
      description: "Adds priority tiers and deterministic routing headers for batch Responses workloads.",
      whatChanged: "Batch routing controls and per-tier latency quotas.",
      editorialTake: [
        "Deterministic batch routing exposes explicit priority headers directly inside the Responses API rather than forcing teams to juggle separate job queues.",
        "Absorbing queue prioritization into the hosted endpoint reduces orchestration code for small teams while tightening dependence on OpenAI routing quotas.",
        "Our read is that competing APIs will add explicit batch latency tiers over the next six to twelve months; watch whether Anthropic publishes SLA headers for batch queues.",
      ].join("\n\n"),
      editorialTakeZh: [
        "OpenAI 把确定性批处理路由和优先级请求头直接放进 Responses API，让研发不再需要为不同延迟档位维护多套任务队列。",
        "把队列调度收进托管接口确实能省下自建编排层的成本，但也会让大流量客户更依赖单家配额规则。",
        "我们的判断是，未来半年到一年里主流模型接口都会把批处理延迟分层做成标准参数，重点观察竞品是否跟进公开队列 SLA 响应头。",
      ].join("\n\n"),
      sourceUrl: "https://openai.com/index/responses-batch-routing",
      docUrls: ["https://platform.openai.com/docs/guides/batch"],
      importance: 3,
      audience: ["developer"],
      status: "stable",
      tags: ["api", "batch"],
    },
    {
      id: "api-team-2026-12-01-claude-cache-ttl-controls",
      entityId: "api-team",
      date: "2026-12-01",
      title: "Claude API adds per-block prompt cache TTL controls",
      shortTitle: "Claude cache TTL controls",
      description: "Developers can configure explicit cache retention windows per system and tool block.",
      whatChanged: "Explicit per-block prompt cache TTL parameter.",
      editorialTake: "Explicit per-block TTL controls let operators isolate fast-churning tool schemas from long-lived system prompts.",
      editorialTakeZh: "分块级缓存保留时长控制允许工程团队把频繁变动的工具定义与稳定系统提示词拆开计费。",
      sourceUrl: "https://platform.claude.com/docs/en/release-notes/overview",
      docUrls: ["https://platform.claude.com/docs/en/build-with-claude/prompt-caching"],
      importance: 2,
      audience: ["developer"],
      status: "stable",
      tags: ["caching", "api"],
    },
    {
      id: "vllm-team-2026-11-30-vllm-0-14-disaggregated-kv",
      entityId: "vllm-team",
      date: "2026-11-30",
      title: "vLLM 0.14 ships disaggregated prefill-decode KV transfer",
      shortTitle: "vLLM 0.14 disaggregated KV",
      description: "Introduces zero-copy KV transfer workers separating prefill and decode pools.",
      whatChanged: "Disaggregated prefill-decode KV worker pool support.",
      editorialTake: null,
      editorialTakeZh: null,
      sourceUrl: "https://github.com/vllm-project/vllm/releases/tag/v0.14.0",
      docUrls: ["https://docs.vllm.ai/en/stable/features/disaggregated_prefill.html"],
      importance: 2,
      audience: ["developer", "admin"],
      status: "beta",
      tags: ["inference", "kv-cache"],
    },
    {
      id: "google-deepmind-team-2026-11-29-gemini-4-structured-tools",
      entityId: "google-deepmind-team",
      date: "2026-11-29",
      title: "Gemini API expands strict JSON schema tool calling",
      shortTitle: "Gemini strict schema tools",
      description: "Extends constrained decoding across nested tool schemas for Gemini 4 endpoints.",
      whatChanged: "Nested schema enforcement in tool declarations.",
      editorialTake: null,
      editorialTakeZh: null,
      sourceUrl: "https://ai.google.dev/gemini-api/docs/changelog",
      docUrls: [],
      importance: 1,
      audience: ["developer"],
      status: "stable",
      tags: ["tools", "schema"],
    },
  ];
  return {
    capturedAt: "2026-12-03T03:30:00.000Z",
    releases: allReleases.slice(0, releaseCount),
    candidateStats: { total: 42, approved: releaseCount, rejected: 36, pending: 2 },
    candidateByEntity: [
      { entityId: "openai-team", total: 14, approved: 1, rejected: 12, pending: 1 },
      { entityId: "api-team", total: 10, approved: 1, rejected: 9, pending: 0 },
      { entityId: "vllm-team", total: 10, approved: 1, rejected: 8, pending: 1 },
      { entityId: "google-deepmind-team", total: 8, approved: 1, rejected: 7, pending: 0 },
    ],
  };
}

function makeWords(count, seed) {
  const tokens = seed.split(/\s+/).filter(Boolean);
  const out = [];
  for (let i = 0; i < count; i += 1) {
    out.push(tokens[i % tokens.length]);
  }
  return out.join(" ");
}

function makeValidWeeklyOutbox(packet, { runId = "run-fixture-1", provider = "claude", wordTarget = 920 } = {}) {
  const sources = packet.sourceCatalog.slice(0, 4).map(({ id, title, url, checked }) => ({ id, title, url, checked }));
  const sourceIds = sources.map((s) => s.id);
  const perSection = Math.floor(wordTarget / 4);

  const pData = makeWords(
    perSection,
    "Across the seven day window ending December third four verified platform updates cleared automated editorial review out of forty two ingested candidates across OpenAI Anthropic vLLM and Google DeepMind while thirty six non product notices were filtered out before publication.",
  );
  const pCommentary = makeWords(
    perSection,
    "Engineering teams operating production inference and agent pipelines face a clear architectural convergence as vendors shift orchestration controls from bespoke client wrappers directly into protocol primitives such as deterministic batch routing explicit per block cache retention windows and disaggregated prefill decode worker pools.",
  );
  const pOutlook = makeWords(
    perSection,
    "Our read is that over the next six to twelve months hosted API platforms and open serving stacks will compete directly on predictable tail latency and explicit cost guardrails rather than raw peak throughput. The concrete signals to watch include public batch SLA response headers per block cache billing metrics and production adoption of disaggregated worker topologies.",
  );
  const pChecklist = makeWords(
    Math.max(50, perSection - 50),
    "Before adopting new routing headers cache retention parameters or disaggregated serving topologies operators should verify compatibility against current production workload traces and rollback runbooks across staging traffic.",
  );

  const zhParagraph = (lead) =>
    `${lead}在截至 2026-12-03 的七天观测窗口内，ReleaseLog 共核实并发布四项重要工程更新，覆盖 OpenAI、Anthropic Claude API、vLLM 以及 Google DeepMind 等核心生态。厂商正在把原本依赖应用层胶水代码的批处理路由、提示词缓存保留周期与严格结构化工具约束逐步下沉为原生接口能力，同时开源推理引擎持续通过预填充与解码分离降低长上下文显存压力。我们的判断是，接下来半年到一年里，托管接口与自建推理栈都会围绕尾延迟可控性与细粒度计费展开正面竞争，工程团队在灰度上线前应结合线上流量特征核对配额、缓存命中率与回退预案。`;

  return {
    runId,
    intent: "editorial_weekly",
    provider,
    ready: true,
    summary: "Generated grounded weekly original briefing for 2026-11-27 to 2026-12-03.",
    article: {
      slug: packet.window.slug,
      genre: "weekly-briefing",
      title: "Weekly AI Infrastructure & API Briefing (2026-11-27 to 2026-12-03): Native Routing, Cache Controls, and Disaggregated Serving",
      description: "Analysis of four verified releases across OpenAI, Claude API, vLLM, and Gemini API showing control-plane orchestration moving into native primitives.",
      entityIds: ["openai-team", "api-team", "vllm-team", "google-deepmind-team"],
      releaseIds: packet.releases.map((r) => r.id),
      sourceIds,
      sources,
      keyTakeaways: [
        "Hosted APIs moved batch routing and cache TTL tuning into first-class request parameters.",
        "Open-weight serving continued decoupling prefill and decode worker pools in vLLM 0.14.",
        "Automated queue triage filtered 36 of 42 ingested candidates, keeping weekly signal high.",
      ],
      dataTables: [
        {
          caption: "Verified weekly releases by entity (2026-11-27 to 2026-12-03)",
          headers: ["Entity", "Verified Releases", "High-Impact (Imp >= 2)"],
          rows: [
            ["openai-team", "1", "1"],
            ["api-team", "1", "1"],
            ["vllm-team", "1", "1"],
            ["google-deepmind-team", "1", "0"],
          ],
        },
      ],
      sections: [
        { heading: "What Shipped: Weekly Signal and Cadence Snapshot", kind: "data", paragraphs: [pData], sourceIds: sourceIds.slice(0, 2) },
        { heading: "Cross-Lab Industry Impact: Control-Plane Orchestration Moves Native", kind: "commentary", paragraphs: [pCommentary], sourceIds: sourceIds.slice(0, 3) },
        { heading: "6–12 Month Trajectory and Falsifiable Signals", kind: "analysis", paragraphs: [pOutlook], sourceIds: sourceIds.slice(1, 3) },
        {
          heading: "Operator and Migration Checklist",
          kind: "checklist",
          paragraphs: [pChecklist],
          items: [
            "Audit batch job priority tiers against Responses API routing quotas before cutting over.",
            "Measure prompt cache TTL hit rates across multi-turn tool sessions on Claude API in staging.",
            "Stage vLLM 0.14 disaggregated KV workers behind synthetic traffic before production rollout.",
          ],
          sourceIds: sourceIds.slice(0, 3),
        },
      ],
      zh: {
        title: "每周 AI 基础设施与 API 深度简报（2026-11-27 至 2026-12-03）：原生路由、缓存控制与分离式推理",
        description: "基于 4 项已核实发布，剖析 OpenAI、Claude API、vLLM 与 Gemini API 将编排与资源控制下沉至原生协议层的工程权衡。",
        keyTakeaways: [
          "托管 API 正将批处理路由与提示词缓存周期收敛为一等请求参数。",
          "vLLM 0.14 延续预填充与解码池解耦路线，缓解长上下文显存竞争。",
          "本周自动化队列在 42 条候选中过滤 36 条非发布噪音，保持高信噪比。",
        ],
        dataTables: [
          {
            caption: "各实体已核实发布统计（2026-11-27 至 2026-12-03）",
            headers: ["实体", "已核实发布", "高影响（重要度 >= 2）"],
            rows: [
              ["openai-team", "1", "1"],
              ["api-team", "1", "1"],
              ["vllm-team", "1", "1"],
              ["google-deepmind-team", "1", "0"],
            ],
          },
        ],
        sections: [
          { heading: "本周已发布清单与节奏快照", kind: "data", paragraphs: [zhParagraph("先看真实交付数据，")], sourceIds: sourceIds.slice(0, 2) },
          { heading: "跨厂商行业影响与控制面收敛", kind: "commentary", paragraphs: [zhParagraph("横向拆解竞争格局，")], sourceIds: sourceIds.slice(0, 3) },
          { heading: "未来 6–12 个月趋势与观察信号", kind: "analysis", paragraphs: [zhParagraph("沿着架构路线外推，")], sourceIds: sourceIds.slice(1, 3) },
          {
            heading: "工程团队本周核查与迁移清单",
            kind: "checklist",
            paragraphs: [zhParagraph("落到具体排查动作，")],
            items: [
              "在切换 Responses API 批处理路由前核对各优先级队列配额与回退策略。",
              "针对多轮工具调用工作流评估 Claude API 分块缓存 TTL 命中率变化。",
              "在预发集群压测 vLLM 0.14 预填充与解码分离模式下的 KV 传输开销。",
            ],
            sourceIds: sourceIds.slice(0, 3),
          },
        ],
      },
      authorMethod: "Automated weekly briefing grounded strictly in verified Postgres published_releases and release_candidates records for 2026-11-27 through 2026-12-03 UTC.",
      publishedAt: "2026-12-03",
      reviewedAt: "2026-12-03",
      featured: false,
    },
  };
}

test("WEEKLY_EDITORIAL_DEFAULTS matches updated ReleaseLog x khazix-skills bounds", () => {
  assert.equal(WEEKLY_EDITORIAL_DEFAULTS.hardMinEnWords, 500);
  assert.equal(WEEKLY_EDITORIAL_DEFAULTS.hardMaxEnWords, 2000);
  assert.equal(WEEKLY_EDITORIAL_DEFAULTS.softMinEnWords, 700);
  assert.equal(WEEKLY_EDITORIAL_DEFAULTS.softMaxEnWords, 1500);
  assert.equal(WEEKLY_EDITORIAL_DEFAULTS.minZhHanChars, 350);
  assert.equal(WEEKLY_EDITORIAL_DEFAULTS.softMinZhChars, 750);
});

test("computeWeekWindow and parseCliArgs enforce valid ISO week bounds and flag hygiene", () => {
  const win = computeWeekWindow("2026-12-03", 7);
  assert.equal(win.weekStart, "2026-11-27");
  assert.equal(win.weekEnd, "2026-12-03");
  assert.equal(win.slug, "weekly-briefing-2026-12-03");
  assert.equal(win.candidateRangeStart, "2026-11-27T00:00:00.000Z");
  assert.equal(win.candidateRangeEndExclusive, "2026-12-04T00:00:00.000Z");

  assert.throws(() => computeWeekWindow("2026-02-30"), /invalid_week_end_date/);
  assert.throws(() => computeWeekWindow("2026-12-03'; DROP TABLE--"), /invalid_week_end_date/);

  assert.equal(parseCliArgs(["node", "s"]).dryRun, true);
  assert.equal(parseCliArgs(["node", "s", "--apply", "--week-end=2026-12-03"]).apply, true);
  assert.equal(parseCliArgs(["node", "s", "--publish"]).apply, true);
  assert.throws(() => parseCliArgs(["node", "s", "--dry-run", "--apply"]), /conflicting_flags/);
  assert.throws(() => parseCliArgs(["node", "s", "--unknown"]), /unknown_cli_arg/);
});

test("queryWeeklyWindowData selects editorial_take and editorial_take_zh in grounding SQL", () => {
  let capturedSql = "";
  const win = computeWeekWindow("2026-12-03");
  const snapshot = queryWeeklyWindowData(win, {
    queryRunner: (sql) => {
      capturedSql = sql;
      return makeFixtureDbData(4);
    },
  });
  assert.match(capturedSql, /editorial_take as "editorialTake"/);
  assert.match(capturedSql, /editorial_take_zh as "editorialTakeZh"/);
  assert.equal(snapshot.releases.length, 4);
  assert.ok(snapshot.releases[0].editorialTake.includes("\n\n"));
});

test("buildGroundingPacket and buildWeeklyContextMarkdown assemble verified IDs, hourly takes, 4-beat HV-analysis arc, and anti-slop rules", () => {
  const win = computeWeekWindow("2026-12-03");
  const dbData = makeFixtureDbData(4);
  dbData.releases[0].docUrls.push("http://insecure.example/ignore", "https://user:pass@secret.example/ignore");

  const packet = buildGroundingPacket({ window: win, dbData });
  assert.equal(packet.stats.releaseCount, 4);
  assert.equal(packet.stats.highImportanceCount, 3);
  assert.equal(packet.stats.releasesWithTakeCount, 2);
  assert.equal(packet.stats.entityCount, 4);
  assert.equal(packet.stats.candidateStats.approvalRatePct, 10);
  assert.equal(packet.verifiedReleaseIds.has("openai-team-2026-12-02-responses-batch-routing"), true);
  assert.equal(packet.releases[0].editorialTake.split("\n\n").length, 3);
  assert.equal(packet.releases[0].editorialTakeZh.split("\n\n").length, 3);
  assert.equal(packet.releases[2].editorialTake, null);
  assert.equal(packet.sourceCatalog.some((s) => s.url.includes("insecure.example")), false);
  assert.equal(packet.sourceCatalog.some((s) => s.url.includes("secret.example")), false);

  const md = buildWeeklyContextMarkdown({
    runId: "run-123",
    provider: "claude",
    outboxPath: "/tmp/run-123.json",
    packet,
  });
  for (const token of [
    "Run ID: run-123",
    "Target Slug: weekly-briefing-2026-12-03",
    "Strict Anti-Hallucination & Execution Rules",
    "4-Beat HV-Analysis Arc",
    "What shipped",
    "Cross-lab industry impact",
    "6–12 month trajectory & falsifiable signals",
    "Operator checklist",
    "700–1,500 words",
    "500–2,000 words",
    ">= 750 non-whitespace chars",
    ">= 350 CJK Han chars",
    "Hard Anti-AI-Slop Rules",
    "openai-team-2026-12-02-responses-batch-routing",
    "https://openai.com/index/responses-batch-routing",
    "Deterministic batch routing exposes explicit priority headers",
    "OpenAI 把确定性批处理路由和优先级请求头直接放进 Responses API",
  ]) {
    assert.ok(md.includes(token), `context missing ${token}`);
  }
});

test("validateWeeklyBriefing approves grounded EN+ZH briefings, fails closed to draft on soft warnings (including AI-slop), and rejects hallucinations", () => {
  const packet = buildGroundingPacket({ window: computeWeekWindow("2026-12-03"), dbData: makeFixtureDbData(4) });
  const goodOutbox = makeValidWeeklyOutbox(packet);

  const ok = validateWeeklyBriefing(goodOutbox, packet, { expectedRunId: "run-fixture-1" });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.recommendedStatus, "published");
  assert.deepEqual(ok.hardErrors, []);
  assert.deepEqual(ok.softWarnings, []);
  assert.equal(ok.article.status, "published");
  assert.equal(ok.article.genre, "weekly-briefing");

  // Soft quality warning (e.g., short target word band 580 words + missing dataTables) -> fail-closed draft
  const softOutbox = makeValidWeeklyOutbox(packet, { wordTarget: 580 });
  softOutbox.article.dataTables = [];
  const softRes = validateWeeklyBriefing(softOutbox, packet, { expectedRunId: "run-fixture-1" });
  assert.equal(softRes.ok, true, JSON.stringify(softRes));
  assert.equal(softRes.recommendedStatus, "draft");
  assert.equal(softRes.article.status, "draft");
  assert.ok(softRes.softWarnings.some((w) => w.startsWith("en_word_count_outside_target_band")));
  assert.ok(softRes.softWarnings.includes("missing_or_malformed_data_tables"));

  // Soft AI-slop warning EN -> fail-closed draft
  const slopEn = structuredClone(goodOutbox);
  slopEn.article.sections[1].paragraphs[0] += " It is worth noting this is a true game-changer.";
  const slopEnRes = validateWeeklyBriefing(slopEn, packet, { expectedRunId: "run-fixture-1" });
  assert.equal(slopEnRes.ok, true, JSON.stringify(slopEnRes));
  assert.equal(slopEnRes.recommendedStatus, "draft");
  assert.ok(slopEnRes.softWarnings.includes("ai_slop_cliche_en"));

  // Soft AI-slop warning ZH (cliché phrase) -> fail-closed draft
  const slopZh = structuredClone(goodOutbox);
  slopZh.article.zh.sections[1].paragraphs[0] += " 值得注意的是，这次调整本质上重塑了工作流。";
  const slopZhRes = validateWeeklyBriefing(slopZh, packet, { expectedRunId: "run-fixture-1" });
  assert.equal(slopZhRes.ok, true, JSON.stringify(slopZhRes));
  assert.equal(slopZhRes.recommendedStatus, "draft");
  assert.ok(slopZhRes.softWarnings.includes("ai_slop_cliche_zh"));

  // Soft AI-slop warning ZH (decorative —— or prose ：) -> fail-closed draft
  const slopZhPunct = structuredClone(goodOutbox);
  slopZhPunct.article.zh.sections[0].paragraphs[0] += " 核心变化——配额收敛。";
  const slopZhPunctRes = validateWeeklyBriefing(slopZhPunct, packet, { expectedRunId: "run-fixture-1" });
  assert.equal(slopZhPunctRes.ok, true, JSON.stringify(slopZhPunctRes));
  assert.equal(slopZhPunctRes.recommendedStatus, "draft");
  assert.ok(slopZhPunctRes.softWarnings.includes("ai_slop_cliche_zh"));

  const slopZhColon = structuredClone(goodOutbox);
  slopZhColon.article.zh.sections[0].paragraphs[0] += " 重点观察：配额变化。";
  const slopZhColonRes = validateWeeklyBriefing(slopZhColon, packet, { expectedRunId: "run-fixture-1" });
  assert.equal(slopZhColonRes.ok, true, JSON.stringify(slopZhColonRes));
  assert.equal(slopZhColonRes.recommendedStatus, "draft");
  assert.ok(slopZhColonRes.softWarnings.includes("ai_slop_cliche_zh"));

  // Short ZH body (< 750 chars, >= 350 Han chars) -> fail-closed draft
  const shortZhBody = structuredClone(goodOutbox);
  for (const sec of shortZhBody.article.zh.sections) {
    sec.paragraphs = ["本周 OpenAI 与 Anthropic 分别发布了批处理路由控制和提示词缓存保留参数，开源侧的 vLLM 也交付了预填充解码分离能力。"];
  }
  const shortZhRes = validateWeeklyBriefing(shortZhBody, packet, { expectedRunId: "run-fixture-1" });
  assert.equal(shortZhRes.ok, true, JSON.stringify(shortZhRes));
  assert.equal(shortZhRes.recommendedStatus, "draft");
  assert.ok(shortZhRes.softWarnings.some((w) => w.startsWith("zh_body_short:")));

  // Hallucinated releaseId -> hard error
  const fakeRel = structuredClone(goodOutbox);
  fakeRel.article.releaseIds.push("openai-team-2026-12-02-hallucinated-gpt-99");
  const fakeRelRes = validateWeeklyBriefing(fakeRel, packet, { expectedRunId: "run-fixture-1" });
  assert.equal(fakeRelRes.ok, false);
  assert.ok(fakeRelRes.hardErrors.some((e) => e.includes("unverified_release_id:openai-team-2026-12-02-hallucinated-gpt-99")));

  // Unverified source URL -> hard error
  const fakeSrc = structuredClone(goodOutbox);
  fakeSrc.article.sources[0].url = "https://unverified-blog.example/rumor";
  const fakeSrcRes = validateWeeklyBriefing(fakeSrc, packet, { expectedRunId: "run-fixture-1" });
  assert.equal(fakeSrcRes.ok, false);
  assert.ok(fakeSrcRes.hardErrors.some((e) => e.includes("unverified_source_url")));

  // Banned ungrounded claim -> hard error (both EN and ZH)
  const bannedEn = structuredClone(goodOutbox);
  bannedEn.article.sections[1].paragraphs[0] += " In our lab we measured 3x throughput gains.";
  assert.ok(validateWeeklyBriefing(bannedEn, packet).hardErrors.includes("banned_ungrounded_claim_en"));

  const bannedZh = structuredClone(goodOutbox);
  bannedZh.article.zh.sections[1].paragraphs[0] += " 根据我们实测数据显示吞吐提升显著。";
  assert.ok(validateWeeklyBriefing(bannedZh, packet).hardErrors.includes("banned_ungrounded_claim_zh"));

  // Wrong slug -> hard error
  const wrongSlug = structuredClone(goodOutbox);
  wrongSlug.article.slug = "weekly-briefing-2026-11-30";
  assert.ok(validateWeeklyBriefing(wrongSlug, packet).hardErrors.some((e) => e.startsWith("invalid_slug")));

  // English stuffed into ZH (< 350 Han chars) -> hard error
  const fakeZh = structuredClone(goodOutbox);
  fakeZh.article.zh.title = "English title masquerading as Chinese";
  fakeZh.article.zh.description = "English description masquerading as Chinese translation.";
  fakeZh.article.zh.sections = fakeZh.article.sections;
  assert.ok(validateWeeklyBriefing(fakeZh, packet).hardErrors.some((e) => e.startsWith("zh_insufficient_chinese_chars")));

  // Hard word count out-of-bounds (< 500 words)
  const tooShort = makeValidWeeklyOutbox(packet, { wordTarget: 420 });
  assert.ok(validateWeeklyBriefing(tooShort, packet).hardErrors.some((e) => e.startsWith("en_word_count_out_of_bounds")));
});

test("generateWithFailover fails over cleanly from claude to codex on hallucinated primary outbox", async () => {
  const dir = mkdtempSync(join(tmpdir(), "editorial-weekly-failover-"));
  const contextDir = join(dir, "context");
  const outboxDir = join(dir, "outbox");
  const packet = buildGroundingPacket({ window: computeWeekWindow("2026-12-03"), dbData: makeFixtureDbData(4) });
  const stopped = [];
  const launched = [];

  try {
    const result = await generateWithFailover({
      runId: "run-failover-1",
      packet,
      root: dir,
      contextDir,
      outboxDir,
      providerOrder: ["claude", "codex"],
      waitTimeoutMs: 5000,
      pollMs: 10,
      sessionOps: {
        commandExists: () => true,
        restartProviderSessionWithPrompt: async (provider, prompt) => {
          launched.push(provider);
          const outboxPath = prompt.match(/to ([^\s]+\.json)/)[1];
          const payload = makeValidWeeklyOutbox(packet, { runId: "run-failover-1", provider });
          if (provider === "claude") {
            payload.article.releaseIds.push("fabricated-release-id");
          }
          writeFileSync(outboxPath, JSON.stringify(payload), "utf8");
          return { provider, sessionName: `releaselog-editorial-weekly-${provider}` };
        },
        waitForOutboxFile: async (outboxPath) => JSON.parse(readFileSync(outboxPath, "utf8")),
        captureSessionTail: () => "mock tail",
        stopProviderSession: (name) => {
          stopped.push(name);
          return true;
        },
      },
    });

    assert.equal(result.provider, "codex");
    assert.equal(result.fallbackUsed, true);
    assert.deepEqual(launched, ["claude", "codex"]);
    assert.deepEqual(stopped, ["releaselog-editorial-weekly-claude", "releaselog-editorial-weekly-codex"]);
    assert.equal(result.providerAttempts.length, 2);
    assert.equal(result.providerAttempts[0].status, "failed");
    assert.match(result.providerAttempts[0].error, /unverified_release_id/);
    assert.equal(result.providerAttempts[1].status, "published");
    assert.ok(result.outboxPath.endsWith(".retry-1-codex.json"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runWeeklyEditorial skips cleanly with zero model calls when fewer than 3 releases exist", async () => {
  const dir = mkdtempSync(join(tmpdir(), "editorial-weekly-skip-"));
  let modelCalled = false;
  try {
    const receipt = await runWeeklyEditorial({
      root: dir,
      stateRoot: join(dir, "var/editorial-weekly"),
      apply: true,
      weekEnd: "2026-12-03",
      queryRunner: () => makeFixtureDbData(2),
      sessionOps: {
        commandExists: () => {
          modelCalled = true;
          return true;
        },
      },
    });
    assert.equal(receipt.ok, true);
    assert.equal(receipt.status, "skipped_insufficient_releases");
    assert.equal(receipt.noModelRequest, true);
    assert.equal(modelCalled, false);
    const lastRunPath = join(dir, "var/editorial-weekly/last-run.json");
    assert.equal(existsSync(lastRunPath), true);
    assert.equal(statSync(lastRunPath).mode & 0o777, 0o600);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runWeeklyEditorial --dry-run builds grounding packet with takes count and atomic 0600 receipt with zero model calls", async () => {
  const dir = mkdtempSync(join(tmpdir(), "editorial-weekly-dryrun-"));
  try {
    const receipt = await runWeeklyEditorial({
      root: dir,
      stateRoot: join(dir, "var/editorial-weekly"),
      apply: false,
      weekEnd: "2026-12-03",
      queryRunner: () => makeFixtureDbData(4),
    });
    assert.equal(receipt.ok, true);
    assert.equal(receipt.mode, "dry_run");
    assert.equal(receipt.status, "dry_run_grounded");
    assert.equal(receipt.noModelRequest, true);
    assert.equal(receipt.grounding.releaseCount, 4);
    assert.equal(receipt.grounding.releasesWithTakeCount, 2);
    assert.equal(existsSync(receipt.grounding.contextPath), true);
    assert.equal(statSync(receipt.grounding.contextPath).mode & 0o777, 0o600);
    const lastRunPath = join(dir, "var/editorial-weekly/last-run.json");
    assert.equal(statSync(lastRunPath).mode & 0o777, 0o600);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runWeeklyEditorial --apply publishes via /api/cron/editorial, verifies /guides/<slug> & /feeds/editorial.xml, and fails closed to draft on soft warnings", async () => {
  const dir = mkdtempSync(join(tmpdir(), "editorial-weekly-apply-"));
  let postedPayloads = [];
  let feedCalls = 0;

  const makeGuideHtml = (slug, title) =>
    `<!doctype html><html><head><title>${title}</title></head><body><main data-slug="${slug}"><h1>${title}</h1>${"<p>Original editorial analysis paragraph.</p>".repeat(50)}</main></body></html>`;
  const makeEditorialFeed = (slug, includeSlug) => `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>ReleaseLog Editorial</title>
  <updated>2026-12-03T03:35:00.000Z</updated>
  <id>https://releaselog.site/feeds/editorial.xml</id>
  <entry>
    <title>${includeSlug ? "Weekly Briefing" : "Legacy Guide"}</title>
    <link href="https://releaselog.site/guides/${includeSlug ? slug : "claude-prompt-cache-boundaries"}" rel="alternate" type="text/html"/>
    <id>https://releaselog.site/guides/${includeSlug ? slug : "claude-prompt-cache-boundaries"}</id>
    <updated>2026-12-03T03:35:00.000Z</updated>
  </entry>
</feed>`;

  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    if (req.url === "/api/cron/editorial" && req.method === "POST") {
      assert.equal(req.headers.authorization, "Bearer synthetic-editorial-secret");
      const parsed = JSON.parse(body);
      postedPayloads.push(parsed);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true, slug: parsed.article.slug, status: parsed.article.status }));
      return;
    }
    if (req.url === "/feeds/editorial.xml") {
      feedCalls += 1;
      res.setHeader("content-type", "application/atom+xml; charset=utf-8");
      // First feed request omits slug to confirm retry convergence
      res.end(makeEditorialFeed("weekly-briefing-2026-12-03", feedCalls >= 4));
      return;
    }
    if (req.url === "/guides/weekly-briefing-2026-12-03") {
      res.setHeader("content-type", "text/html; charset=utf-8");
      const last = postedPayloads.at(-1)?.article;
      res.end(makeGuideHtml("weekly-briefing-2026-12-03", last?.title || "Weekly AI Briefing"));
      return;
    }
    res.statusCode = 404;
    res.end("not found");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const tunnelYaml = join(dir, "tunnel.yml");
  writeFileSync(
    tunnelYaml,
    `ingress:\n  - hostname: releaselog.site\n    service: ${baseUrl}\n  - service: http_status:404\n`,
    "utf8",
  );

  const dbData = makeFixtureDbData(4);
  const packet = buildGroundingPacket({ window: computeWeekWindow("2026-12-03"), dbData });

  try {
    // 1. Clean publish + live verification
    const pubReceipt = await runWeeklyEditorial({
      root: dir,
      stateRoot: join(dir, "var/editorial-weekly"),
      apply: true,
      weekEnd: "2026-12-03",
      runId: "run-live-pub",
      localBaseUrl: baseUrl,
      tunnelConfigPath: tunnelYaml,
      publicUrl: baseUrl,
      cronSecret: "synthetic-editorial-secret",
      verifyAttempts: 3,
      verifyDelayMs: 10,
      queryRunner: () => dbData,
      sessionOps: {
        commandExists: () => true,
        restartProviderSessionWithPrompt: async (provider, prompt) => {
          const outboxPath = prompt.match(/to ([^\s]+\.json)/)[1];
          writeFileSync(outboxPath, JSON.stringify(makeValidWeeklyOutbox(packet, { runId: "run-live-pub", provider })), "utf8");
          return { provider, sessionName: "releaselog-editorial-weekly-claude" };
        },
        waitForOutboxFile: async (outboxPath) => JSON.parse(readFileSync(outboxPath, "utf8")),
        captureSessionTail: () => "",
        stopProviderSession: () => true,
      },
    });

    assert.equal(pubReceipt.ok, true, JSON.stringify(pubReceipt));
    assert.equal(pubReceipt.status, "published");
    assert.equal(pubReceipt.publicOrigin.source, "tunnel_config");
    assert.equal(pubReceipt.liveVerification.ok, true);
    assert.equal(pubReceipt.liveVerification.checks.length, 6);
    assert.equal(postedPayloads[0].article.status, "published");
    assert.equal(postedPayloads[0].article.slug, "weekly-briefing-2026-12-03");
    assert.equal(postedPayloads[0].article.genre, "weekly-briefing");
    assert.ok(postedPayloads[0].article.zh.sections.length === 4);

    // 2. Soft warning -> fail-closed status="draft" (skips public live verification)
    const draftReceipt = await runWeeklyEditorial({
      root: dir,
      stateRoot: join(dir, "var/editorial-weekly"),
      apply: true,
      weekEnd: "2026-12-03",
      runId: "run-live-draft",
      localBaseUrl: baseUrl,
      tunnelConfigPath: tunnelYaml,
      publicUrl: baseUrl,
      cronSecret: "synthetic-editorial-secret",
      queryRunner: () => dbData,
      sessionOps: {
        commandExists: () => true,
        restartProviderSessionWithPrompt: async (provider, prompt) => {
          const outboxPath = prompt.match(/to ([^\s]+\.json)/)[1];
          const outbox = makeValidWeeklyOutbox(packet, { runId: "run-live-draft", provider });
          outbox.article.keyTakeaways = ["Only one takeaway"];
          writeFileSync(outboxPath, JSON.stringify(outbox), "utf8");
          return { provider, sessionName: "releaselog-editorial-weekly-claude" };
        },
        waitForOutboxFile: async (outboxPath) => JSON.parse(readFileSync(outboxPath, "utf8")),
        captureSessionTail: () => "",
        stopProviderSession: () => true,
      },
    });
    assert.equal(draftReceipt.ok, true);
    assert.equal(draftReceipt.status, "draft");
    assert.equal(postedPayloads[1].article.status, "draft");
    assert.equal(draftReceipt.liveVerification.skipped, true);
    assert.equal(draftReceipt.liveVerification.reason, "published_as_draft");

    // 3. Refuse non-loopback publish endpoint so CRON_SECRET never leaks remotely
    await assert.rejects(
      () => publishWeeklyArticle(postedPayloads[0].article, { localBaseUrl: "https://remote.example", cronSecret: "secret" }),
      /editorial_api_must_be_loopback/,
    );
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("inspectGuidePageResponse and inspectEditorialFeedResponse detect missing markers and broken feeds", () => {
  const htmlOk = inspectGuidePageResponse({
    url: "https://releaselog.site/guides/weekly-briefing-2026-12-03",
    status: 200,
    contentType: "text/html; charset=utf-8",
    body: `<!doctype html><html><head><title>Weekly Briefing</title></head><body><h1>Weekly Briefing</h1>${"<p>Paragraph.</p>".repeat(80)}</body></html>`,
    expectedTitle: "Weekly Briefing",
    expectedSlug: "weekly-briefing-2026-12-03",
  });
  assert.equal(htmlOk.ok, true);

  const htmlMissing = inspectGuidePageResponse({
    url: "https://releaselog.site/guides/weekly-briefing-2026-12-03",
    status: 200,
    contentType: "text/html",
    body: `<!doctype html><html><head><title>Other Page</title></head><body>${"<p>Unrelated content.</p>".repeat(80)}</body></html>`,
    expectedTitle: "Weekly Briefing",
    expectedSlug: "weekly-briefing-2026-12-03",
  });
  assert.equal(htmlMissing.ok, false);
  assert.ok(htmlMissing.reasons.includes("missing_article_marker"));

  const feedBad = inspectEditorialFeedResponse({
    url: "https://releaselog.site/feeds/editorial.xml",
    status: 200,
    contentType: "application/atom+xml",
    body: `<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>https://releaselog.site/guides/other</id></entry></feed>`,
    expectedSlug: "weekly-briefing-2026-12-03",
  });
  assert.equal(feedBad.ok, false);
  assert.ok(feedBad.reasons.includes("missing_slug:weekly-briefing-2026-12-03"));
});

test("runWeeklyEditorial supports offline --outbox-file validation and surfaces verification_failed when public feed misses slug", async () => {
  const dir = mkdtempSync(join(tmpdir(), "editorial-weekly-verify-fail-"));
  const dbData = makeFixtureDbData(4);
  const packet = buildGroundingPacket({ window: computeWeekWindow("2026-12-03"), dbData });
  const outboxPath = join(dir, "sample-outbox.json");
  writeFileSync(outboxPath, JSON.stringify(makeValidWeeklyOutbox(packet, { runId: "offline-1" })), "utf8");

  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    if (req.url === "/api/cron/editorial" && req.method === "POST") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true, slug: "weekly-briefing-2026-12-03", status: "published" }));
      return;
    }
    if (req.url === "/feeds/editorial.xml") {
      res.setHeader("content-type", "application/atom+xml; charset=utf-8");
      res.end(`<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>https://releaselog.site/guides/old-guide</id></entry></feed>`);
      return;
    }
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(`<!doctype html><html><head><title>Weekly Briefing</title></head><body><main>weekly-briefing-2026-12-03${"<p>Body.</p>".repeat(80)}</main></body></html>`);
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const offline = await runWeeklyEditorial({
      root: dir,
      stateRoot: join(dir, "var/editorial-weekly"),
      apply: false,
      weekEnd: "2026-12-03",
      outboxFile: outboxPath,
      queryRunner: () => dbData,
    });
    assert.equal(offline.ok, true);
    assert.equal(offline.status, "dry_run_validated_published");
    assert.equal(offline.noModelRequest, true);

    const failedVerify = await runWeeklyEditorial({
      root: dir,
      stateRoot: join(dir, "var/editorial-weekly"),
      apply: true,
      weekEnd: "2026-12-03",
      runId: "run-verify-fail",
      localBaseUrl: baseUrl,
      publicOriginUrl: baseUrl,
      publicUrl: baseUrl,
      cronSecret: "synthetic-editorial-secret",
      verifyAttempts: 2,
      verifyDelayMs: 5,
      queryRunner: () => dbData,
      sessionOps: {
        commandExists: () => true,
        restartProviderSessionWithPrompt: async (provider, prompt) => {
          const target = prompt.match(/to ([^\s]+\.json)/)[1];
          writeFileSync(target, JSON.stringify(makeValidWeeklyOutbox(packet, { runId: "run-verify-fail", provider })), "utf8");
          return { provider, sessionName: "releaselog-editorial-weekly-claude" };
        },
        waitForOutboxFile: async (target) => JSON.parse(readFileSync(target, "utf8")),
        captureSessionTail: () => "",
        stopProviderSession: () => true,
      },
    });
    assert.equal(failedVerify.ok, false);
    assert.equal(failedVerify.status, "verification_failed");
    assert.ok(failedVerify.liveVerification.failedChecks.includes("public_site_editorial_feed"));
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
