import { CacheAccountingExample } from "@/components/CacheAccountingExample";
import { entityMetas } from "@/data";
import {
  evidenceRows,
  projectChecks,
  readingMinutes,
  type EditorialGenre,
  type EditorialSource,
  type GuideSectionKind,
} from "@/lib/editorial";
import {
  getPublishedEditorialArticle,
  listPublishedEditorialArticles,
} from "@/lib/editorial-store";
import { getLocale } from "@/lib/i18n";
import { getReleasesByIds } from "@/lib/releases-store";
import { getSiteUrl } from "@/lib/site-url";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ slug: string }> };

const SECTION_LABELS: Record<GuideSectionKind, { en: string; zh: string }> = {
  documented: { en: "Documented behaviour", zh: "官方文档事实" },
  analysis: { en: "Editorial analysis", zh: "编辑分析" },
  example: { en: "Hypothetical example", zh: "假设案例" },
  checklist: { en: "Verification checklist", zh: "核验清单" },
  observed: { en: "Observed in this project", zh: "项目实测观察" },
  data: { en: "Tracked corpus data", zh: "语料库追踪数据" },
  commentary: { en: "ReleaseLog commentary", zh: "ReleaseLog 深度评论" },
  comparison: { en: "Cross-lab comparison", zh: "跨实验室对比" },
};

const GENRE_LABELS: Record<EditorialGenre, { en: string; zh: string }> = {
  guide: { en: "Practical guide", zh: "实践指南" },
  "field-note": { en: "Project field note", zh: "项目手记" },
  commentary: { en: "Original commentary", zh: "深度评论" },
  "data-briefing": { en: "Data briefing", zh: "数据简报" },
  "weekly-briefing": { en: "Weekly briefing", zh: "每周简报" },
};

const entityNameById = new Map(entityMetas.map((e) => [e.id, e.name]));

