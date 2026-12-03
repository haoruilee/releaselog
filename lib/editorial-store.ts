import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { ensureDb } from "@/lib/db";
import {
  editorialSources as legacySources,
  guides as legacyGuides,
  isEditorialGenre,
  isEditorialStatus,
  isGuideSectionKind,
  normalizeEditorialGenre,
  type EditorialDataTable,
  type EditorialGenre,
  type EditorialGuide,
  type EditorialGuideZh,
  type EditorialSource,
  type EditorialStatus,
  type GuideSection,
  type LocalizedGuideSection,
} from "@/lib/editorial";

const STATIC_ANALYSIS_BUNDLES = [
  "editorial-analysis-2026q4-a.json",
  "editorial-analysis-2026q4-b.json",
] as const;

const SLUG_RE = /^[a-z0-9][a-z0-9-]{2,120}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export type EditorialArticleRecord = EditorialGuide & {
  genre: EditorialGenre;
  status: EditorialStatus;
  sources: EditorialSource[];
  origin: "static" | "db";
  createdAt?: string;
  updatedAt?: string;
};

export type EditorialArticleUpsertInput = {
  slug: string;
  genre: EditorialGenre;
  status: EditorialStatus;
  title: string;
  description: string;
  entityIds: string[];
  releaseIds: string[];
  sourceIds: string[];
  sources: EditorialSource[];
  keyTakeaways: string[];
  dataTables: EditorialDataTable[];
  sections: GuideSection[];
  zh: EditorialGuideZh | null;
  authorMethod: string | null;
  publishedAt: string;
  reviewedAt: string;
  featured: boolean;
};

type EditorialArticleRow = {
  slug: string;
  genre: string;
  status: string;
  title: string;
  description: string;
  entity_ids: unknown;
  release_ids: unknown;
  source_ids: unknown;
  sources: unknown;
  key_takeaways: unknown;
  sections: unknown;
  data_tables: unknown;
  zh: unknown;
  author_method: string | null;
  published_at: string;
  reviewed_at: string;
  featured: boolean;
  created_at: Date;
  updated_at: Date;
};

type BundleCacheEntry = {
  mtimeMs: number;
  size: number;
  sources: EditorialSource[];
  articles: EditorialGuide[];
};

const bundleCache = new Map<string, BundleCacheEntry>();

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function asOrderedStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function isSafeHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

function normalizeDateString(raw: unknown, fallback: string): string {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (ISO_DATE_RE.test(trimmed)) return trimmed;
    const prefix = trimmed.slice(0, 10);
    if (ISO_DATE_RE.test(prefix)) return prefix;
  }
  return fallback;
}

function normalizeSources(value: unknown): EditorialSource[] {
  if (!Array.isArray(value)) return [];
  const out: EditorialSource[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    const title = typeof rec.title === "string" ? rec.title.trim() : "";
    const url = typeof rec.url === "string" ? rec.url.trim() : "";
    const checked = typeof rec.checked === "string" ? rec.checked.trim() : "";
    const kind = typeof rec.kind === "string" && rec.kind.trim() ? rec.kind.trim() : undefined;
    if (!id || !title || !url || !isSafeHttpUrl(url)) continue;
    out.push({
      id,
      title,
      url,
      checked: checked || new Date().toISOString().slice(0, 10),
      ...(kind ? { kind } : {}),
    });
  }
  return out;
}

function normalizeDataTables(value: unknown): EditorialDataTable[] {
  if (!Array.isArray(value)) return [];
  const out: EditorialDataTable[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const caption = typeof rec.caption === "string" ? rec.caption.trim() : "";
    const headers = Array.isArray(rec.headers)
      ? rec.headers.map((h) => String(h ?? "").trim())
      : [];
    const rows = Array.isArray(rec.rows)
      ? rec.rows
          .filter((r): r is unknown[] => Array.isArray(r))
          .map((r) => r.map((cell) => String(cell ?? "").trim()))
      : [];
    if (headers.length === 0 || rows.length === 0) continue;
    out.push({ caption, headers, rows });
  }
  return out;
}

