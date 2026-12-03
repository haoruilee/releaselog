import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { XMLParser } from "fast-xml-parser";
import {
  discoverXmlSitemapEntries,
  enrichFeedEntryTitle,
  extractDatedReleaseSections,
  extractFeedBody,
  extractXmlText,
  inferPublishedAtFromResult,
  stripHtml,
} from "../lib/source-parsers.mjs";

const rootDir = path.resolve(import.meta.dirname, "..");

test("source-registry.json is valid and has expected fixed entries", () => {
  const registry = JSON.parse(readFileSync(path.join(rootDir, "data", "source-registry.json"), "utf8"));
  assert.ok(Array.isArray(registry.sources) && registry.sources.length >= 25);

  const byId = new Map();
  for (const src of registry.sources) {
    assert.ok(typeof src.id === "string" && src.id.length > 0);
    assert.ok(!byId.has(src.id), `duplicate source id: ${src.id}`);
    byId.set(src.id, src);
    assert.ok(["feed", "github_releases", "sitemap", "page_change", "browser_page"].includes(src.type));
    assert.doesNotThrow(() => new URL(src.url));
    if (src.config?.linkPattern) {
      assert.doesNotThrow(() => new RegExp(src.config.linkPattern));
    }
  }

  // Disabled obsolete / redundant sources
  assert.equal(byId.get("claude-product:claudedevs-x-usage-reset-2026-05-15")?.enabled, false);
  assert.equal(byId.get("xai-team:news:grok-build-cli")?.enabled, false);
  assert.equal(byId.get("google-deepmind-team:brand")?.enabled, false);

  // Reduced vllm polling interval
  assert.equal(byId.get("vllm-team:brand")?.pollIntervalSeconds, 600);

  // Fixed broken sources
  const claudeArticles = byId.get("claude-product:blog-sitemap");
  assert.equal(claudeArticles.url, "https://claude.com/resources/articles");
  const claudeRe = new RegExp(claudeArticles.config.linkPattern);
  assert.equal(claudeRe.test("https://claude.com/resources/articles/new-ways-to-build-with-claude-on-aws"), true);
  assert.equal(claudeRe.test("https://claude.com/resources/articles/rss.xml"), false);

  const lmsys = byId.get("radixark-team:lmsys-blog");
  const lmsysRe = new RegExp(lmsys.config.linkPattern);
  assert.equal(lmsysRe.test("https://www.lmsys.org/blog/2026-12-02-paged-experts"), true);
  assert.equal(lmsysRe.test("https://lmsys.org/blog/2026-12-02-paged-experts"), true);

  const xaiGrok = byId.get("xai-team:sitemap");
  assert.equal(xaiGrok.url, "https://grok.com/news");
  const grokRe = new RegExp(xaiGrok.config.linkPattern);
  assert.equal(grokRe.test("https://grok.com/news/grok-bot-small-business-connectors"), true);
  assert.equal(grokRe.test("https://grok.com/news"), false);

  const vertex = byId.get("google-deepmind-team:vertex-release-notes");
  assert.equal(vertex.type, "feed");
  assert.equal(vertex.url, "https://docs.cloud.google.com/feeds/gemini-enterprise-agent-platform-release-notes.xml");
});

test("Atom feed content object extraction strips HTML and enriches bare-date title without altering plain RSS strings", () => {
  const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "", trimValues: true });
  const atomXml = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <title>December 02, 2026</title>
    <updated>2026-12-02T00:00:00-08:00</updated>
    <link rel="alternate" href="https://docs.cloud.google.com/gemini-enterprise-agent-platform/release-notes#December_02_2026"/>
    <content type="html"><![CDATA[<h3>Fixed</h3><p><strong>CodeMender updates (v0.25.0)</strong></p><p>Deep scan progress tracking &amp; guardrails.</p>]]></content>
  </entry>
