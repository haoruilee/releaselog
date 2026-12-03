export const MONTH_NAMES: readonly string[];
export const datedSectionPattern: RegExp;

export type DatedSectionEntry = {
  publishedDate: string;
  dateText: string;
  title: string;
  body: string;
};

export type SitemapEntry = {
  url: string;
  lastmod: string;
};

export function stripHtml(html: string): string;
export function decodeBasicHtmlEntities(value: string): string;
export function normalizeWhitespace(value: string): string;
export function normalizePageFingerprintText(value: string): string;
export function monthNumberFromName(month: string): string | null;
export function toValidIsoDate(year: string | number, month: string | number, day: string | number): string | null;
export function normalizeOptionalDate(value: string | null): string | null;
export function dateFromMatch(match: RegExpExecArray | RegExpMatchArray): string;
export function titleFromDatedSection(dateText: string, sectionText: string): string;
export function extractXmlText(value: unknown): string;
export function extractFeedBody(entry: Record<string, unknown>): string;
export function enrichFeedEntryTitle(rawTitle: string, body: string): string;
export function inferPublishedAtFromResult(
  result: { body: string; finalUrl: string },
  strippedText: string,
  options?: { preferStructuredDate?: boolean; fallbackPublishedAt?: string | null },
): string | null;
export function extractDatedReleaseSections(
  rawBody: string,
  strippedText: string,
  options?: { maxSections?: number; sectionFormat?: string | null; referenceDate?: Date },
): DatedSectionEntry[];
export function discoverXmlSitemapEntries(
  body: string,
  matcher?: (url: string) => boolean,
  options?: { sortByUrlDesc?: boolean },
): SitemapEntry[];
