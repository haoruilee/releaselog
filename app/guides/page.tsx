import type { Metadata } from "next";
import Link from "next/link";
import { entityMetas } from "@/data";
import {
  isEditorialGenre,
  readingMinutes,
  type EditorialGenre,
} from "@/lib/editorial";
import { listPublishedEditorialArticles } from "@/lib/editorial-store";
import { getLocale } from "@/lib/i18n";

export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const zh = (await getLocale()) === "zh";
  return {
    title: zh ? "深度分析与指南" : "Guides & Analysis",
    description: zh
      ? "基于 ReleaseLog 一手追踪语料与官方文档的原创 AI 发布深度评论、节奏数据简报、开发者实践指南与项目手记。"
      : "Original AI release commentary, cadence data briefings, developer guides, and project field notes grounded in tracked releases and primary vendor documentation.",
    alternates: {
      canonical: "/guides",
      types: {
        "application/atom+xml": "/feeds/editorial.xml",
      },
    },
  };
}

const GENRE_LABELS: Record<EditorialGenre, { en: string; zh: string }> = {
  commentary: { en: "Commentary", zh: "深度评论" },
  "data-briefing": { en: "Data briefing", zh: "数据简报" },
  "weekly-briefing": { en: "Weekly briefing", zh: "每周简报" },
  guide: { en: "Guide", zh: "实践指南" },
  "field-note": { en: "Field note", zh: "项目手记" },
};

const GENRE_BADGE_STYLES: Record<EditorialGenre, string> = {
  commentary: "bg-orange-50 text-accent ring-orange-200",
  "data-briefing": "bg-sky-50 text-sky-800 ring-sky-200",
  "weekly-briefing": "bg-violet-50 text-violet-800 ring-violet-200",
  guide: "bg-emerald-50 text-emerald-800 ring-emerald-200",
  "field-note": "bg-slate-100 text-slate-700 ring-slate-200",
};

const entityNameById = new Map(entityMetas.map((e) => [e.id, e.name]));

type PageProps = {
  searchParams: Promise<{ genre?: string }>;
};