</feed>`;
  const parsedAtom = parser.parse(atomXml);
  const entry = parsedAtom.feed.entry;
  const body = extractFeedBody(entry);
  assert.ok(!body.includes("[object Object]"));
  assert.ok(body.includes("CodeMender updates (v0.25.0)"));
  assert.ok(body.includes("tracking & guardrails."));
  const title = enrichFeedEntryTitle(extractXmlText(entry.title), body);
  assert.ok(title.startsWith("December 02, 2026 — Fixed CodeMender updates (v0.25.0)"));

  // Plain RSS string body remains byte-for-byte identical
  const rssEntry = {
    title: "How agents are reshaping software engineering",
    description: '<img src="https://example.com/hero.png">Summary text',
  };
  assert.equal(extractFeedBody(rssEntry), '<img src="https://example.com/hero.png">Summary text');
  assert.equal(
    enrichFeedEntryTitle(extractXmlText(rssEntry.title), extractFeedBody(rssEntry)),
    "How agents are reshaping software engineering",
  );
});

test("DeepSeek ISO Date: YYYY-MM-DD changelog sections extract newest entries and ignore TOC duplicates", () => {
  const html = `
    <main>
      <h1>Change Log</h1>
      <h2>Date: 2026-11-13</h2>
      <h3>Releasing the full suite of application APIs</h3>
      <p>Today we open web search, file input, URL reading and safety APIs to developers.</p>
      <h2>Date: 2026-10-17</h2>
      <h3>Opening up the in-house search API</h3>
      <p>DeepSeek-V4.1-Flash-1017 Update with improved tool calling.</p>
      <aside>Date: 2026-11-13 Date: 2026-10-17</aside>
    </main>`;
  const sections = extractDatedReleaseSections(html, stripHtml(html), {
    maxSections: 12,
    sectionFormat: "iso_date_headings",
  });
  assert.equal(sections.length, 2);
  assert.equal(sections[0].publishedDate, "2026-11-13");
  assert.ok(sections[0].title.includes("2026-11-13 — Releasing the full suite of application APIs"));
  assert.equal(sections[1].publishedDate, "2026-10-17");
  assert.ok(sections[1].title.includes("2026-10-17 — Opening up the in-house search API"));
});

test("OpenAI changelog.md markdown_month_year sections extract month/day entries with parent year", () => {
  const md = `# Changelog

## November, 2026

### Nov 24

Update · Model: chat-latest

Updated the **chat-latest** snapshot for ChatGPT.

### Nov 19

Feature · Model: gpt-live-1.1

[GPT-Live-1.1](https://developers.openai.com/api/docs/models/gpt-live-1.1) improves voice conversations.

## October, 2026

### Oct 5

Feature · Responses API updates.
`;
  const sections = extractDatedReleaseSections(md, md, {
    maxSections: 12,
    sectionFormat: "markdown_month_year",
  });
  assert.equal(sections.length, 3);
  assert.equal(sections[0].publishedDate, "2026-11-24");
  assert.ok(sections[0].title.includes("November 24, 2026 — Update"));
  assert.equal(sections[1].publishedDate, "2026-11-19");
  assert.ok(sections[1].title.includes("November 19, 2026 — Feature"));
  assert.equal(sections[2].publishedDate, "2026-10-05");
});

test("docs.grok.com month_year_headings sections track current and previous years", () => {
  const html = `<main>
    <h2 id="november"><a href="#november">November</a></h2>
    <div><div class="relative">November 19<span class="dot"></span></div><div><h3>grok-build-0.1 end of life</h3><p>Reached end of life on API.</p></div></div>
    <div><div class="relative">November 2<span class="dot"></span></div><div><h3>grok-imagine-image-quality retired</h3><p>Migrated to 2.0-low.</p></div></div>
    <h2 id="december-2025"><a href="#december-2025">December 2025</a></h2>
    <div><div class="relative">Dec 12<span class="dot"></span></div><div><h3>Grok 2 update</h3><p>Older release note.</p></div></div>
  </main>`;
  const sections = extractDatedReleaseSections(html, stripHtml(html), {
    maxSections: 8,
    sectionFormat: "month_year_headings",
    referenceDate: new Date("2026-12-03T00:00:00.000Z"),
  });
  assert.equal(sections.length, 3);
  assert.equal(sections[0].publishedDate, "2026-11-19");
  assert.ok(sections[0].title.includes("grok-build-0.1 end of life"));
  assert.equal(sections[1].publishedDate, "2026-11-02");
  assert.equal(sections[2].publishedDate, "2025-12-12");
});

test("inferPublishedAtFromResult extracts <time datetime>, short dates, URL slugs, and sitemap lastmod fallback", () => {
  const grokHtml = `<html><body><time dateTime="2026-12-02">2 Dec 2026</time><h1>Grok Bot</h1><p>Earlier launched May 14, 2026.</p></body></html>`;
  assert.equal(
    inferPublishedAtFromResult({ body: grokHtml, finalUrl: "https://grok.com/news/grok-bot" }, stripHtml(grokHtml), {
      preferStructuredDate: true,
    }),
    "2026-12-02T00:00:00.000Z",
  );

  const deepseekHtml = `<html><body><h1>Full App API</h1><p>No prose English month here.</p></body></html>`;
  assert.equal(
    inferPublishedAtFromResult(
      { body: deepseekHtml, finalUrl: "https://api-docs.deepseek.com/news/news261113/" },
      stripHtml(deepseekHtml),
      { preferStructuredDate: true },
    ),
    "2026-11-13T00:00:00.000Z",
  );

  const fallbackHtml = `<html><body><h1>Announcement</h1><p>Body without date.</p></body></html>`;
  assert.equal(
    inferPublishedAtFromResult({ body: fallbackHtml, finalUrl: "https://example.com/post" }, stripHtml(fallbackHtml), {
      fallbackPublishedAt: "2026-11-30",
    }),
    "2026-11-30T00:00:00.000Z",
  );
});

test("discoverXmlSitemapEntries sorts descending by URL when sortByUrlDesc is enabled and lastmod is absent", () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>https://api-docs.deepseek.com/news/news251201/</loc></url>
  <url><loc>https://api-docs.deepseek.com/news/news260910/</loc></url>
  <url><loc>https://api-docs.deepseek.com/news/news261113/</loc></url>
</urlset>`;
  const entries = discoverXmlSitemapEntries(
    xml,
    (u) => /^https:\/\/api-docs\.deepseek\.com\/news\/news2[5-9]\d{4}\/?$/.test(u),
    { sortByUrlDesc: true },
  );
  assert.deepEqual(
    entries.map((e) => e.url),
    [
      "https://api-docs.deepseek.com/news/news261113/",
      "https://api-docs.deepseek.com/news/news260910/",
      "https://api-docs.deepseek.com/news/news251201/",
    ],
  );
});