function normalizeSections(value: unknown): GuideSection[] {
  if (!Array.isArray(value)) return [];
  const out: GuideSection[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const heading = typeof rec.heading === "string" ? rec.heading.trim() : "";
    const kind = isGuideSectionKind(rec.kind) ? rec.kind : "analysis";
    const paragraphs = asOrderedStringArray(rec.paragraphs);
    const items = asOrderedStringArray(rec.items);
    const sourceIds = asStringArray(rec.sourceIds);
    if (!heading || (paragraphs.length === 0 && items.length === 0)) continue;
    out.push({
      heading,
      kind,
      paragraphs,
      ...(items.length > 0 ? { items } : {}),
      sourceIds,
    });
  }
  return out;
}

function normalizeZhSections(value: unknown): LocalizedGuideSection[] {
  if (!Array.isArray(value)) return [];
  const out: LocalizedGuideSection[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const heading = typeof rec.heading === "string" ? rec.heading.trim() : "";
    const kind = isGuideSectionKind(rec.kind) ? rec.kind : "analysis";
    const paragraphs = asOrderedStringArray(rec.paragraphs);
    const items = asOrderedStringArray(rec.items);
    const sourceIds = Array.isArray(rec.sourceIds) ? asStringArray(rec.sourceIds) : undefined;
    if (!heading || (paragraphs.length === 0 && items.length === 0)) continue;
    out.push({
      heading,
      kind,
      paragraphs,
      ...(items.length > 0 ? { items } : {}),
      ...(sourceIds ? { sourceIds } : {}),
    });
  }
  return out;
}

function normalizeZh(value: unknown): EditorialGuideZh | null {
  if (!value || typeof value !== "object") return null;
  const rec = value as Record<string, unknown>;
  const title = typeof rec.title === "string" ? rec.title.trim() : "";
  const description = typeof rec.description === "string" ? rec.description.trim() : "";
  const sections = normalizeZhSections(rec.sections);
  if (!title || !description || sections.length === 0) return null;
  const keyTakeaways = asOrderedStringArray(rec.keyTakeaways);
  const dataTables = normalizeDataTables(rec.dataTables);
  const authorMethod =
    typeof rec.authorMethod === "string" && rec.authorMethod.trim()
      ? rec.authorMethod.trim()
      : undefined;
  return {
    title,
    description,
    ...(authorMethod ? { authorMethod } : {}),
    ...(keyTakeaways.length > 0 ? { keyTakeaways } : {}),
    ...(dataTables.length > 0 ? { dataTables } : {}),
    sections,
  };
}

function readOptionalStaticBundle(filename: string): {
  sources: EditorialSource[];
  articles: EditorialGuide[];
} {
  const fullPath = path.join(process.cwd(), "data", filename);
  if (!existsSync(fullPath)) {
    bundleCache.delete(filename);
    return { sources: [], articles: [] };
  }
  try {
    const stat = statSync(fullPath);
    const cached = bundleCache.get(filename);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return { sources: cached.sources, articles: cached.articles };
    }
    const raw = readFileSync(fullPath, "utf8").trim();
    if (!raw) {
      bundleCache.set(filename, {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        sources: [],
        articles: [],
      });
      return { sources: [], articles: [] };
    }
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") {
      return { sources: [], articles: [] };
    }
    const obj = parsed as { sources?: unknown; articles?: unknown };
    const sources = normalizeSources(obj.sources);
    const articles = Array.isArray(obj.articles)
      ? (obj.articles.filter(
          (a): a is EditorialGuide =>
            Boolean(a) &&
            typeof a === "object" &&
            typeof (a as { slug?: unknown }).slug === "string" &&
            typeof (a as { title?: unknown }).title === "string",
        ) as EditorialGuide[])
      : [];
    bundleCache.set(filename, {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      sources,
      articles,
    });
    return { sources, articles };
  } catch {
    return { sources: [], articles: [] };
  }
}

