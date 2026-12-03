import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT_URL = new URL('../', import.meta.url);

export const EDITORIAL_GENRES = Object.freeze([
  'guide',
  'field-note',
  'commentary',
  'data-briefing',
  'weekly-briefing',
]);

export const EDITORIAL_SECTION_KINDS = Object.freeze([
  'documented',
  'analysis',
  'example',
  'checklist',
  'observed',
  'data',
  'commentary',
  'comparison',
]);

const LEGACY_SECTION_KINDS = new Set([
  'documented',
  'analysis',
  'example',
  'checklist',
  'observed',
]);

const LEGACY_ENTITY_IDS = new Set(['api-team', 'claude-product', 'vllm-team']);
const LEGACY_HOSTS = new Set([
  'platform.claude.com',
  'code.claude.com',
  'docs.vllm.ai',
  'github.com',
  'releaselog.site',
]);

const EXCLUDED_THIRD_PARTY_HOSTS = new Set([
  'techcrunch.com',
  'siliconangle.com',
  'luma.com',
  'www.accel.com',
]);

const SUPPLEMENTAL_OFFICIAL_HOSTS = [
  'aistudio.google.com',
  'vllm.ai',
  'releaselog.site',
];

export const BANNED_EDITORIAL_CLAIMS_RE =
  /we measured|our benchmark results|guaranteed approval|passed (?:the )?adsense/i;