export default async function GuidesPage({ searchParams }: PageProps) {
  const [locale, resolvedSearchParams, allArticles] = await Promise.all([
    getLocale(),
    searchParams,
    listPublishedEditorialArticles(),
  ]);
  const zh = locale === "zh";

  const rawGenre = resolvedSearchParams.genre?.trim();
  const activeGenre: "all" | EditorialGenre =
    rawGenre && isEditorialGenre(rawGenre) ? rawGenre : "all";

  const countByGenre = new Map<EditorialGenre, number>();
  for (const article of allArticles) {
    countByGenre.set(
      article.genre,
      (countByGenre.get(article.genre) ?? 0) + 1,
    );
  }

  const tabs: Array<{ key: "all" | EditorialGenre; label: string; count: number }> = [
    { key: "all", label: zh ? "全部" : "All", count: allArticles.length },
    {
      key: "commentary",
      label: zh ? "深度评论" : "Commentary",
      count: countByGenre.get("commentary") ?? 0,
    },
    {
      key: "data-briefing",
      label: zh ? "数据简报" : "Data Briefings",
      count: countByGenre.get("data-briefing") ?? 0,
    },
    ...((countByGenre.get("weekly-briefing") ?? 0) > 0 ||
    activeGenre === "weekly-briefing"
      ? [
          {
            key: "weekly-briefing" as const,
            label: zh ? "每周简报" : "Weekly Briefings",
            count: countByGenre.get("weekly-briefing") ?? 0,
          },
        ]
      : []),
    {
      key: "guide",
      label: zh ? "实践指南" : "Guides",
      count: countByGenre.get("guide") ?? 0,
    },
    {
      key: "field-note",
      label: zh ? "项目手记" : "Field Notes",
      count: countByGenre.get("field-note") ?? 0,
    },
  ];

  const visibleArticles =
    activeGenre === "all"
      ? allArticles
      : allArticles.filter((article) => article.genre === activeGenre);

  return (
    <main
      className="mx-auto max-w-[1040px] px-6 py-12 sm:px-10"
      data-guides-index
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-xs font-semibold uppercase tracking-[0.2em] text-accent">
          {zh ? "ReleaseLog 深度分析与指南" : "ReleaseLog Guides & Analysis"}
        </p>
        <div className="flex flex-wrap items-center gap-4 text-xs">
          <a
            href="/feeds/editorial.xml"
            className="font-medium text-accent hover:underline"
          >
            {zh ? "分析 Atom 订阅源 ↗" : "Editorial Atom feed ↗"}
          </a>
          {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
          <a
            href="/api/v1/editorial"
            className="text-secondary hover:text-primary hover:underline"
          >
            JSON API
          </a>
        </div>
      </div>

      <h1 className="editorial-title mt-4 text-4xl sm:text-5xl">
        {zh
          ? "深度分析：从更新日志到工程判断。"
          : "Guides & Analysis: from release logs to engineering decisions."}
      </h1>
      <p className="mt-6 max-w-3xl text-base leading-relaxed text-secondary">
        {zh
          ? "官方文档说明新能力是什么；ReleaseLog 原创评论、语料库数据简报、实践指南与项目手记进一步分析跨实验室趋势、迁移风险、架构取舍与核验方法。文档事实、追踪数据、编辑评论与假设案例均明确区分。"
          : "Official changelogs announce what shipped. ReleaseLog original commentary, corpus data briefings, developer guides, and project field notes examine cross-lab patterns, migration tradeoffs, operational fit, and verification steps. Documented facts, tracked corpus data, editorial commentary, and hypothetical examples are labeled separately."}
      </p>

      <nav
        aria-label={zh ? "按类型筛选文章" : "Filter articles by genre"}
        className="mt-8 flex flex-wrap gap-2"
        data-genre-tabs
      >
        {tabs.map((tab) => {
          const isActive = activeGenre === tab.key;
          const href =
            tab.key === "all"
              ? "/guides"
              : `/guides?genre=${encodeURIComponent(tab.key)}`;
          return (
            <Link
              key={tab.key}
              href={href}
              data-genre-tab={tab.key}
              aria-current={isActive ? "page" : undefined}
              className={`inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-sm font-medium transition-colors ${
                isActive
                  ? "bg-accent text-white"
                  : "border border-slate-200 bg-white text-secondary hover:border-accent/40 hover:text-primary"
              }`}
            >
              <span>{tab.label}</span>
              <span
                className={`text-xs ${
                  isActive ? "text-white/85" : "text-secondary/80"
                }`}
              >
                {tab.count}
              </span>
            </Link>
          );
        })}
      </nav>

      {visibleArticles.length === 0 ? (
        <div className="mt-10 rounded-xl border border-slate-200 bg-panel p-8 text-center">
          <p className="text-sm text-secondary">
            {zh
              ? "当前分类下暂无已发布文章。"
              : "No published articles in this category yet."}
          </p>
          <Link
            href="/guides"
            className="mt-3 inline-block text-sm font-medium text-accent hover:underline"
          >
            {zh ? "查看全部文章 →" : "View all articles →"}
          </Link>
        </div>
      ) : (
        <div className="mt-8 divide-y divide-slate-200 border-y border-slate-200">
          {visibleArticles.map((guide) => {
            const useZh = zh && Boolean(guide.zh);
            const title = useZh ? guide.zh!.title : guide.title;
            const description = useZh
              ? guide.zh!.description
              : guide.description;
            const cardLang = useZh ? "zh" : "en";
            const mins = readingMinutes(guide, useZh ? "zh" : "en");
            const genreLabel = GENRE_LABELS[guide.genre][zh ? "zh" : "en"];
            const entityNames = guide.entityIds
              .slice(0, 4)
              .map((id) => entityNameById.get(id) ?? id.replace(/-/g, " "));
            const extraEntities = Math.max(0, guide.entityIds.length - 4);

            return (
              <article
                key={guide.slug}
                lang={cardLang}
                className="py-8"
                data-guide-card
                data-genre={guide.genre}
              >
                <div className="flex flex-wrap items-center gap-2 text-xs text-secondary">
                  <span
                    className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold ring-1 ${GENRE_BADGE_STYLES[guide.genre]}`}
                  >
                    {genreLabel}
                  </span>
                  {zh && !guide.zh && (
                    <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] text-secondary ring-1 ring-slate-200">
                      英文原文
                    </span>
                  )}
                  {entityNames.length > 0 && (
                    <span>
                      {entityNames.join(" · ")}
                      {extraEntities > 0 ? ` +${extraEntities}` : ""}
                    </span>
                  )}
                  <span>·</span>
                  <span>
                    {zh ? `约 ${mins} 分钟阅读` : `${mins} min read`}
                  </span>
                </div>

                <h2 className="mt-3 font-serif text-3xl leading-tight">
                  <Link
                    href={`/guides/${guide.slug}`}
                    className="text-primary hover:text-accent"
                  >
                    {title}
                  </Link>
                </h2>
                <p className="mt-3 max-w-3xl text-sm leading-relaxed text-secondary">
                  {description}
                </p>

                <div className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-secondary">
                  <span>
                    {zh ? "发布于 " : "Published "}
                    <time dateTime={guide.publishedAt}>{guide.publishedAt}</time>
                  </span>
                  <span>·</span>
                  <span>
                    {zh ? "信源核验 " : "Sources checked "}
                    <time dateTime={guide.reviewedAt}>{guide.reviewedAt}</time>
                  </span>
                  {guide.releaseIds && guide.releaseIds.length > 0 && (
                    <>
                      <span>·</span>
                      <span>
                        {zh
                          ? `引用 ${guide.releaseIds.length} 条追踪发布`
                          : `${guide.releaseIds.length} tracked releases cited`}
                      </span>
                    </>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}

      <section
        id="editorial-method"
        className="mt-12 rounded-xl border border-slate-200 bg-panel p-6"
      >
        <h2 className="font-serif text-2xl">
          {zh ? "编辑方法与信源边界" : "How these analyses and guides are made"}
        </h2>
        <p className="mt-4 text-sm leading-relaxed text-secondary">
          {zh
            ? "ReleaseLog 的原创评论、数据简报与指南基于我们持续维护的追踪发布语料与对应官方文档起草，并经由独立核验流程对照一手文档链接、数据库记录与代码检查结果进行交叉核对（不声称经过外部人工专家同行评审）。文章明确区分官方文档事实、语料库统计数据、项目实测观察、编辑评论与假设案例；不虚构基准跑分或作者头衔。信源核验日期表示最近一次核查日期，不代表产品发布日期。"
            : "ReleaseLog commentary, data briefings, and guides are drafted against our tracked release corpus and primary vendor documentation, then checked in a separate verification pass against linked official URLs, database counts, and project check records; these articles are not claimed to be peer-reviewed by external human experts. Documented facts, corpus statistics, project observations, editorial commentary, and hypothetical examples are labeled separately. We do not fabricate benchmark results or credentials. A source-check date reflects editorial review, not a product release date."}
        </p>
        <p className="mt-4 text-sm text-secondary">
          {zh
            ? "发现错误？请附上文章链接和官方来源联系："
            : "Found an error? Send the article URL and primary-source correction to "}
          <a
            href="mailto:haoruileee@gmail.com"
            className="break-all text-accent underline"
          >
            haoruileee@gmail.com
          </a>
          .
        </p>
      </section>
    </main>
  );
}