function resolveSourcesForIds(
  sourceIds: string[],
  primarySources: EditorialSource[],
  fallbackSourceMap: Map<string, EditorialSource>,
): EditorialSource[] {
  const primaryMap = new Map<string, EditorialSource>();
  for (const s of primarySources) {
    if (!primaryMap.has(s.id)) {
      primaryMap.set(s.id, s);
    }
  }
  const resolved: EditorialSource[] = [];
  const seen = new Set<string>();
  for (const id of sourceIds) {
    if (seen.has(id)) continue;
    const hit = primaryMap.get(id) ?? fallbackSourceMap.get(id);
    if (hit) {
      resolved.push(hit);
      seen.add(id);
    }
  }
  return resolved;
}

function loadStaticEditorialState(): {
  articles: EditorialArticleRecord[];
  sourceMap: Map<string, EditorialSource>;
} {
  const bundles: Array<{ sources: EditorialSource[]; articles: EditorialGuide[] }> = [
    { sources: legacySources, articles: legacyGuides },
    ...STATIC_ANALYSIS_BUNDLES.map((filename) => readOptionalStaticBundle(filename)),
  ];

  const globalSourceMap = new Map<string, EditorialSource>();
  for (const bundle of bundles) {
    for (const source of bundle.sources) {
      if (!globalSourceMap.has(source.id)) {
        globalSourceMap.set(source.id, source);
      }
    }
  }

  const bySlug = new Map<string, EditorialArticleRecord>();
  for (const bundle of bundles) {
    for (const raw of bundle.articles) {
      const sourceIds = asStringArray(raw.sourceIds);
      const inlineSources = Array.isArray(raw.sources)
        ? normalizeSources(raw.sources)
        : [];
      const ownSources = [...inlineSources, ...bundle.sources];
      const resolvedSources = resolveSourcesForIds(
        sourceIds,
        ownSources,
        globalSourceMap,
      );
      const zh = normalizeZh(raw.zh) ?? undefined;
      const keyTakeaways = asOrderedStringArray(raw.keyTakeaways);
      const dataTables = normalizeDataTables(raw.dataTables);
      const releaseIds = asStringArray(raw.releaseIds);

      bySlug.set(raw.slug, {
        ...raw,
        genre: normalizeEditorialGenre(raw.genre),
        status: "published",
        entityIds: asStringArray(raw.entityIds),
        releaseIds: releaseIds.length > 0 ? releaseIds : undefined,
        sourceIds,
        sources: resolvedSources,
        keyTakeaways: keyTakeaways.length > 0 ? keyTakeaways : undefined,
        dataTables: dataTables.length > 0 ? dataTables : undefined,
        zh,
        featured: Boolean(raw.featured),
        origin: "static",
      });
    }
  }

  return { articles: [...bySlug.values()], sourceMap: globalSourceMap };
}

