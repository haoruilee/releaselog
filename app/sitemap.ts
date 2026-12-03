import { listPublishedEditorialArticles } from "@/lib/editorial-store";
import { getLiveResetEvents } from "@/lib/reset-log-live";
import type { MetadataRoute } from "next";
import { getSiteUrl } from "@/lib/site-url";
import { entityMetas } from "@/data";
import { RESET_AGENT_SLUGS } from "@/data/reset-log";

export const dynamic = "force-dynamic";

function safeDate(iso: string | undefined, fallback: Date): Date {
  if (!iso) return fallback;
  const parsed = new Date(iso);
  return Number.isNaN(parsed.getTime()) ? fallback : parsed;
}

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const base = getSiteUrl();
  const now = new Date();
  const articles = await listPublishedEditorialArticles();
  const guideReviewDate = articles.reduce(
    (latest, guide) => {
      const candidate = guide.reviewedAt || guide.publishedAt;
      return candidate > latest ? candidate : latest;
    },
    "2026-11-10",
  );
  const guideLastMod = safeDate(guideReviewDate, now);

  const HOME_ENTITY_ID = "anthropic-team";

  const entityRoutes: MetadataRoute.Sitemap = entityMetas.map((e) => ({
    url: `${base}/${e.id}`,
    lastModified: now,
    changeFrequency: "daily",
    priority: e.id === HOME_ENTITY_ID ? 1 : 0.9,
  }));

  // One entry per reset event — each has its own static detail page at
  // /reset-log/{slug}. Adding a new event auto-extends the sitemap.
  const resetEventRoutes: MetadataRoute.Sitemap = (await getLiveResetEvents()).map((e) => ({
    url: `${base}/reset-log/${e.slug}`,
    lastModified: safeDate(e.effectiveDate ?? e.date, now),
    changeFrequency: "yearly",
    priority: 0.6,
  }));

  const resetAgentRoutes: MetadataRoute.Sitemap = RESET_AGENT_SLUGS.map((agent) => ({
    url: `${base}/reset-log/${agent}`,
    lastModified: now,
    changeFrequency: "weekly",
    priority: 0.7,
  }));

  // The site root (`/`) renders the same content as `/anthropic-team` and
  // declares its canonical URL as `/anthropic-team`. To avoid sending Google
  // duplicate-canonical signals we list `/anthropic-team` only (priority 1
  // above) and skip a separate `/` entry.
  return [
    ...entityRoutes,
    {
      url: `${base}/guides`,
      lastModified: guideLastMod,
      changeFrequency: "weekly",
      priority: 0.8,
    },
    {
      url: `${base}/feeds/editorial.xml`,
      lastModified: guideLastMod,
      changeFrequency: "weekly",
      priority: 0.6,
    },
    ...articles.map((guide) => ({
      url: `${base}/guides/${guide.slug}`,
      lastModified: safeDate(guide.reviewedAt || guide.publishedAt, guideLastMod),
      changeFrequency: "weekly" as const,
      priority: 0.7,
    })),
    { url: `${base}/advertise`, lastModified: now, changeFrequency: "monthly", priority: 0.4 },
    { url: `${base}/sources`, lastModified: now, changeFrequency: "weekly", priority: 0.5 },
    { url: `${base}/reset-log`, lastModified: now, changeFrequency: "weekly", priority: 0.7 },
    ...resetAgentRoutes,
    ...resetEventRoutes,
    { url: `${base}/pricing`, lastModified: now, changeFrequency: "monthly", priority: 0.6 },
    { url: `${base}/subscribe`, lastModified: now, changeFrequency: "monthly", priority: 0.4 },
    { url: `${base}/privacy`, lastModified: now, changeFrequency: "yearly", priority: 0.3 },
  ];
}