export const BANNED_AI_SLOP_EN_RE =
  /\bin today['’]s rapidly evolving\b|\bit is worth noting\b|\bneedless to say\b|\bundeniably\b|\bin conclusion\s*,|\bgame[- ]changer\b|\bparadigm shift\b|\bdelve into\b|\bunderscores the importance\b|\bempowers teams to\b/i;

export const BANNED_AI_SLOP_EN_ENUM_RE =
  /\bfirst,\s[\s\S]*?\bsecond,\s[\s\S]*?\bfinally\b/i;

export const BANNED_AI_SLOP_ZH_RE =
  /说白了|意味着什么|这意味着|本质上|换句话说|不可否认|综上所述|总的来说|值得注意的是|不难发现|赋能|抓手|打造闭环|闭环|让我们来看看|在当今[^。！？\n]{0,24}的时代|随着[^。！？\n]{0,24}的[^。！？\n]{0,6}发展/;

export const BANNED_AI_SLOP_ZH_ENUM_RE = /首先[\s\S]*?其次/;

export const FUTURE_TREND_EN_HEADING_RE =
  /\b(?:outlook|trends?|future|trajectory|signals?\s+to\s+watch|next\s+\d|6[–-]12\s+months?)\b/i;

export const FUTURE_TREND_ZH_HEADING_RE = /趋势|展望|未来|观察信号|演进方向/;

const CJK_RE = /[\u4e00-\u9fff\u3400-\u4dbf]/;
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function stripCodeAndUrls(text) {
  return String(text ?? '')
    .replace(/`[^`]*`/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ');
}

function assertNoAiSlopEn(article) {
  const fields = [
    ['title', article.title],
    ['description', article.description],
    ...(article.keyTakeaways || []).map((t, i) => [`keyTakeaways[${i}]`, t]),
    ...article.sections.flatMap((s, si) => [
      [`sections[${si}].heading`, s.heading],
      ...s.paragraphs.map((p, pi) => [`sections[${si}].paragraphs[${pi}]`, p]),
      ...(s.items || []).map((it, ii) => [`sections[${si}].items[${ii}]`, it]),
    ]),
  ];
  for (const [label, text] of fields) {
    const cleaned = stripCodeAndUrls(text);
    const hit = cleaned.match(BANNED_AI_SLOP_EN_RE);
    assert(
      !hit,
      `Banned EN AI-slop phrase "${hit?.[0]}" in ${article.slug}.${label}`,
    );
  }
  const enumBlocks = [
    ['keyTakeaways', (article.keyTakeaways || []).join('\n')],
    ...article.sections.map((s, si) => [
      `sections[${si}]`,
      [...s.paragraphs, ...(s.items || [])].join('\n'),
    ]),
  ];
  for (const [label, block] of enumBlocks) {
    const cleaned = stripCodeAndUrls(block);
    assert(
      !BANNED_AI_SLOP_EN_ENUM_RE.test(cleaned),
      `Banned EN AI-slop enumeration ("First... Second... Finally") in ${article.slug}.${label}`,
    );
  }
}

function assertNoAiSlopZh(article) {
  const zh = article.zh;
  const allFields = [
    ['zh.title', zh.title],
    ['zh.description', zh.description],
    ...(zh.keyTakeaways || []).map((t, i) => [`zh.keyTakeaways[${i}]`, t]),
    ...zh.sections.flatMap((s, si) => [
      [`zh.sections[${si}].heading`, s.heading],
      ...s.paragraphs.map((p, pi) => [`zh.sections[${si}].paragraphs[${pi}]`, p]),
      ...(s.items || []).map((it, ii) => [`zh.sections[${si}].items[${ii}]`, it]),
    ]),
  ];
  for (const [label, text] of allFields) {
    const cleaned = stripCodeAndUrls(text);
    const hit = cleaned.match(BANNED_AI_SLOP_ZH_RE);
    assert(
      !hit,
      `Banned ZH AI-slop phrase "${hit?.[0]}" in ${article.slug}.${label}`,
    );
  }
  if (Array.isArray(zh.dataTables)) {
    const tableCleaned = stripCodeAndUrls(collectTableText(zh.dataTables));
    const hit = tableCleaned.match(BANNED_AI_SLOP_ZH_RE);
    assert(
      !hit,
      `Banned ZH AI-slop phrase "${hit?.[0]}" in ${article.slug}.zh.dataTables`,
    );
  }
  const enumBlocks = [
    ['zh.keyTakeaways', (zh.keyTakeaways || []).join('\n')],
    ...zh.sections.map((s, si) => [
      `zh.sections[${si}]`,
      [...s.paragraphs, ...(s.items || [])].join('\n'),
    ]),
  ];
  for (const [label, block] of enumBlocks) {
    const cleaned = stripCodeAndUrls(block);
    assert(
      !BANNED_AI_SLOP_ZH_ENUM_RE.test(cleaned),
      `Banned ZH AI-slop enumeration ("首先...其次...最后") in ${article.slug}.${label}`,
    );
  }
  const zhProseFields = [
    ...(zh.keyTakeaways || []).map((t, i) => [`zh.keyTakeaways[${i}]`, t]),
    ...zh.sections.flatMap((s, si) => [
      ...s.paragraphs.map((p, pi) => [`zh.sections[${si}].paragraphs[${pi}]`, p]),
      ...(s.items || []).map((it, ii) => [`zh.sections[${si}].items[${ii}]`, it]),
    ]),
  ];
  for (const [label, text] of zhProseFields) {
    const cleaned = stripCodeAndUrls(text);
    assert(
      !/——/.test(cleaned),
      `Decorative "——" found in ZH prose at ${article.slug}.${label}`,
    );
    assert(
      !/：/.test(cleaned),
      `Prose full-width colon "：" found in ZH prose at ${article.slug}.${label}`,
    );
  }
  if (typeof zh.description === 'string') {
    const descCleaned = stripCodeAndUrls(zh.description);
    assert(
      !/——/.test(descCleaned),
      `Decorative "——" found in ${article.slug}.zh.description`,
    );
  }
}

function readJson(relativePath) {
  return JSON.parse(readFileSync(new URL(relativePath, ROOT_URL), 'utf8'));
}

function extractLinkPatternHosts(pattern) {
  if (typeof pattern !== 'string') return [];
  const hosts = [];
  const matches = pattern.matchAll(/https:\/\/(?:\(\?:www\\\.\)\?)?([a-z0-9.-]+(?:\\\.[a-z0-9-]+)+)/gi);
  for (const m of matches) {
    const cleaned = m[1].replace(/\\\./g, '.').toLowerCase();
    if (cleaned) {
      hosts.push(cleaned);
      if (pattern.includes('(?:www\\.)?')) hosts.push(`www.${cleaned}`);
    }
  }
  return hosts;
}

let cachedRegistryMeta = null;

function loadRegistryMeta() {
  if (cachedRegistryMeta) return cachedRegistryMeta;

  const entityRegistry = readJson('data/entity-registry.json');
  assert(
    Array.isArray(entityRegistry.entities) && entityRegistry.entities.length > 0,
    'data/entity-registry.json must list tracked entities',
  );

  const entityIds = new Set();
  const hosts = new Set(SUPPLEMENTAL_OFFICIAL_HOSTS);
  const githubOrgs = new Set(['haoruilee']);

  for (const host of LEGACY_HOSTS) hosts.add(host);

  const registerUrl = (rawUrl) => {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) return;
    try {
      const url = new URL(rawUrl);
      if (url.protocol !== 'https:') return;
      const hostname = url.hostname.toLowerCase();
      if (EXCLUDED_THIRD_PARTY_HOSTS.has(hostname)) return;
      hosts.add(hostname);
      if (hostname === 'github.com') {
        const org = url.pathname.split('/').filter(Boolean)[0];
        if (org) githubOrgs.add(org.toLowerCase());
      }
    } catch {
      // Ignore malformed historical strings; validated separately by validate-data.cjs.
    }
  };

  const sourceRegistry = readJson('data/source-registry.json');
  for (const source of sourceRegistry.sources ?? []) {
    registerUrl(source.url);
    for (const h of extractLinkPatternHosts(source.config?.linkPattern)) {
      if (!EXCLUDED_THIRD_PARTY_HOSTS.has(h)) hosts.add(h);
    }
  }

  for (const filename of entityRegistry.entities) {
    const entity = readJson(`data/entities/${filename}`);
    assert(typeof entity.id === 'string' && entity.id.length > 0, `Missing entity id in ${filename}`);
    entityIds.add(entity.id);
    for (const release of entity.releases ?? []) {
      registerUrl(release.sourceUrl);
      for (const docUrl of release.docUrls ?? []) registerUrl(docUrl);
    }
  }

  cachedRegistryMeta = { entityIds, hosts, githubOrgs };
  return cachedRegistryMeta;
}

export function getValidEntityIds() {
  return new Set(loadRegistryMeta().entityIds);
}

export function getAllowedEditorialHosts() {
  return new Set(loadRegistryMeta().hosts);
}

export function getAllowedGithubOrgs() {
  return new Set(loadRegistryMeta().githubOrgs);
}

export function validateEditorialSource(source, options = {}) {
  const {
    legacy = false,
    allowedHosts = legacy ? LEGACY_HOSTS : getAllowedEditorialHosts(),
    allowedGithubOrgs = getAllowedGithubOrgs(),
    today = new Date().toISOString().slice(0, 10),
  } = options;

  assert(source && typeof source === 'object', 'Editorial source must be an object');
  assert(typeof source.id === 'string' && source.id.trim().length > 0, 'Editorial source requires an id');
  assert(typeof source.title === 'string' && source.title.trim().length > 3, `Editorial source ${source.id} requires a title`);
  assert(typeof source.url === 'string' && source.url.trim().length > 0, `Editorial source ${source.id} requires a url`);

  const url = new URL(source.url);
  const hostname = url.hostname.toLowerCase();
  assert(
    url.protocol === 'https:' && allowedHosts.has(hostname) && !url.username && !url.password,
    `Primary source ${source.id} must use an approved official HTTPS host (got ${source.url})`,
  );

  if (legacy) {
    if (hostname === 'github.com') {
      assert(
        /^\/haoruilee\/releaselog\/blob\/[a-f0-9]{7,40}\//.test(url.pathname) &&
          source.kind === 'project-record',
        'Project source must pin our repository revision',
      );
    }
    if (hostname === 'releaselog.site') {
      assert(
        url.pathname === '/research/editorial-field-checks-20261110.json' &&
          source.kind === 'experiment',
        'Legacy releaselog.site source must point to the recorded field-check fixture',
      );
    }
  } else if (hostname === 'github.com') {
    const org = (url.pathname.split('/').filter(Boolean)[0] || '').toLowerCase();
    assert(
      org && allowedGithubOrgs.has(org),
      `GitHub source ${source.id} must belong to a tracked official organization (got ${source.url})`,
    );
  }

  assert(
    typeof source.checked === 'string' &&
      ISO_DATE_RE.test(source.checked) &&
      source.checked <= today,
    `Invalid source-check date for ${source.id}: ${source.checked}`,
  );

  return source;
}

function validateDataTables(tables, label) {
  assert(Array.isArray(tables), `${label} must be an array`);
  for (let i = 0; i < tables.length; i++) {
    const table = tables[i];
    assert(table && typeof table === 'object', `${label}[${i}] must be an object`);
    assert(
      typeof table.caption === 'string' && table.caption.trim().length > 5,
      `${label}[${i}] requires a descriptive caption`,
    );
    assert(
      Array.isArray(table.headers) && table.headers.length >= 2,
      `${label}[${i}] requires at least two column headers`,
    );
    for (const h of table.headers) {
      assert(typeof h === 'string' && h.trim().length > 0, `${label}[${i}] has empty header`);
    }
    assert(
      Array.isArray(table.rows) && table.rows.length >= 2,
      `${label}[${i}] requires at least two rows`,
    );
    for (let r = 0; r < table.rows.length; r++) {
      const row = table.rows[r];
      assert(
        Array.isArray(row) && row.length === table.headers.length,
        `${label}[${i}].rows[${r}] column count must match headers (${table.headers.length})`,
      );
      for (const cell of row) {
        assert(typeof cell === 'string' && cell.trim().length > 0, `${label}[${i}].rows[${r}] contains empty cell`);
      }
    }
  }
}

function collectTableText(tables) {
  if (!Array.isArray(tables)) return '';
  return tables
    .flatMap((t) => [t.caption, ...(t.headers || []), ...(t.rows || []).flat()])
    .join(' ');
}

export function validateEditorialArticle(article, options = {}) {
  const {
    legacy = false,
    sourceMap: providedSourceMap = null,
    allowedHosts = legacy ? LEGACY_HOSTS : getAllowedEditorialHosts(),
    allowedGithubOrgs = getAllowedGithubOrgs(),
    validEntityIds = legacy ? LEGACY_ENTITY_IDS : getValidEntityIds(),
    evidence = null,
    today = new Date().toISOString().slice(0, 10),
    seenSlugs = null,
    requireZh = !legacy,
    requireFutureTrend = false,
    checkAiSlop = !legacy,
    minWords = 400,
    maxWords = legacy ? 1000 : 1800,
  } = options;

  assert(article && typeof article === 'object', 'Editorial article must be an object');
  assert(
    typeof article.slug === 'string' && SLUG_RE.test(article.slug),
    `Invalid guide slug: ${article.slug}`,
  );
  if (seenSlugs) {
    assert(!seenSlugs.has(article.slug), `Duplicate guide slug: ${article.slug}`);
    seenSlugs.add(article.slug);
  }

  const effectiveGenre = article.genre ?? 'guide';
  assert(
    EDITORIAL_GENRES.includes(effectiveGenre),
    `Invalid editorial genre for ${article.slug}: ${effectiveGenre}`,
  );
  if (!legacy) {
    assert(
      typeof article.genre === 'string' && EDITORIAL_GENRES.includes(article.genre),
      `Non-legacy article ${article.slug} must declare an explicit genre`,
    );
  }

  assert(
    typeof article.title === 'string' &&
      article.title.length > 15 &&
      article.title.length < 150 &&
      typeof article.description === 'string' &&
      article.description.length > 40,
    `Guide ${article.slug} needs a useful title and description`,
  );

  // Build effective sourceMap (supports shared bundle sourceMap and/or inline article.sources)
  const sourceMap = new Map(providedSourceMap ?? []);
  if (Array.isArray(article.sources)) {
    for (const src of article.sources) {
      validateEditorialSource(src, { legacy, allowedHosts, allowedGithubOrgs, today });
      if (!sourceMap.has(src.id)) {
        sourceMap.set(src.id, src);
      }
    }
  }

  assert(
    Array.isArray(article.sourceIds) &&
      article.sourceIds.length >= 2 &&
      article.sourceIds.every((id) => sourceMap.has(id)),
    `Guide ${article.slug} must cite at least two approved primary sources`,
  );

  assert(Array.isArray(article.entityIds), `Guide ${article.slug} entityIds must be an array`);
  assert(
    (effectiveGenre === 'field-note' || article.entityIds.length > 0) &&
      article.entityIds.every((id) => validEntityIds.has(id)),
    `Unknown or missing related release calendar in ${article.slug}`,
  );

  if (article.releaseIds !== undefined) {
    assert(
      Array.isArray(article.releaseIds) &&
        article.releaseIds.every((id) => typeof id === 'string' && id.trim().length > 0),
      `Guide ${article.slug} releaseIds must be an array of non-empty strings`,
    );
  }

  assert(
    typeof article.publishedAt === 'string' &&
      typeof article.reviewedAt === 'string' &&
      ISO_DATE_RE.test(article.publishedAt) &&
      ISO_DATE_RE.test(article.reviewedAt) &&
      article.publishedAt <= article.reviewedAt &&
      article.reviewedAt <= today,
    `Invalid editorial dates in ${article.slug}`,
  );

  if (effectiveGenre === 'field-note') {
    assert(evidence, `Field note ${article.slug} requires recorded evidence fixture`);
    assert(
      article.evidenceKeys?.length > 0 &&
        article.evidenceKeys.every((key) => evidence.groups[key]?.passed === true),
      `Field note ${article.slug} must link successful recorded checks`,
    );
    assert(
      article.evidenceScope?.length >= 60,
      `Field note ${article.slug} needs an explicit evidence scope`,
    );
    assert(
      article.sourceIds.includes('project-records'),
      `Field note ${article.slug} must link the published check record`,
    );
  }

  if (
    !legacy &&
    ['commentary', 'data-briefing', 'weekly-briefing'].includes(effectiveGenre)
  ) {
    assert(
      Array.isArray(article.keyTakeaways) &&
        article.keyTakeaways.length >= 3 &&
        article.keyTakeaways.every((t) => typeof t === 'string' && t.trim().length >= 20),
      `Article ${article.slug} must include at least 3 substantive keyTakeaways`,
    );
  } else if (article.keyTakeaways !== undefined) {
    assert(
      Array.isArray(article.keyTakeaways) &&
        article.keyTakeaways.every((t) => typeof t === 'string' && t.trim().length > 0),
      `Article ${article.slug} keyTakeaways must contain non-empty strings`,
    );
  }

  if (effectiveGenre === 'data-briefing') {
    assert(
      Array.isArray(article.dataTables) && article.dataTables.length >= 1,
      `Data briefing ${article.slug} must include at least one structured dataTable`,
    );
  }
  if (article.dataTables !== undefined) {
    validateDataTables(article.dataTables, `${article.slug}.dataTables`);
  }

  const maxSections = legacy ? 8 : 10;
  assert(
    Array.isArray(article.sections) &&
      article.sections.length >= 4 &&
      article.sections.length <= maxSections,
    `Article ${article.slug} must have 4..${maxSections} sections`,
  );

  const allowedKinds = legacy ? LEGACY_SECTION_KINDS : new Set(EDITORIAL_SECTION_KINDS);
  const kinds = new Set();
  for (const section of article.sections) {
    assert(
      allowedKinds.has(section.kind),
      `Unsupported section kind "${section.kind}" in ${article.slug}`,
    );
    kinds.add(section.kind);
    assert(
      typeof section.heading === 'string' &&
        section.heading.length > 3 &&
        Array.isArray(section.paragraphs),
      `Invalid section structure in ${article.slug}`,
    );
    assert(
      Array.isArray(section.sourceIds) &&
        section.sourceIds.every((id) => article.sourceIds.includes(id)),
      `Section citation missing from guide sources in ${article.slug}`,
    );
    if (
      section.kind === 'documented' ||
      section.kind === 'observed' ||
      section.kind === 'data'
    ) {
      assert(
        section.sourceIds.length > 0,
        `Documented/observed/data section "${section.heading}" in ${article.slug} needs a citation`,
      );
    }
    if (section.kind === 'checklist') {
      assert(
        section.items?.length >= 3,
        `Checklist section in ${article.slug} needs at least 3 concrete steps`,
      );
    }
    for (const text of [...section.paragraphs, ...(section.items || [])]) {
      assert(
        typeof text === 'string' && text.trim().length > 0,
        `Empty section text in ${article.slug}`,
      );
    }
  }

  if (legacy) {
    const requiredLegacyKinds =
      effectiveGenre === 'field-note'
        ? ['documented', 'observed', 'analysis', 'checklist']
        : ['documented', 'analysis', 'example', 'checklist'];
    for (const kind of requiredLegacyKinds) {
      assert(kinds.has(kind), `Missing required evidence/analysis distinction: ${kind}`);
    }
  } else {
    assert(
      kinds.has('documented') || kinds.has('observed') || kinds.has('data'),
      `Article ${article.slug} must contain at least one documented/observed/data section`,
    );
    assert(
      kinds.has('commentary') || kinds.has('analysis') || kinds.has('comparison'),
      `Article ${article.slug} must contain at least one commentary/analysis/comparison section`,
    );
    if (effectiveGenre !== 'weekly-briefing') {
      assert(
        kinds.has('checklist'),
        `Article ${article.slug} (${effectiveGenre}) must include an actionable checklist section`,
      );
    }
    if (
      requireFutureTrend &&
      ['commentary', 'data-briefing'].includes(effectiveGenre)
    ) {
      assert(
        article.sections.length >= 5,
        `Analysis article ${article.slug} must include at least 5 sections including a future-trend/outlook section`,
      );
      const hasEnFutureTrend = article.sections.some((section) =>
        FUTURE_TREND_EN_HEADING_RE.test(section.heading),
      );
      assert(
        hasEnFutureTrend,
        `Analysis article ${article.slug} must include a future-trend/outlook section heading (e.g. "6–12 Month Outlook and Signals to Watch")`,
      );
    }
  }

  const body = article.sections
    .flatMap((s) => [...s.paragraphs, ...(s.items || [])])
    .join(' ');
  const wordCount = body.trim().split(/\s+/).length;
  assert(
    wordCount >= minWords && wordCount <= maxWords,
    `Guide body outside reviewed range (${minWords}..${maxWords}): ${article.slug} (${wordCount})`,
  );

  const enFullText = [
    article.title,
    article.description,
    ...(article.keyTakeaways || []),
    collectTableText(article.dataTables),
    body,
  ].join(' ');
  assert(
    !BANNED_EDITORIAL_CLAIMS_RE.test(enFullText),
    `Unsupported first-hand or approval claim in ${article.slug}`,
  );
  if (checkAiSlop) {
    assertNoAiSlopEn(article);
  }

  let zhCharCount = 0;
  if (requireZh || article.zh !== undefined) {
    const zh = article.zh;
    assert(zh && typeof zh === 'object', `Article ${article.slug} requires a complete zh localization object`);
    assert(
      typeof zh.title === 'string' && zh.title.trim().length >= 8 && CJK_RE.test(zh.title),
      `Article ${article.slug} zh.title must be idiomatic Chinese`,
    );
    assert(
      typeof zh.description === 'string' &&
        zh.description.trim().length >= 20 &&
        CJK_RE.test(zh.description),
      `Article ${article.slug} zh.description must be idiomatic Chinese`,
    );

    if (Array.isArray(article.keyTakeaways) && article.keyTakeaways.length > 0) {
      assert(
        Array.isArray(zh.keyTakeaways) && zh.keyTakeaways.length === article.keyTakeaways.length,
        `Article ${article.slug} zh.keyTakeaways count must match English keyTakeaways`,
      );
      for (const item of zh.keyTakeaways) {
        assert(
          typeof item === 'string' && item.trim().length >= 10 && CJK_RE.test(item),
          `Article ${article.slug} zh.keyTakeaways entries must be non-empty Chinese strings`,
        );
      }
    }

    if (Array.isArray(article.dataTables) && article.dataTables.length > 0) {
      assert(
        Array.isArray(zh.dataTables) && zh.dataTables.length === article.dataTables.length,
        `Article ${article.slug} zh.dataTables count must match English dataTables`,
      );
      validateDataTables(zh.dataTables, `${article.slug}.zh.dataTables`);
    }

    assert(
      Array.isArray(zh.sections) && zh.sections.length === article.sections.length,
      `Article ${article.slug} zh.sections count must match English sections`,
    );
    for (let i = 0; i < zh.sections.length; i++) {
      const enSec = article.sections[i];
      const zhSec = zh.sections[i];
      assert(
        zhSec &&
          typeof zhSec === 'object' &&
          zhSec.kind === enSec.kind &&
          typeof zhSec.heading === 'string' &&
          zhSec.heading.trim().length >= 2 &&
          Array.isArray(zhSec.paragraphs),
        `Invalid zh.sections[${i}] in ${article.slug}`,
      );
      if (zhSec.sourceIds !== undefined) {
        assert(
          Array.isArray(zhSec.sourceIds) &&
            zhSec.sourceIds.every((id) => article.sourceIds.includes(id)),
          `zh.sections[${i}] citation missing from guide sources in ${article.slug}`,
        );
      }
      if (zhSec.kind === 'checklist') {
        assert(
          Array.isArray(zhSec.items) && zhSec.items.length >= 3,
          `zh.sections[${i}] checklist in ${article.slug} needs at least 3 items`,
        );
      }
      for (const text of [...zhSec.paragraphs, ...(zhSec.items || [])]) {
        assert(
          typeof text === 'string' && text.trim().length > 0,
          `Empty zh.sections[${i}] text in ${article.slug}`,
        );
      }
    }

    const zhBody = zh.sections
      .flatMap((s) => [...s.paragraphs, ...(s.items || [])])
      .join(' ');
    zhCharCount = (zhBody.match(/[\u4e00-\u9fff\u3400-\u4dbf]/g) ?? []).length;
    assert(
      zhCharCount >= 400,
      `Article ${article.slug} zh body appears incomplete (${zhCharCount} CJK chars)`,
    );

    const zhFullText = [
      zh.title,
      zh.description,
      ...(zh.keyTakeaways || []),
      collectTableText(zh.dataTables),
      zhBody,
    ].join(' ');
    assert(
      !BANNED_EDITORIAL_CLAIMS_RE.test(zhFullText),
      `Unsupported first-hand or approval claim in zh text of ${article.slug}`,
    );
    if (
      requireFutureTrend &&
      !legacy &&
      ['commentary', 'data-briefing'].includes(effectiveGenre)
    ) {
      const hasZhFutureTrend = zh.sections.some((section) =>
        FUTURE_TREND_ZH_HEADING_RE.test(section.heading),
      );
      assert(
        hasZhFutureTrend,
        `Analysis article ${article.slug} zh.sections must include a future-trend/outlook section heading (e.g. "未来 6–12 个月趋势与观察信号")`,
      );
    }
    if (checkAiSlop) {
      assertNoAiSlopZh(article);
    }
  }

  return {
    slug: article.slug,
    genre: effectiveGenre,
    wordCount,
    zhCharCount,
    sourceCount: article.sourceIds.length,
    entityCount: article.entityIds.length,
  };
}

export function validateEditorialBundle(bundle, options = {}) {
  const {
    legacy = false,
    today = new Date().toISOString().slice(0, 10),
    seenSlugs = new Set(),
    globalSourceIds = new Set(),
    evidence = null,
    allowedHosts = legacy ? LEGACY_HOSTS : getAllowedEditorialHosts(),
    allowedGithubOrgs = getAllowedGithubOrgs(),
    validEntityIds = legacy ? LEGACY_ENTITY_IDS : getValidEntityIds(),
    requireFutureTrend = !legacy,
    checkAiSlop = !legacy,
  } = options;

  assert(bundle && typeof bundle === 'object', 'Editorial bundle must be an object');
  assert(Array.isArray(bundle.sources), 'Editorial bundle must include sources array');
  assert(Array.isArray(bundle.articles), 'Editorial bundle must include articles array');

  const sourceMap = new Map();
  for (const source of bundle.sources) {
    assert(!sourceMap.has(source.id), `Duplicate source ID in bundle: ${source.id}`);
    assert(!globalSourceIds.has(source.id), `Duplicate source ID across static bundles: ${source.id}`);
    validateEditorialSource(source, { legacy, allowedHosts, allowedGithubOrgs, today });
    sourceMap.set(source.id, source);
    globalSourceIds.add(source.id);
  }

  const results = [];
  for (const article of bundle.articles) {
    const res = validateEditorialArticle(article, {
      legacy,
      sourceMap,
      allowedHosts,
      allowedGithubOrgs,
      validEntityIds,
      evidence,
      today,
      seenSlugs,
      requireFutureTrend,
      checkAiSlop,
    });
    results.push(res);
  }

  return results;
}

export function runEditorialValidation() {
  const today = new Date().toISOString().slice(0, 10);

  // 1. Validate legacy Nov-10 bundle and preserve all existing SHA256 & count invariants
  const legacyBundle = readJson('data/editorial-guides.json');
  assert.equal(
    legacyBundle.articles.length,
    7,
    'This accepted batch must contain three guides and four project field notes',
  );
  assert.equal(
    legacyBundle.articles.filter((a) => a.genre === 'field-note').length,
    4,
    'Legacy batch must preserve exactly four project field notes',
  );

  const evidence = readJson('public/research/editorial-field-checks-20261110.json');
  const runnerSha = createHash('sha256')
    .update(readFileSync(new URL('./editorial-field-checks.mjs', import.meta.url)))
    .digest('hex');
  assert(
    evidence.runnerSHA256 === runnerSha,
    'Published check record must match its runner source',
  );
  assert(
    evidence.schemaVersion === 1 &&
      Object.values(evidence.groups).every((group) => group.passed === true),
    'Published check record groups must all pass',
  );

  const seenSlugs = new Set();
  const globalSourceIds = new Set();
  const allArticles = [];

  const legacyResults = validateEditorialBundle(legacyBundle, {
    legacy: true,
    today,
    seenSlugs,
    globalSourceIds,
    evidence,
  });
  for (const res of legacyResults) {
    console.log(
      `${res.slug}: ${res.wordCount} words, ${res.sourceCount} primary sources / project records [legacy]`,
    );
  }
  allArticles.push(...legacyBundle.articles);

  // 2. Validate Q4 2026+ bilingual analysis bundles (when present)
  const allowedHosts = getAllowedEditorialHosts();
  const allowedGithubOrgs = getAllowedGithubOrgs();
  const validEntityIds = getValidEntityIds();

  const analysisBundles = [
    'data/editorial-analysis-2026q4-a.json',
    'data/editorial-analysis-2026q4-b.json',
  ];
  let loadedBundles = 0;

  for (const relPath of analysisBundles) {
    const absPath = fileURLToPath(new URL(relPath, ROOT_URL));
    if (!existsSync(absPath)) continue;
    loadedBundles++;
    const bundle = readJson(relPath);
    const results = validateEditorialBundle(bundle, {
      legacy: false,
      today,
      seenSlugs,
      globalSourceIds,
      allowedHosts,
      allowedGithubOrgs,
      validEntityIds,
    });
    for (const res of results) {
      console.log(
        `${res.slug}: ${res.wordCount} EN words, ${res.zhCharCount} ZH CJK chars, ${res.sourceCount} sources, ${res.entityCount} entities [${res.genre}]`,
      );
    }
    allArticles.push(...bundle.articles);
  }

  // 3. Validate curated featured selection against all accepted static articles
  const featured = readJson('data/editorial-featured.json');
  assert.equal(featured.length, 4, 'editorial-featured.json must list 4 curated articles');
  const featuredSlugs = new Set();
  for (const item of featured) {
    assert(
      typeof item.slug === 'string' && !featuredSlugs.has(item.slug),
      `Duplicate or invalid featured slug: ${item.slug}`,
    );
    featuredSlugs.add(item.slug);
    const match = allArticles.find(
      (article) => article.slug === item.slug && article.title === item.title,
    );
    assert(
      match,
      `Featured entry "${item.slug}" must match an accepted static editorial article slug and title`,
    );
    if (item.genre !== undefined) {
      assert.equal(
        item.genre,
        match.genre ?? 'guide',
        `Featured genre mismatch for ${item.slug}`,
      );
    }
    if (item.zh?.title !== undefined) {
      assert.equal(
        item.zh.title,
        match.zh?.title,
        `Featured zh.title mismatch for ${item.slug}`,
      );
    }
  }

  console.log(
    `Editorial schema, references, dates, bilingual completeness, disclosures and content boundaries passed (${allArticles.length} articles across ${1 + loadedBundles} static bundles; ${validEntityIds.size} valid entities; ${allowedHosts.size} allowed official hosts)`,
  );
  return { totalArticles: allArticles.length, loadedBundles };
}

const isCli =
  Boolean(process.argv[1]) &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isCli) {
  runEditorialValidation();
}