function rowToEditorialArticle(
  row: EditorialArticleRow,
  fallbackSourceMap: Map<string, EditorialSource>,
): EditorialArticleRecord {
  const sourceIds = asStringArray(row.source_ids);
  const rowSources = normalizeSources(row.sources);
  const resolvedSources = resolveSourcesForIds(
    sourceIds,
    rowSources,
    fallbackSourceMap,
  );
  // Preserve any inline DB sources even if sourceIds did not repeat every ID.
  const seen = new Set(resolvedSources.map((s) => s.id));
  for (const s of rowSources) {
    if (!seen.has(s.id)) {
      resolvedSources.push(s);
      seen.add(s.id);
    }
  }

  const keyTakeaways = asOrderedStringArray(row.key_takeaways);
  const dataTables = normalizeDataTables(row.data_tables);
  const releaseIds = asStringArray(row.release_ids);
  const zh = normalizeZh(row.zh) ?? undefined;

  return {
    slug: row.slug,
    genre: normalizeEditorialGenre(row.genre),
    status: isEditorialStatus(row.status) ? row.status : "draft",
    title: row.title,
    description: row.description,
    entityIds: asStringArray(row.entity_ids),
    releaseIds: releaseIds.length > 0 ? releaseIds : undefined,
    sourceIds,
    sources: resolvedSources,
    keyTakeaways: keyTakeaways.length > 0 ? keyTakeaways : undefined,
    dataTables: dataTables.length > 0 ? dataTables : undefined,
    sections: normalizeSections(row.sections),
    zh,
    authorMethod: row.author_method ?? undefined,
    publishedAt: row.published_at,
    reviewedAt: row.reviewed_at,
    featured: Boolean(row.featured),
    origin: "db",
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
  };
}

function sortEditorialArticles(
  articles: EditorialArticleRecord[],
): EditorialArticleRecord[] {
  return [...articles].sort((a, b) => {
    if (a.publishedAt !== b.publishedAt) {
      return b.publishedAt.localeCompare(a.publishedAt);
    }
    if (a.reviewedAt !== b.reviewedAt) {
      return b.reviewedAt.localeCompare(a.reviewedAt);
    }
    const fa = a.featured ? 1 : 0;
    const fb = b.featured ? 1 : 0;
    if (fb !== fa) return fb - fa;
    return a.title.localeCompare(b.title);
  });
}

export async function listPublishedEditorialArticles(): Promise<
  EditorialArticleRecord[]
> {
  const { articles: staticArticles, sourceMap } = loadStaticEditorialState();
  const merged = new Map<string, EditorialArticleRecord>();
  for (const article of staticArticles) {
    merged.set(article.slug, article);
  }

  if (process.env.STATIC_EXPORT !== "1") {
    const sql = await ensureDb();
    if (sql) {
      const rows = await sql<EditorialArticleRow[]>`
        select *
        from editorial_articles
        where status = 'published'
        order by published_at desc, updated_at desc
      `;
      for (const row of rows) {
        const record = rowToEditorialArticle(row, sourceMap);
        merged.set(record.slug, record);
      }
    }
  }

  return sortEditorialArticles([...merged.values()]);
}

export async function getPublishedEditorialArticle(
  slug: string,
): Promise<EditorialArticleRecord | null> {
  const { articles: staticArticles, sourceMap } = loadStaticEditorialState();

  if (process.env.STATIC_EXPORT !== "1") {
    const sql = await ensureDb();
    if (sql) {
      const rows = await sql<EditorialArticleRow[]>`
        select *
        from editorial_articles
        where slug = ${slug}
          and status = 'published'
        limit 1
      `;
      if (rows[0]) {
        return rowToEditorialArticle(rows[0], sourceMap);
      }
    }
  }

  return staticArticles.find((article) => article.slug === slug) ?? null;
}

export async function queryPublishedEditorialArticles(options?: {
  entity?: string;
  genre?: string;
  limit?: number;
  featuredOnly?: boolean;
}): Promise<EditorialArticleRecord[]> {
  let articles = await listPublishedEditorialArticles();

  if (options?.entity) {
    const entity = options.entity.trim();
    if (entity) {
      articles = articles.filter((a) => a.entityIds.includes(entity));
    }
  }

  if (options?.genre && options.genre !== "all") {
    const genre = options.genre.trim();
    if (isEditorialGenre(genre)) {
      articles = articles.filter((a) => a.genre === genre);
    } else {
      return [];
    }
  }

  if (options?.featuredOnly) {
    articles = articles.filter((a) => a.featured);
  }

  if (typeof options?.limit === "number" && Number.isFinite(options.limit)) {
    const limit = Math.max(1, Math.min(100, Math.floor(options.limit)));
    articles = articles.slice(0, limit);
  }

  return articles;
}

