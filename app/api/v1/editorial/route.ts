import { unstable_noStore as noStore } from "next/cache";
import { NextResponse } from "next/server";
import { API_SCHEMA_VERSION } from "@/lib/api-constants";
import { readingMinutes } from "@/lib/editorial";
import { queryPublishedEditorialArticles } from "@/lib/editorial-store";

export async function GET(request: Request) {
  if (
    process.env.STATIC_EXPORT !== "1" &&
    process.env.NEXT_PUBLIC_USE_SERVER_DATA !== "0"
  ) {
    noStore();
  }

  const staticExport = process.env.STATIC_EXPORT === "1";
  const searchParams = staticExport
    ? new URLSearchParams()
    : new URL(request.url).searchParams;

  const entity = searchParams.get("entity")?.trim() || undefined;
  const genre = searchParams.get("genre")?.trim() || undefined;
  const limitParam = searchParams.get("limit");
  const parsedLimit =
    limitParam !== null && limitParam !== ""
      ? Number.parseInt(limitParam, 10)
      : 50;
  const limit = Number.isFinite(parsedLimit)
    ? Math.max(1, Math.min(100, parsedLimit))
    : 50;
  const includeBody =
    searchParams.get("includeBody") === "1" ||
    searchParams.get("includeBody") === "true";

  const matched = await queryPublishedEditorialArticles({ entity, genre });
  const total = matched.length;
  const page = matched.slice(0, limit).map((article) => {
    const base = {
      slug: article.slug,
      genre: article.genre,
      title: article.title,
      description: article.description,
      entityIds: article.entityIds,
      releaseIds: article.releaseIds ?? [],
      keyTakeaways: article.keyTakeaways ?? [],
      publishedAt: article.publishedAt,
      reviewedAt: article.reviewedAt,
      featured: Boolean(article.featured),
      readingMinutes: readingMinutes(article, "en"),
      readingMinutesZh: article.zh ? readingMinutes(article, "zh") : undefined,
      hasZh: Boolean(article.zh),
      sourceCount: article.sources.length,
      sectionCount: article.sections.length,
      url: `/guides/${article.slug}`,
      zh: article.zh
        ? includeBody
          ? article.zh
          : {
              title: article.zh.title,
              description: article.zh.description,
              ...(article.zh.keyTakeaways
                ? { keyTakeaways: article.zh.keyTakeaways }
                : {}),
            }
        : undefined,
    };

    if (!includeBody) return base;
    return {
      ...base,
      authorMethod: article.authorMethod,
      sourceIds: article.sourceIds,
      sources: article.sources,
      dataTables: article.dataTables ?? [],
      sections: article.sections,
    };
  });

  return NextResponse.json({
    schemaVersion: API_SCHEMA_VERSION,
    query: { entity, genre, limit, includeBody },
    total,
    articles: page,
  });
}