test("Tier-1 entity expansion is wired consistently across registry, load-entities, avatars, entity-metas, and source-registry", () => {
  const newEntities = [
    "meta-ai-team",
    "bytedance-seed-team",
    "minimax-team",
    "moonshot-team",
    "zai-team",
    "nvidia-ai-team",
    "huggingface-team",
    "cognition-team",
  ];
  const entityReg = JSON.parse(readFileSync(path.join(rootDir, "data", "entity-registry.json"), "utf8"));
  const entityMetas = JSON.parse(readFileSync(path.join(rootDir, "data", "entity-metas.json"), "utf8"));
  const loadEntitiesTs = readFileSync(path.join(rootDir, "data", "load-entities.ts"), "utf8");
  const sourceReg = JSON.parse(readFileSync(path.join(rootDir, "data", "source-registry.json"), "utf8"));
  const sourcesById = new Map(sourceReg.sources.map((s) => [s.id, s]));

  assert.equal(entityReg.entities.length, 19);
  assert.equal(entityMetas.length, 19);

  for (const id of newEntities) {
    const filename = `${id}.json`;
    assert.ok(entityReg.entities.includes(filename), `entity-registry missing ${filename}`);
    assert.ok(loadEntitiesTs.includes(`"${filename}"`), `load-entities.ts missing ${filename}`);
    assert.ok(existsSync(path.join(rootDir, "public", "data", `${id}-releases.json`)), `missing generated releases JSON for ${id}`);

    const entity = JSON.parse(readFileSync(path.join(rootDir, "data", "entities", filename), "utf8"));
    assert.equal(entity.id, id);
    assert.ok(Array.isArray(entity.releases) && entity.releases.length >= 4, `${id} should have curated 2026 seed releases`);
    const avatar = entity.members?.[0]?.avatar;
    assert.ok(typeof avatar === "string" && avatar.startsWith("/avatars/"), `${id} missing avatar path`);
    assert.ok(existsSync(path.join(rootDir, "public", avatar.slice(1))), `missing avatar file ${avatar}`);

    // Every new entity with brandUrl must have an explicit :brand entry so getSourceRegistry does not emit noisy defaults
    const brandSource = sourcesById.get(`${id}:brand`);
    assert.ok(brandSource, `source-registry.json missing explicit ${id}:brand`);
    assert.ok(brandSource.pollIntervalSeconds >= 600, `${id}:brand pollIntervalSeconds must be >= 600`);
  }

  // Verify the 8 existing-entity sub-sources + 16 new-entity sources = 24 new sources
  const newSourceIds = [
    "claude-product:claude-code-changelog",
    "openai-team:codex-releases",
    "google-deepmind-team:dev-tools-rss",
    "google-deepmind-team:gemini-cli-releases",
    "xai-team:grok-build-changelog",
    "radixark-team:blog",
    "radixark-team:miles-releases",
    "mistral-team:vibe-releases",
    "meta-ai-team:brand",
    "meta-ai-team:dev-blog",
    "bytedance-seed-team:brand",
    "minimax-team:brand",
    "moonshot-team:brand",
    "moonshot-team:kimi-code-whats-new",
    "zai-team:brand",
    "zai-team:docs-models",
    "nvidia-ai-team:brand",
    "nvidia-ai-team:tensorrt-llm-releases",
    "huggingface-team:brand",
    "huggingface-team:transformers-releases",
    "huggingface-team:hub-releases",
    "cognition-team:brand",
    "cognition-team:devin-release-notes",
    "cognition-team:desktop-changelog",
  ];
  for (const sid of newSourceIds) {
    const src = sourcesById.get(sid);
    assert.ok(src, `missing new source ${sid}`);
    assert.ok(src.pollIntervalSeconds >= 600, `${sid} should poll at >= 600s`);
    // All newly added GitHub release sources must use releases.atom feed, never unauthenticated github_releases API
    if (src.url.includes("github.com/")) {
      assert.equal(src.type, "feed", `${sid} must use Atom feed to avoid api.github.com 60/hr unauthenticated limit`);
      assert.ok(src.url.endsWith("/releases.atom"), `${sid} must end with /releases.atom`);
    }
  }

  // Verify regexes filter out unwanted pages cleanly
  const cursorRe = new RegExp(sourcesById.get("xai-team:grok-build-changelog").config.linkPattern);
  assert.equal(cursorRe.test("https://cursor.com/changelog/voice-chat"), true);
  assert.equal(cursorRe.test("https://cursor.com/changelog/page/2"), false);

  const seedRe = new RegExp(sourcesById.get("bytedance-seed-team:brand").config.linkPattern);
  assert.equal(seedRe.test("https://seed.bytedance.com/blog/more-realistic-images-more-stable-editing-across-100-rounds-introducing-seedream-5-5"), true);
  assert.equal(seedRe.test("https://seed.bytedance.com/blog/bytedance-seed-2027-foundation-model-campus-recruitment-is-now-open-internships-included"), false);
  assert.equal(seedRe.test("https://seed.bytedance.com/blog/seed-alignment-preparedness-team-looking-for-global-talents"), false);

  const hfRe = new RegExp(sourcesById.get("huggingface-team:brand").config.linkPattern);
  assert.equal(hfRe.test("https://huggingface.co/blog/agentic-evals"), true);
  assert.equal(hfRe.test("https://huggingface.co/blog/allenai/molmoweb2"), false);
  assert.equal(hfRe.test("https://huggingface.co/blog/community"), false);
  assert.equal(hfRe.test("https://huggingface.co/blog/feed.xml"), false);
});