export async function listDbEditorialArticles(options?: {
  limit?: number;
  status?: string;
}): Promise<EditorialArticleRecord[]> {
  const sql = await ensureDb();
  if (!sql) return [];
  const { sourceMap } = loadStaticEditorialState();
  const limit = Math.max(1, Math.min(200, Math.floor(options?.limit ?? 50)));
  const statusFilter =
    options?.status && isEditorialStatus(options.status)
      ? options.status
      : null;

  const rows = statusFilter
    ? await sql<EditorialArticleRow[]>`
        select *
        from editorial_articles
        where status = ${statusFilter}
        order by updated_at desc, published_at desc
        limit ${limit}
      `
    : await sql<EditorialArticleRow[]>`
        select *
        from editorial_articles
        order by updated_at desc, published_at desc
        limit ${limit}
      `;

  return rows.map((row) => rowToEditorialArticle(row, sourceMap));
}

export function validateEditorialArticlePayload(
  rawBody: unknown,
):
  | { ok: true; article: EditorialArticleUpsertInput }
  | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (!rawBody || typeof rawBody !== "object") {
    return { ok: false, errors: ["Request body must be a JSON object"] };
  }

  const candidate = (rawBody as { article?: unknown }).article;
  if (!candidate || typeof candidate !== "object") {
    return { ok: false, errors: ["Missing required 'article' object"] };
  }

  const a = candidate as Record<string, unknown>;
  const slug = typeof a.slug === "string" ? a.slug.trim() : "";
  if (!SLUG_RE.test(slug)) {
    errors.push(
      "Invalid slug: must match ^[a-z0-9][a-z0-9-]{2,120}$",
    );
  }

  const genreRaw = a.genre === undefined ? "commentary" : a.genre;
  if (!isEditorialGenre(genreRaw)) {
    errors.push(
      "Invalid genre: must be one of guide, field-note, commentary, data-briefing, weekly-briefing",
    );
  }

  const statusRaw = a.status === undefined ? "draft" : a.status;
  if (!isEditorialStatus(statusRaw)) {
    errors.push("Invalid status: must be one of published, draft, archived");
  }

  const title = typeof a.title === "string" ? a.title.trim() : "";
  if (!title) {
    errors.push("title must be a non-empty string");
  }

  const description =
    typeof a.description === "string" ? a.description.trim() : "";
  if (!description) {
    errors.push("description must be a non-empty string");
  }

  if (!Array.isArray(a.sections) || a.sections.length === 0) {
    errors.push("sections must be a non-empty array");
  }
  const sections: GuideSection[] = [];
  if (Array.isArray(a.sections)) {
    a.sections.forEach((rawSection, idx) => {
      if (!rawSection || typeof rawSection !== "object") {
        errors.push(`sections[${idx}] must be an object`);
        return;
      }
      const s = rawSection as Record<string, unknown>;
      const heading = typeof s.heading === "string" ? s.heading.trim() : "";
      if (!heading) {
        errors.push(`sections[${idx}].heading must be a non-empty string`);
      }
      if (!isGuideSectionKind(s.kind)) {
        errors.push(`sections[${idx}].kind is invalid`);
      }
      const paragraphs = asOrderedStringArray(s.paragraphs);
      const items = asOrderedStringArray(s.items);
      if (paragraphs.length === 0 && items.length === 0) {
        errors.push(
          `sections[${idx}] must include non-empty paragraphs or items`,
        );
      }
      if (heading && isGuideSectionKind(s.kind) && (paragraphs.length > 0 || items.length > 0)) {
        sections.push({
          heading,
          kind: s.kind,
          paragraphs,
          ...(items.length > 0 ? { items } : {}),
          sourceIds: asStringArray(s.sourceIds),
        });
      }
    });
  }

  if (a.sources !== undefined && !Array.isArray(a.sources)) {
    errors.push("sources must be an array when provided");
  }
  const sources = normalizeSources(a.sources);
  if (Array.isArray(a.sources) && sources.length !== a.sources.length) {
    errors.push(
      "each entry in sources must include id, title, and a valid http(s) url",
    );
  }

  if (a.zh !== undefined && a.zh !== null) {
    if (typeof a.zh !== "object") {
      errors.push("zh must be an object when provided");
    } else if (!normalizeZh(a.zh)) {
      errors.push(
        "zh must include non-empty title, description, and sections",
      );
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const today = new Date().toISOString().slice(0, 10);
  const publishedAt = normalizeDateString(a.publishedAt, today);
  const reviewedAt = normalizeDateString(a.reviewedAt, publishedAt);
  const sourceIds = asStringArray(a.sourceIds);
  const mergedSourceIds =
    sourceIds.length > 0 ? sourceIds : sources.map((s) => s.id);

  return {
    ok: true,
    article: {
      slug,
      genre: genreRaw as EditorialGenre,
      status: statusRaw as EditorialStatus,
      title,
      description,
      entityIds: asStringArray(a.entityIds),
      releaseIds: asStringArray(a.releaseIds),
      sourceIds: mergedSourceIds,
      sources,
      keyTakeaways: asOrderedStringArray(a.keyTakeaways),
      dataTables: normalizeDataTables(a.dataTables),
      sections,
      zh: a.zh ? normalizeZh(a.zh) : null,
      authorMethod:
        typeof a.authorMethod === "string" && a.authorMethod.trim()
          ? a.authorMethod.trim()
          : null,
      publishedAt,
      reviewedAt,
      featured: Boolean(a.featured),
    },
  };
}

export async function upsertEditorialArticle(
  article: EditorialArticleUpsertInput,
): Promise<EditorialArticleRecord> {
  const sql = await ensureDb();
  if (!sql) {
    throw new Error("db_unconfigured");
  }
  const { sourceMap } = loadStaticEditorialState();
  const rows = await sql<EditorialArticleRow[]>`
    insert into editorial_articles (
      slug,
      genre,
      status,
      title,
      description,
      entity_ids,
      release_ids,
      source_ids,
      sources,
      key_takeaways,
      sections,
      data_tables,
      zh,
      author_method,
      published_at,
      reviewed_at,
      featured,
      created_at,
      updated_at
    )
    values (
      ${article.slug},
      ${article.genre},
      ${article.status},
      ${article.title},
      ${article.description},
      ${JSON.stringify(article.entityIds)}::jsonb,
      ${JSON.stringify(article.releaseIds)}::jsonb,
      ${JSON.stringify(article.sourceIds)}::jsonb,
      ${JSON.stringify(article.sources)}::jsonb,
      ${JSON.stringify(article.keyTakeaways)}::jsonb,
      ${JSON.stringify(article.sections)}::jsonb,
      ${JSON.stringify(article.dataTables)}::jsonb,
      ${article.zh ? JSON.stringify(article.zh) : null}::jsonb,
      ${article.authorMethod},
      ${article.publishedAt},
      ${article.reviewedAt},
      ${article.featured},
      now(),
      now()
    )
    on conflict (slug) do update
    set genre = excluded.genre,
        status = excluded.status,
        title = excluded.title,
        description = excluded.description,
        entity_ids = excluded.entity_ids,
        release_ids = excluded.release_ids,
        source_ids = excluded.source_ids,
        sources = excluded.sources,
        key_takeaways = excluded.key_takeaways,
        sections = excluded.sections,
        data_tables = excluded.data_tables,
        zh = excluded.zh,
        author_method = excluded.author_method,
        published_at = excluded.published_at,
        reviewed_at = excluded.reviewed_at,
        featured = excluded.featured,
        updated_at = now()
    returning *
  `;
  return rowToEditorialArticle(rows[0]!, sourceMap);
}
