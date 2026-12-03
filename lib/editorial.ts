import checks from "@/public/research/editorial-field-checks-20261110.json";
import content from "@/data/editorial-guides.json";

export const EDITORIAL_GENRES = [
  "guide",
  "field-note",
  "commentary",
  "data-briefing",
  "weekly-briefing",
] as const;

export type EditorialGenre = (typeof EDITORIAL_GENRES)[number];

export const GUIDE_SECTION_KINDS = [
  "documented",
  "analysis",
  "example",
  "checklist",
  "observed",
  "data",
  "commentary",
  "comparison",
] as const;

export type GuideSectionKind = (typeof GUIDE_SECTION_KINDS)[number];

export const EDITORIAL_STATUSES = ["published", "draft", "archived"] as const;

export type EditorialStatus = (typeof EDITORIAL_STATUSES)[number];

export type EditorialSource = {
  id: string;
  title: string;
  url: string;
  checked: string;
  kind?: string;
};

export type EditorialDataTable = {
  caption: string;
  headers: string[];
  rows: string[][];
};

export type GuideSection = {
  heading: string;
  kind: GuideSectionKind;
  paragraphs: string[];
  items?: string[];
  sourceIds: string[];
};

export type LocalizedGuideSection = Omit<GuideSection, "sourceIds"> & {
  sourceIds?: string[];
};

export type EditorialGuideZh = {
  title: string;
  description: string;
  authorMethod?: string;
  keyTakeaways?: string[];
  dataTables?: EditorialDataTable[];
  sections: LocalizedGuideSection[];
};

export type EditorialGuide = {
  slug: string;
  title: string;
  description: string;
  entityIds: string[];
  sourceIds: string[];
  publishedAt: string;
  reviewedAt: string;
  sections: GuideSection[];
  genre?: EditorialGenre;
  evidenceKeys?: string[];
  evidenceScope?: string;
  releaseIds?: string[];
  keyTakeaways?: string[];
  dataTables?: EditorialDataTable[];
  authorMethod?: string;
  featured?: boolean;
  zh?: EditorialGuideZh;
  sources?: EditorialSource[];
  status?: EditorialStatus;
};

export function isEditorialGenre(value: unknown): value is EditorialGenre {
  return (
    typeof value === "string" &&
    (EDITORIAL_GENRES as readonly string[]).includes(value)
  );
}

export function isGuideSectionKind(value: unknown): value is GuideSectionKind {
  return (
    typeof value === "string" &&
    (GUIDE_SECTION_KINDS as readonly string[]).includes(value)
  );
}

export function isEditorialStatus(value: unknown): value is EditorialStatus {
  return (
    typeof value === "string" &&
    (EDITORIAL_STATUSES as readonly string[]).includes(value)
  );
}

export function normalizeEditorialGenre(genre?: string | null): EditorialGenre {
  if (isEditorialGenre(genre)) return genre;
  return "guide";
}

export const guides = content.articles as EditorialGuide[];
export const editorialSources = content.sources as EditorialSource[];
export const getGuide = (slug: string) =>
  guides.find((guide) => guide.slug === slug);

export function readingMinutes(
  guide: EditorialGuide,
  locale: "en" | "zh" = "en",
): number {
  if (locale === "zh" && guide.zh && Array.isArray(guide.zh.sections) && guide.zh.sections.length > 0) {
    const text = guide.zh.sections
      .flatMap((section) => [...(section.paragraphs ?? []), ...(section.items ?? [])])
      .join(" ");
    const cjkChars = (text.match(/[\u4e00-\u9fff\u3400-\u4dbf]/g) ?? []).length;
    const latinWords = text
      .replace(/[\u4e00-\u9fff\u3400-\u4dbf]/g, " ")
      .trim()
      .split(/\s+/)
      .filter(Boolean).length;
    return Math.max(1, Math.ceil(cjkChars / 400 + latinWords / 200));
  }
  const body = guide.sections
    .flatMap((section) => [...(section.paragraphs ?? []), ...(section.items ?? [])])
    .join(" ")
    .trim();
  if (!body) return 1;
  const words = body.split(/\s+/).length;
  return Math.max(1, Math.ceil(words / 200));
}

export const projectChecks = checks;

export function evidenceRows(key: string): [string, string][] {
  const g = checks.groups;
  if (key === "reviewBoundary")
    return [
      ["Controlled normalizer cases", String(g.reviewBoundary.cases)],
      ["Supplied score 0.85", g.reviewBoundary.atThreshold],
      ["Supplied score 0.84", g.reviewBoundary.belowThreshold],
      [
        "Missing, unknown or duplicate decisions",
        g.reviewBoundary.missingUnknownAndDuplicateDecisions,
      ],
    ];
  if (key === "datesAndIdentity")
    return [
      ["Controlled parser cases", String(g.datesAndIdentity.cases)],
      ["Tracking-query variants", g.datesAndIdentity.queryVariants],
      [
        "Future date / forecast",
        `${g.datesAndIdentity.futureDate} / ${g.datesAndIdentity.forecast}`,
      ],
      ["Merged output records", String(g.datesAndIdentity.mergedRecords)],
      ["Retained event date", g.datesAndIdentity.retainedEventDate],
    ];
  if (key === "domCounting")
    return [
      [
        "Controlled fixture: raw markers / article nodes",
        `${g.domCounting.fixture.rawMarkerOccurrences} / ${g.domCounting.fixture.renderedArticleNodes}`,
      ],
      [
        "Pre-batch public snapshot: raw markers / article nodes",
        `${g.domCounting.publicSnapshot.rawMarkerOccurrences} / ${g.domCounting.publicSnapshot.renderedArticleNodes}`,
      ],
      ["Public snapshot collected", g.domCounting.publicSnapshot.collectedAt],
    ];
  if (key === "staticAssets")
    return [
      ["Controlled merge cases", String(g.staticAssets.cases)],
      [
        "Old files / merged files",
        `${g.staticAssets.oldFiles} / ${g.staticAssets.mergedFiles}`,
      ],
      [
        "Old content hash preserved",
        g.staticAssets.oldContentHashPreserved ? "yes" : "no",
      ],
      [
        "Different bytes at the same path",
        g.staticAssets.changedBytesAtSamePath,
      ],
    ];
  return [];
}