function inline(text: string) {
  return text.split(/(`[^`]+`)/g).map((part, i) =>
    part.startsWith("`") && part.endsWith("`") ? (
      <code
        key={i}
        className="break-words rounded bg-slate-100 px-1 py-0.5 text-[0.9em] text-primary"
      >
        {part.slice(1, -1)}
      </code>
    ) : (
      part
    ),
  );
}

function safeHostname(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

function splitTakeParagraphs(text?: string | null): string[] {
  const trimmed = text?.trim();
  if (!trimmed) return [];
  return trimmed
    .split(/\n\s*\n+/)
    .map((p) => p.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const [{ slug }, locale] = await Promise.all([params, getLocale()]);
  const guide = await getPublishedEditorialArticle(slug);
  if (!guide) {
    return { title: locale === "zh" ? "未找到文章" : "Guide not found" };
  }
  const useZh = locale === "zh" && Boolean(guide.zh);
  const title = useZh ? guide.zh!.title : guide.title;
  const description = useZh ? guide.zh!.description : guide.description;
  return {
    title,
    description,
    alternates: { canonical: `/guides/${guide.slug}` },
    openGraph: {
      type: "article",
      title,
      description,
      publishedTime: guide.publishedAt,
      modifiedTime: guide.reviewedAt,
    },
  };
}

export default async function GuidePage({ params }: Props) {
  const [{ slug }, locale] = await Promise.all([params, getLocale()]);
  const guide = await getPublishedEditorialArticle(slug);
  if (!guide) notFound();

  const isZhLocale = locale === "zh";
  const useZh = isZhLocale && Boolean(guide.zh);
  const articleLang = useZh ? "zh" : "en";

  const [allGuides, trackedReleases] = await Promise.all([
    listPublishedEditorialArticles(),
    getReleasesByIds(guide.releaseIds ?? []),
  ]);

  const displayTitle = useZh ? guide.zh!.title : guide.title;
  const displayDescription = useZh ? guide.zh!.description : guide.description;
  const displayTakeaways = useZh
    ? guide.zh!.keyTakeaways ?? guide.keyTakeaways
    : guide.keyTakeaways;
  const displayTables = useZh
    ? guide.zh!.dataTables ?? guide.dataTables
    : guide.dataTables;
  const displaySections = useZh ? guide.zh!.sections : guide.sections;

  const sources: EditorialSource[] = guide.sources;
  const sourceById = new Map(sources.map((s) => [s.id, s]));
  const mins = readingMinutes(guide, useZh ? "zh" : "en");
  const genreLabel = GENRE_LABELS[guide.genre][useZh ? "zh" : "en"];

  const entitySet = new Set(guide.entityIds);
  const related = allGuides
    .filter((item) => item.slug !== guide.slug)
    .sort((a, b) => {
      const overlapA = a.entityIds.filter((id) => entitySet.has(id)).length;
      const overlapB = b.entityIds.filter((id) => entitySet.has(id)).length;
      if (overlapB !== overlapA) return overlapB - overlapA;
      return b.publishedAt.localeCompare(a.publishedAt);
    })
    .slice(0, 6);

  const siteUrl = getSiteUrl();
  const structured = {
    "@context": "https://schema.org",
    "@type": "Article",
    headline: displayTitle,
    description: displayDescription,
    inLanguage: articleLang,
    datePublished: guide.publishedAt,
    dateModified: guide.reviewedAt,
    author: { "@type": "Organization", name: "ReleaseLog", url: siteUrl },
    publisher: { "@type": "Organization", name: "ReleaseLog" },
    mainEntityOfPage: `${siteUrl}/guides/${guide.slug}`,
    citation: sources.map((source) => source.url),
  };

  const hasFieldNoteEvidence =
    guide.genre === "field-note" &&
    ((guide.evidenceKeys && guide.evidenceKeys.length > 0) ||
      Boolean(guide.evidenceScope));

  return (
    <main className="mx-auto max-w-[1040px] px-6 py-12 sm:px-10">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          __html: JSON.stringify(structured).replace(/</g, "\\u003c"),
        }}
      />

      <article lang={articleLang} data-editorial-guide data-genre={guide.genre}>
        <Link href="/guides" className="text-sm text-accent hover:underline">
          {isZhLocale ? "← 返回深度分析与指南" : "← Guides & Analysis"}
        </Link>

        {isZhLocale && !useZh && (
          <p
            lang="zh"
            className="mt-4 rounded-lg border border-slate-200 bg-panel px-4 py-2.5 text-xs text-secondary"
          >
            本篇早期项目手记/指南目前仅提供英文原文。
          </p>
        )}

        <header className="mt-8 border-b border-slate-200 pb-8">
          <p className="text-xs font-semibold uppercase tracking-[0.2em] text-accent">
            {genreLabel} ·{" "}
            {useZh ? `约 ${mins} 分钟阅读` : `${mins} min read`}
          </p>
          <h1 className="editorial-title mt-4 max-w-4xl text-4xl leading-tight sm:text-5xl">
            {displayTitle}
          </h1>
          <p className="mt-6 max-w-3xl text-lg leading-relaxed text-secondary">
            {displayDescription}
          </p>
          <p className="mt-5 text-xs leading-relaxed text-secondary">
            {useZh ? "ReleaseLog 编辑部 · 发布于 " : "ReleaseLog editorial · Published "}
            <time dateTime={guide.publishedAt}>{guide.publishedAt}</time>
            {useZh ? " · 信源核验 " : " · Sources checked "}
            <time dateTime={guide.reviewedAt}>{guide.reviewedAt}</time>
          </p>
          <p className="mt-3 max-w-3xl text-xs leading-relaxed text-secondary">
            {useZh ? (
              <>
                {guide.zh?.authorMethod ??
                  "基于 ReleaseLog 已核验追踪语料与一手官方文档编写，经独立核验流程复核。"}{" "}
                <Link
                  href="/guides#editorial-method"
                  className="text-accent underline"
                >
                  编辑方法与勘误
                </Link>
                。
              </>
            ) : guide.authorMethod ? (
              <>
                {guide.authorMethod}{" "}
                <Link
                  href="/guides#editorial-method"
                  className="text-accent underline"
                >
                  Editorial method & corrections
                </Link>
                .
              </>
            ) : (
              <>
                AI-assisted draft and independent AI source review.{" "}
                <Link
                  href="/guides#editorial-method"
                  className="text-accent underline"
                >
                  Editorial method & corrections
                </Link>
                .{" "}
                {guide.genre === "field-note"
                  ? "Project observations and controlled reproductions are scoped to the records below; they are not production performance benchmarks."
                  : "Documented facts, corpus statistics, commentary, and examples are labeled separately; this is not a vendor benchmark."}
              </>
            )}
          </p>
        </header>

        {displayTakeaways && displayTakeaways.length > 0 && (
          <aside
            data-key-takeaways
            className="mt-8 rounded-xl border-l-4 border-accent bg-amber-50/70 p-5 ring-1 ring-amber-200/80 sm:p-6"
          >
            <h2 className="text-xs font-semibold uppercase tracking-[0.18em] text-accent">
              {useZh ? "核心结论" : "Key takeaways"}
            </h2>
            <ul className="mt-3 list-disc space-y-2 pl-5 text-sm leading-relaxed text-primary">
              {displayTakeaways.map((point, idx) => (
                <li key={idx}>{inline(point)}</li>
              ))}
            </ul>
          </aside>
        )}

        {hasFieldNoteEvidence && (
          <aside
            data-evidence-panel
            className="mt-8 rounded-xl border border-slate-200 bg-panel p-5 sm:p-6"
          >
            <h2 className="font-serif text-2xl">
              Recorded checks behind this field note
            </h2>
            <p className="mt-3 text-sm leading-relaxed text-secondary">
              {guide.evidenceScope}
            </p>
            <p className="mt-3 text-xs text-secondary">
              Recorded{" "}
              <time dateTime={projectChecks.observedAt}>
                {projectChecks.observedAt}
              </time>
              . A snapshot describes that run, not a permanent property of the
              site.
            </p>
            <dl className="mt-4 divide-y divide-slate-200">
              {(guide.evidenceKeys || [])
                .flatMap((key) => evidenceRows(key))
                .map(([label, value]) => (
                  <div
                    key={label}
                    className="grid gap-1 py-3 text-sm sm:grid-cols-2 sm:gap-5"
                  >
                    <dt className="text-secondary">{label}</dt>
                    <dd className="break-words font-medium text-primary">
                      {value}
                    </dd>
                  </div>
                ))}
            </dl>
            <a
              href="/research/editorial-field-checks-20261110.json"
              className="mt-4 inline-block text-sm text-accent underline"
            >
              Read the recorded inputs, outcomes and scope limits ↗
            </a>
          </aside>
        )}

        <nav
          aria-label={useZh ? "本文目录" : "On this page"}
          className="mt-8 rounded-xl border border-slate-200 bg-panel p-5"
        >
          <p className="text-xs font-semibold uppercase tracking-wide text-secondary">
            {useZh ? "本文目录" : "On this page"}
          </p>
          <ol className="mt-3 grid gap-2 sm:grid-cols-2">
            {displaySections.map((section, index) => (
              <li key={index}>
                <a
                  href={`#section-${index + 1}`}
                  className="text-sm text-accent hover:underline"
                >
                  {index + 1}. {section.heading}
                </a>
              </li>
            ))}
            {displayTables && displayTables.length > 0 && (
              <li>
                <a
                  href="#data-tables"
                  className="text-sm text-accent hover:underline"
                >
                  {useZh ? "数据与对比表" : "Data & comparison tables"}
                </a>
              </li>
            )}
            {trackedReleases.length > 0 && (
              <li>
                <a
                  href="#tracked-releases"
                  className="text-sm text-accent hover:underline"
                >
                  {useZh ? "引用的已追踪发布" : "Tracked releases cited"}
                </a>
              </li>
            )}
          </ol>
        </nav>

        <div className="mt-10 max-w-3xl space-y-10">
          {displaySections.map((section, index) => {
            const sectionSourceIds =
              section.sourceIds && section.sourceIds.length > 0
                ? section.sourceIds
                : guide.sections[index]?.sourceIds ?? [];
            const validSectionSources = sectionSourceIds
              .map((id) => sourceById.get(id))
              .filter((s): s is EditorialSource => Boolean(s));

            return (
              <section
                key={index}
                id={`section-${index + 1}`}
                className="scroll-mt-8"
                data-section-kind={section.kind}
              >
                <p className="text-[11px] font-semibold uppercase tracking-wide text-secondary">
                  {SECTION_LABELS[section.kind][useZh ? "zh" : "en"]}
                </p>
                <h2 className="mt-2 font-serif text-3xl leading-tight">
                  {section.heading}
                </h2>
                <div className="mt-4 space-y-4 text-base leading-8 text-secondary">
                  {section.paragraphs.map((paragraph, i) => (
                    <p key={i}>{inline(paragraph)}</p>
                  ))}
                  {section.items && section.items.length > 0 && (
                    <ul className="list-disc space-y-3 pl-5">
                      {section.items.map((item, i) => (
                        <li key={i}>{inline(item)}</li>
                      ))}
                    </ul>
                  )}
                </div>
                {validSectionSources.length > 0 && (
                  <p className="mt-4 text-xs text-secondary">
                    {useZh ? "参考来源：" : "Reference: "}
                    {validSectionSources.map((source, i) => (
                      <span key={source.id}>
                        {i > 0 ? " · " : ""}
                        <a
                          href={`#source-${source.id}`}
                          className="text-accent underline"
                        >
                          {source.title}
                        </a>
                      </span>
                    ))}
                  </p>
                )}
              </section>
            );
          })}
        </div>

        {displayTables && displayTables.length > 0 && (
          <section
            id="data-tables"
            data-editorial-tables
            className="mt-12 space-y-8 border-t border-slate-200 pt-8"
          >
            <h2 className="font-serif text-3xl">
              {useZh ? "数据与对比表" : "Data & comparison tables"}
            </h2>
            {displayTables.map((table, tableIndex) => (
              <div
                key={tableIndex}
                className="overflow-x-auto rounded-xl border border-slate-200 bg-white"
              >
                <table className="min-w-full divide-y divide-slate-200 text-left text-sm">
                  {table.caption && (
                    <caption className="border-b border-slate-200 bg-panel px-4 py-3 text-left text-xs font-semibold text-primary">
                      {table.caption}
                    </caption>
                  )}
                  <thead className="bg-panel/60">
                    <tr>
                      {table.headers.map((header, hi) => (
                        <th
                          key={hi}
                          scope="col"
                          className="px-4 py-3 text-xs font-semibold uppercase tracking-wide text-secondary"
                        >
                          {header}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200">
                    {table.rows.map((row, ri) => (
                      <tr key={ri} className="hover:bg-panel/40">
                        {row.map((cell, ci) => (
                          <td
                            key={ci}
                            className={`px-4 py-3 align-top leading-relaxed ${
                              ci === 0
                                ? "font-medium text-primary"
                                : "text-secondary"
                            }`}
                          >
                            {inline(cell)}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ))}
          </section>
        )}

        {guide.slug === "claude-prompt-cache-boundaries" && (
          <CacheAccountingExample />
        )}

        {trackedReleases.length > 0 && (
          <section
            id="tracked-releases"
            data-related-releases
            className="mt-12 border-t border-slate-200 pt-8"
          >
            <h2 className="font-serif text-3xl">
              {useZh
                ? "本文引用的已追踪发布"
                : "Tracked releases cited in this analysis"}
            </h2>
            <p className="mt-2 text-sm text-secondary">
              {useZh
                ? "点击条目可直接跳转到 ReleaseLog 日历中的对应记录与完整上下文。"
                : "Select any entry to open its dated record and full context on the ReleaseLog calendar."}
            </p>
            <ul className="mt-5 divide-y divide-slate-200 rounded-xl border border-slate-200 bg-white">
              {trackedReleases.map(({ entityId, entityName, item }) => {
                const rawTake = isZhLocale
                  ? item.editorialTakeZh?.trim() || item.editorialTake?.trim()
                  : item.editorialTake?.trim() || item.editorialTakeZh?.trim();
                const takeParagraphs = splitTakeParagraphs(rawTake);
                const takePreview = takeParagraphs[0];
                const hasMoreLayers = takeParagraphs.length > 1;
                const takeLang = isZhLocale
                  ? item.editorialTakeZh?.trim()
                    ? "zh"
                    : "en"
                  : item.editorialTake?.trim()
                    ? "en"
                    : "zh";
                return (
                  <li
                    key={item.id}
                    className="flex flex-col gap-1.5 p-4 sm:flex-row sm:items-start sm:justify-between sm:gap-4"
                  >
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2 text-xs text-secondary">
                        <time dateTime={item.date} className="font-mono">
                          {item.date}
                        </time>
                        <span className="rounded-full bg-panel px-2 py-0.5 text-[11px] font-medium text-primary ring-1 ring-slate-200">
                          {entityName}
                        </span>
                        {item.status && item.status !== "stable" && (
                          <span className="rounded bg-empty-cell px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-secondary">
                            {item.status}
                          </span>
                        )}
                      </div>
                      <Link
                        href={`/${entityId}#feed-${entityId}-${item.id}`}
                        className="mt-1.5 block text-sm font-medium text-primary hover:text-accent hover:underline"
                      >
                        {item.title}
                      </Link>
                      {item.whatChanged && (
                        <p className="mt-1 text-xs leading-relaxed text-secondary">
                          {item.whatChanged}
                        </p>
                      )}
                      {takePreview && (
                        <div
                          data-release-take-preview
                          className="mt-1.5 rounded border-l-2 border-accent/70 bg-amber-50/60 px-2.5 py-1.5 text-xs leading-relaxed text-primary/90"
                        >
                          <p lang={takeLang} className="line-clamp-2">
                            <span className="mr-1 font-semibold text-accent">
                              {isZhLocale ? "ReleaseLog 点评：" : "ReleaseLog Take: "}
                            </span>
                            {takePreview}
                          </p>
                          {hasMoreLayers && (
                            <Link
                              href={`/${entityId}#feed-${entityId}-${item.id}`}
                              className="mt-1 inline-block text-[11px] font-medium text-accent hover:underline"
                            >
                              {takeParagraphs.length === 3
                                ? isZhLocale
                                  ? "查看完整三层点评 →"
                                  : "Read full 3-layer take →"
                                : isZhLocale
                                  ? "查看完整点评 →"
                                  : "Read full take →"}
                            </Link>
                          )}
                        </div>
                      )}
                    </div>
                    {item.sourceUrl && (
                      <a
                        href={item.sourceUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="shrink-0 text-xs text-accent hover:underline sm:pt-1"
                      >
                        {useZh ? "官方来源 ↗" : "Official source ↗"}
                      </a>
                    )}
                  </li>
                );
              })}
            </ul>
          </section>
        )}

        <section
          className="mt-12 border-t border-slate-200 pt-8"
          aria-labelledby="sources-title"
        >
          <h2 id="sources-title" className="font-serif text-3xl">
            {useZh ? "参考信源与项目记录" : "Sources & project records"}
          </h2>
          <p className="mt-3 text-sm leading-relaxed text-secondary">
            {useZh
              ? "官方文档与代码可能随时间变化。在应用任何建议前，请结合所引用版本、测试范围与自身环境重新核实。信源核验日期表示编辑复核时间，而非功能发布时间。"
              : "Documentation and project code can change. Check the cited revision, fixture scope and your own environment before applying a recommendation. Source-check dates describe editorial review, not a feature release date."}
          </p>
          <ol className="mt-5 space-y-4">
            {sources.map((source) => (
              <li
                key={source.id}
                id={`source-${source.id}`}
                className="scroll-mt-8 rounded-lg border border-slate-200 p-4"
              >
                <a
                  href={source.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-sm font-medium text-accent hover:underline"
                >
                  {source.title} ↗
                </a>
                <p className="mt-2 break-all text-xs text-secondary">
                  {source.kind === "experiment"
                    ? useZh
                      ? "项目受控核验记录"
                      : "Our controlled-check record"
                    : source.kind === "project-record"
                      ? useZh
                        ? "项目源码 / 变更记录"
                        : "Our project source / record"
                      : safeHostname(source.url)}{" "}
                  · {useZh ? "核验于 " : "Checked "}
                  <time dateTime={source.checked}>{source.checked}</time>
                </p>
              </li>
            ))}
          </ol>
        </section>

        {guide.entityIds.length > 0 && (
          <section
            className="mt-10 flex flex-wrap gap-3 border-t border-slate-200 pt-6"
            aria-label={
              useZh ? "相关发布日历" : "Related release calendars"
            }
          >
            {guide.entityIds.map((id) => {
              const label = entityNameById.get(id) ?? id.replace(/-/g, " ");
              return (
                <Link
                  key={id}
                  href={`/${id}`}
                  className="rounded-lg border border-slate-200 px-4 py-3 text-sm text-accent hover:bg-panel"
                >
                  {useZh ? `${label} 发布日历 ↗` : `${label} release calendar ↗`}
                </Link>
              );
            })}
          </section>
        )}
      </article>

      {related.length > 0 && (
        <section className="mt-12 border-t border-slate-200 pt-8">
          <h2 className="font-serif text-2xl">
            {isZhLocale ? "更多深度分析与指南" : "More guides & analysis"}
          </h2>
          <ul className="mt-4 space-y-3">
            {related.map((item) => {
              const itemTitle =
                isZhLocale && item.zh ? item.zh.title : item.title;
              return (
                <li key={item.slug} lang={isZhLocale && item.zh ? "zh" : "en"}>
                  <Link
                    href={`/guides/${item.slug}`}
                    className="text-sm text-accent hover:underline"
                  >
                    {itemTitle} →
                  </Link>
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </main>
  );
}
