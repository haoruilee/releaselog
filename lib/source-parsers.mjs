import { XMLParser } from "fast-xml-parser";

export const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

const MONTH_ABBREVS = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

export const datedSectionPattern = new RegExp(
  `\\b(${MONTH_NAMES.join("|")})\\s+(\\d{1,2}),\\s+(\\d{4})\\b`,
  "g",
);

const bareDateTitlePattern = new RegExp(
  `^(?:(?:${MONTH_NAMES.join("|")})\\s+\\d{1,2},\\s+\\d{4}|\\d{4}-\\d{2}-\\d{2})$`,
  "i",
);

const shortMonthToken =
  "January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept|Sep|Oct|Nov|Dec";

const ddMonYyyyPattern = new RegExp(
  `\\b(\\d{1,2})\\s+(${shortMonthToken})\\.?\\s+(20[2-3]\\d)\\b`,
  "i",
);

const monDdYyyyPattern = new RegExp(
  `\\b(${shortMonthToken})\\.?\\s+(\\d{1,2}),\\s+(20[2-3]\\d)\\b`,
  "i",
);

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "",
  trimValues: true,
});

export function stripHtml(html) {
  return String(html ?? "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function decodeBasicHtmlEntities(value) {
  return String(value ?? "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;|&#x27;/gi, "'")
    .replace(/\u200b/g, "");
}

export function normalizeWhitespace(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

export function normalizePageFingerprintText(value) {
  return normalizeWhitespace(value)
    .replace(/\bUpdated:?\s+(?:just now|\d+\s+(?:minute|minutes|hour|hours|day|days)\s+ago)\b/gi, "Updated")
    .replace(/\bLast updated:?\s+(?:just now|\d+\s+(?:minute|minutes|hour|hours|day|days)\s+ago)\b/gi, "Last updated")
    .replace(/\bUpdated\s+\d+\s+(?:minute|minutes|hour|hours|day|days)\s+ago\b/gi, "Updated")
    .replace(/\b\d+\s+(?:minute|minutes|hour|hours)\s+ago\b/gi, "")
    .replace(/\bToday at \d{1,2}:\d{2}(?:\s?[AP]M)?\b/gi, "Today")
    .replace(/\bYesterday at \d{1,2}:\d{2}(?:\s?[AP]M)?\b/gi, "Yesterday")
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\s?(?:AM|PM)?\b/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function monthNumberFromName(month) {
  const key = String(month ?? "").trim().toLowerCase().replace(/\.$/, "");
  const num = MONTH_ABBREVS[key];
  return num ? String(num).padStart(2, "0") : null;
}

export function toValidIsoDate(year, month, day) {
  const y = Number(year);
  const m = Number(month);
  const d = Number(day);
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return null;
  if (y < 2020 || y > 2035 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const iso = `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  const dt = new Date(`${iso}T00:00:00.000Z`);
  if (Number.isNaN(dt.getTime()) || dt.toISOString().slice(0, 10) !== iso) return null;
  return iso;
}

export function normalizeOptionalDate(value) {
  if (!value) return null;
  const trimmed = String(value).trim();
  if (!trimmed) return null;
  const isoPrefix = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (isoPrefix) {
    const valid = toValidIsoDate(isoPrefix[1], isoPrefix[2], isoPrefix[3]);
    return valid ? `${valid}T00:00:00.000Z` : null;
  }
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) return null;
  const iso = new Date(parsed).toISOString();
  const y = Number(iso.slice(0, 4));
  if (y < 2020 || y > 2035) return null;
  return iso;
}

export function dateFromMatch(match) {
  const m = monthNumberFromName(match[1] ?? "") ?? "01";
  return `${match[3]}-${m}-${String(match[2] ?? "").padStart(2, "0")}`;
}

export function titleFromDatedSection(dateText, sectionText) {
  const withoutDate = normalizeWhitespace(
    sectionText.startsWith(dateText) ? sectionText.slice(dateText.length) : sectionText,
  );
  const words = withoutDate.split(" ").filter(Boolean);
  const titleWords = words.slice(0, 14);
  return normalizeWhitespace(`${dateText} — ${titleWords.join(" ")}`) || dateText;
}

export function extractXmlText(value) {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (!value || typeof value !== "object") return "";
  return String(value["#text"] ?? "").trim();
}

export function extractFeedBody(entry) {
  const raw = entry?.summary ?? entry?.description ?? entry?.content ?? "";
  if (typeof raw === "string") {
    return raw.slice(0, 2400);
  }
  const text = extractXmlText(raw);
  if (!text) return "";
  const cleaned = /<[a-z][\s\S]*?>/i.test(text)
    ? normalizeWhitespace(decodeBasicHtmlEntities(stripHtml(text)))
    : normalizeWhitespace(decodeBasicHtmlEntities(text));
  return cleaned.slice(0, 2400);
}

export function enrichFeedEntryTitle(rawTitle, body) {
  const title = normalizeWhitespace(decodeBasicHtmlEntities(rawTitle)) || "Feed updated";
  if (bareDateTitlePattern.test(title) && body && body.trim()) {
    return titleFromDatedSection(title, `${title} ${body}`);
  }
  return title;
}

function extractDateFromUrl(url) {
  if (!url) return null;
  const isoSlug = url.match(/\/(20[2-3]\d)-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])(?:[-/]|$)/);
  if (isoSlug) {
    const valid = toValidIsoDate(isoSlug[1], isoSlug[2], isoSlug[3]);
    if (valid) return `${valid}T00:00:00.000Z`;
  }
  const deepseekSlug = url.match(/\/news(2[4-9])(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])\/?$/i);
  if (deepseekSlug) {
    const valid = toValidIsoDate(`20${deepseekSlug[1]}`, deepseekSlug[2], deepseekSlug[3]);
    if (valid) return `${valid}T00:00:00.000Z`;
  }
  return null;
}

function extractStructuredDateFromHtml(html, strippedText, url) {
  const sourceHtml = String(html ?? "");
  const metaMatch =
    sourceHtml.match(
      /<meta[^>]+(?:property|name)=["'](?:article:published_time|og:article:published_time|pubdate|publish_date|date)["'][^>]+content=["']([^"']+)["']/i,
    )?.[1] ??
    sourceHtml.match(
      /<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["'](?:article:published_time|og:article:published_time|pubdate|publish_date|date)["']/i,
    )?.[1];
  const normalizedMeta = normalizeOptionalDate(metaMatch ?? null);
  if (normalizedMeta) return normalizedMeta;

  const timeMatch = sourceHtml.match(/<time[^>]+datetime=["']([^"']+)["']/i)?.[1];
  const normalizedTime = normalizeOptionalDate(timeMatch ?? null);
  if (normalizedTime) return normalizedTime;

  const jsonLdMatch = sourceHtml.match(/"datePublished"\s*:\s*"([^"]+)"/i)?.[1];
  const normalizedJsonLd = normalizeOptionalDate(jsonLdMatch ?? null);
  if (normalizedJsonLd) return normalizedJsonLd;

  const headText = normalizePageFingerprintText(strippedText).slice(0, 2500);
  const ddMonMatch = headText.match(ddMonYyyyPattern);
  if (ddMonMatch) {
    const m = monthNumberFromName(ddMonMatch[2]);
    const valid = m ? toValidIsoDate(ddMonMatch[3], m, ddMonMatch[1]) : null;
    if (valid) return `${valid}T00:00:00.000Z`;
  }

  const monDdMatch = headText.match(monDdYyyyPattern);
  if (monDdMatch) {
    const m = monthNumberFromName(monDdMatch[1]);
    const valid = m ? toValidIsoDate(monDdMatch[3], m, monDdMatch[2]) : null;
    if (valid) return `${valid}T00:00:00.000Z`;
  }

  const headIsoMatch = headText.match(/\b(20[2-3]\d)[.-](0[1-9]|1[0-2])[.-](0[1-9]|[12]\d|3[01])\b/);
  if (headIsoMatch) {
    const valid = toValidIsoDate(headIsoMatch[1], headIsoMatch[2], headIsoMatch[3]);
    if (valid) return `${valid}T00:00:00.000Z`;
  }

  const jsonLdModifiedMatch = sourceHtml.match(/"dateModified"\s*:\s*"([^"]+)"/i)?.[1];
  const normalizedJsonLdModified = normalizeOptionalDate(jsonLdModifiedMatch ?? null);
  if (normalizedJsonLdModified) return normalizedJsonLdModified;

  return extractDateFromUrl(url);
}

export function inferPublishedAtFromResult(result, strippedText, options = {}) {
  const text = String(strippedText ?? "");
  const readerPublishedAt = (
    text.match(/Published Time:\s*([0-9]{4}-[0-9]{2}-[0-9]{2}(?:T[0-9:.+-]+Z?)?)/i)?.[1] ??
    text.match(/^Published Time:\s*(.+)$/im)?.[1]
  )?.trim();
  const normalizedReader = normalizeOptionalDate(readerPublishedAt ?? null);
  if (normalizedReader) return normalizedReader;

  const preferStructured = options.preferStructuredDate === true;
  if (preferStructured) {
    const structured = extractStructuredDateFromHtml(result?.body ?? "", text, result?.finalUrl ?? "");
    if (structured) return structured;
  }

  const normalized = normalizePageFingerprintText(text);
  const fullMonthMatch = [...normalized.matchAll(datedSectionPattern)][0];
  if (fullMonthMatch) {
    return `${dateFromMatch(fullMonthMatch)}T00:00:00.000Z`;
  }

  if (!preferStructured) {
    const structured = extractStructuredDateFromHtml(result?.body ?? "", text, result?.finalUrl ?? "");
    if (structured) return structured;
  }

  return normalizeOptionalDate(options.fallbackPublishedAt ?? null);
}

function stripMarkdownSyntax(md) {
  return normalizeWhitespace(
    String(md ?? "")
      .replace(/```[\s\S]*?```/g, " ")
      .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1")
      .replace(/[*_`#>]+/g, " ")
      .replace(/\s+/g, " "),
  );
}

function extractIsoDateHeadingSections(strippedText, maxSections) {
  const normalized = normalizePageFingerprintText(decodeBasicHtmlEntities(strippedText));
  const pattern = /\bDate:\s*(20[2-3]\d)-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])\b/g;
  const matches = [...normalized.matchAll(pattern)];
  if (matches.length === 0) return [];

  const seenDates = new Set();
  const sections = [];
  for (let i = 0; i < matches.length && sections.length < maxSections; i += 1) {
    const match = matches[i];
    const isoDate = toValidIsoDate(match[1], match[2], match[3]);
    if (!isoDate || seenDates.has(isoDate)) continue;
    const start = match.index ?? 0;
    const nextStart = matches[i + 1]?.index ?? normalized.length;
    const rawSlice = normalizeWhitespace(normalized.slice(start, nextStart));
    const afterLabel = normalizeWhitespace(rawSlice.slice(match[0].length));
    if (afterLabel.length < 24) continue;
    seenDates.add(isoDate);
    const body = normalizeWhitespace(`${isoDate} ${afterLabel}`).slice(0, 2400);
    sections.push({
      publishedDate: isoDate,
      dateText: isoDate,
      title: titleFromDatedSection(isoDate, body),
      body,
    });
  }
  return sections;
}

function extractMarkdownMonthYearSections(rawBody, maxSections) {
  const lines = String(rawBody ?? "").replace(/\r\n/g, "\n").split("\n");
  const monthHeadingRe = new RegExp(`^##\\s+(${MONTH_NAMES.join("|")}),?\\s+(20[2-3]\\d)\\b`, "i");
  const dayHeadingRe = new RegExp(`^###\\s+(${shortMonthToken})\\.?\\s+(\\d{1,2})\\b`, "i");

  let activeYear = null;
  const sections = [];
  let current = null;

  const flush = () => {
    if (!current) return;
    const content = stripMarkdownSyntax(current.lines.join(" "));
    if (content) {
      const body = normalizeWhitespace(`${current.dateText} ${content}`).slice(0, 2400);
      sections.push({
        publishedDate: current.publishedDate,
        dateText: current.dateText,
        title: titleFromDatedSection(current.dateText, body),
        body,
      });
    }
    current = null;
  };

  for (const line of lines) {
    const monthMatch = line.match(monthHeadingRe);
    if (monthMatch) {
      flush();
      activeYear = Number(monthMatch[2]);
      if (sections.length >= maxSections) break;
      continue;
    }
    const dayMatch = line.match(dayHeadingRe);
    if (dayMatch && activeYear) {
      flush();
      if (sections.length >= maxSections) break;
      const mStr = monthNumberFromName(dayMatch[1]);
      const dayNum = Number(dayMatch[2]);
      const isoDate = mStr ? toValidIsoDate(activeYear, Number(mStr), dayNum) : null;
      if (!isoDate) continue;
      const fullMonth = MONTH_NAMES[Number(mStr) - 1];
      const dateText = `${fullMonth} ${dayNum}, ${activeYear}`;
      current = { publishedDate: isoDate, dateText, lines: [] };
      continue;
    }
    if (current) {
      current.lines.push(line);
    }
  }
  flush();
  return sections.slice(0, maxSections);
}

function extractMonthYearHtmlSections(rawBody, maxSections, referenceDate = new Date()) {
  const html = String(rawBody ?? "");
  const mainSlice = html.match(/<main[\s\S]*?<\/main>/i)?.[0] ?? html;
  const tokenRe = new RegExp(
    `<h2[^>]*>([\\s\\S]*?)<\\/h2>|<div[^>]*class="[^"]*\\brelative\\b[^"]*"[^>]*>\\s*(${shortMonthToken})\\.?\\s+(\\d{1,2})\\s*<span[^>]*>`,
    "gi",
  );
  const headingMonthRe = new RegExp(`^(${MONTH_NAMES.join("|")})(?:\\s+(20[2-3]\\d))?$`, "i");

  const tokens = [...mainSlice.matchAll(tokenRe)];
  if (tokens.length === 0) return [];

  const refYear = referenceDate.getUTCFullYear();
  const refMonth = referenceDate.getUTCMonth() + 1;
  let activeYear = refYear;
  const sections = [];

  for (let i = 0; i < tokens.length && sections.length < maxSections; i += 1) {
    const tok = tokens[i];
    if (tok[1] !== undefined) {
      const headingText = normalizeWhitespace(decodeBasicHtmlEntities(stripHtml(tok[1])));
      const hm = headingText.match(headingMonthRe);
      if (hm) {
        const mNum = Number(monthNumberFromName(hm[1]) ?? refMonth);
        if (hm[2]) {
          activeYear = Number(hm[2]);
        } else {
          activeYear = mNum <= refMonth ? refYear : refYear - 1;
        }
      }
      continue;
    }
    const mStr = monthNumberFromName(tok[2]);
    const dayNum = Number(tok[3]);
    const isoDate = mStr ? toValidIsoDate(activeYear, Number(mStr), dayNum) : null;
    if (!isoDate) continue;

    const start = (tok.index ?? 0) + tok[0].length;
    const end = tokens[i + 1]?.index ?? mainSlice.length;
    const rawEntry = mainSlice.slice(start, end);
    const cleaned = normalizePageFingerprintText(decodeBasicHtmlEntities(stripHtml(rawEntry)));
    if (!cleaned) continue;

    const fullMonth = MONTH_NAMES[Number(mStr) - 1];
    const dateText = `${fullMonth} ${dayNum}, ${activeYear}`;
    const body = normalizeWhitespace(`${dateText} ${cleaned}`).slice(0, 2400);
    sections.push({
      publishedDate: isoDate,
      dateText,
      title: titleFromDatedSection(dateText, body),
      body,
    });
  }

  return sections;
}

function extractMarkdownIsoDateSections(rawBody, maxSections) {
  const lines = String(rawBody ?? "").replace(/\r\n/g, "\n").split("\n");
  const dateHeadingRe = /^\s*(?:\*\*|#{2,4}\s+)(20[2-3]\d)-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])(?:\*\*)?\s*$/;

  const seenDates = new Set();
  const sections = [];
  let current = null;

  const flush = () => {
    if (!current) return;
    const content = stripMarkdownSyntax(current.lines.join(" "));
    if (content && content.length >= 16) {
      const body = normalizeWhitespace(`${current.publishedDate} ${content}`).slice(0, 2400);
      sections.push({
        publishedDate: current.publishedDate,
        dateText: current.publishedDate,
        title: titleFromDatedSection(current.publishedDate, body),
        body,
      });
    }
    current = null;
  };

  for (const line of lines) {
    const match = line.match(dateHeadingRe);
    if (match) {
      flush();
      if (sections.length >= maxSections) break;
      const isoDate = toValidIsoDate(match[1], match[2], match[3]);
      if (!isoDate || seenDates.has(isoDate)) continue;
      seenDates.add(isoDate);
      current = { publishedDate: isoDate, lines: [] };
      continue;
    }
    if (current) {
      current.lines.push(line);
    }
  }
  flush();
  return sections.slice(0, maxSections);
}

export function extractDatedReleaseSections(rawBody, strippedText, options = {}) {
  const maxSections = Math.max(1, Math.min(20, Number(options.maxSections) || 8));
  const sectionFormat = typeof options.sectionFormat === "string" ? options.sectionFormat : null;
  const referenceDate = options.referenceDate instanceof Date ? options.referenceDate : new Date();

  if (sectionFormat === "iso_date_headings") {
    return extractIsoDateHeadingSections(strippedText, maxSections);
  }
  if (sectionFormat === "markdown_iso_bold") {
    return extractMarkdownIsoDateSections(rawBody, maxSections);
  }
  if (sectionFormat === "markdown_month_year") {
    return extractMarkdownMonthYearSections(rawBody, maxSections);
  }
  if (sectionFormat === "month_year_headings") {
    return extractMonthYearHtmlSections(rawBody, maxSections, referenceDate);
  }

  const normalized = normalizePageFingerprintText(strippedText);
  const matches = [...normalized.matchAll(datedSectionPattern)];
  if (matches.length === 0) return [];

  return matches.slice(0, maxSections).map((match, index) => {
    const next = matches[index + 1];
    const section = normalizeWhitespace(normalized.slice(match.index ?? 0, next?.index ?? normalized.length)).slice(
      0,
      2400,
    );
    const dateText = match[0] ?? "";
    const publishedDate = dateFromMatch(match);
    return {
      publishedDate,
      dateText,
      title: titleFromDatedSection(dateText, section),
      body: section,
    };
  });
}

function arrayFromXmlValue(value) {
  if (Array.isArray(value)) return value;
  return value === undefined || value === null ? [] : [value];
}

export function discoverXmlSitemapEntries(body, matcher, options = {}) {
  const text = String(body ?? "");
  if (!text.includes("<urlset") || !text.includes("<url")) return [];
  let parsed;
  try {
    parsed = xmlParser.parse(text);
  } catch {
    return [];
  }
  const urlset = parsed && typeof parsed === "object" ? parsed.urlset : null;
  if (!urlset || typeof urlset !== "object") return [];

  const entries = [];
  for (const rawEntry of arrayFromXmlValue(urlset.url)) {
    if (!rawEntry || typeof rawEntry !== "object") continue;
    const url = extractXmlText(rawEntry.loc);
    if (!url) continue;
    if (matcher && !matcher(url)) continue;
    const lastmod = extractXmlText(rawEntry.lastmod);
    entries.push({ url, lastmod });
  }

  const sortByUrlDesc = options.sortByUrlDesc === true;
  return entries.sort((a, b) => {
    const cmp = b.lastmod.localeCompare(a.lastmod);
    if (cmp !== 0) return cmp;
    return sortByUrlDesc ? b.url.localeCompare(a.url) : 0;
  });
}