test("Z.ai markdown_iso_bold sections parse bold ISO date headings cleanly", () => {
  const md = `# New Released

## Models

**2026-08-26**

GLM-5.3-Flash

* Native visual capabilities for GUI and coding loops.

**2026-08-18**

GLM-5.3

* Stronger coding capabilities across Terminal Bench 3.0.

**2026-06-16**

GLM-5.2

* Supports 1M lossless context window for long-horizon engineering tasks.
`;
  const sections = extractDatedReleaseSections(md, md, {
    maxSections: 12,
    sectionFormat: "markdown_iso_bold",
  });
  assert.equal(sections.length, 3);
  assert.equal(sections[0].publishedDate, "2026-08-26");
  assert.ok(sections[0].title.includes("2026-08-26 — GLM-5.3-Flash"));
  assert.equal(sections[1].publishedDate, "2026-08-18");
  assert.ok(sections[1].title.includes("2026-08-18 — GLM-5.3"));
  assert.equal(sections[2].publishedDate, "2026-06-16");
});

test("inferPublishedAtFromResult extracts inline ISO/dot-ISO dates (Seed, Cognition) and JSON-LD dateModified (Kimi)", () => {
  const cognitionHtml = `<html><body><h1>Introducing SWE-2.1</h1><p>By The Cognition Team 2026.11.24 We are releasing SWE-2.1.</p></body></html>`;
  assert.equal(
    inferPublishedAtFromResult(
      { body: cognitionHtml, finalUrl: "https://cognition.com/blog/swe-2-1" },
      stripHtml(cognitionHtml),
      { preferStructuredDate: true },
    ),
    "2026-11-24T00:00:00.000Z",
  );

  const seedHtml = `<html><body><h1>Introducing Seedream 5.5</h1><div>2026-11-09</div><p>More realistic images.</p></body></html>`;
  assert.equal(
    inferPublishedAtFromResult(
      { body: seedHtml, finalUrl: "https://seed.bytedance.com/en/blog/seedream-5-5" },
      stripHtml(seedHtml),
      { preferStructuredDate: true },
    ),
    "2026-11-09T00:00:00.000Z",
  );

  const kimiHtml = `<html><head><script type="application/ld+json">{"@type":"Article","dateModified":"2026-10-24"}</script></head><body><h1>Introducing Kimi K3.1 Pro</h1><p>Advancing open intelligence.</p></body></html>`;
  assert.equal(
    inferPublishedAtFromResult(
      { body: kimiHtml, finalUrl: "https://www.kimi.com/en/blog/kimi-k3-1-pro" },
      stripHtml(kimiHtml),
      { preferStructuredDate: true },
    ),
    "2026-10-24T00:00:00.000Z",
  );
});
