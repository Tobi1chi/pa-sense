import { createHash } from "node:crypto";

export interface ParsedFeedItem {
  guid: string;
  title: string;
  link?: string;
  author?: string;
  publishedAt: string;
  text: string;
  excerpt: string;
}

export interface ParsedFeed {
  title?: string;
  items: ParsedFeedItem[];
}

const MAX_TEXT_CHARS = 16_000;
const EXCERPT_CHARS = 240;

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
  mdash: "—", ndash: "–", hellip: "…", copy: "©", reg: "®",
};

export function decodeEntities(input: string): string {
  return input.replace(/&(?:#x([0-9a-f]+)|#(\d+)|([a-z]+));/gi, (match, hex, dec, name) => {
    if (hex) {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    if (dec) {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return NAMED_ENTITIES[String(name).toLowerCase()] ?? match;
  });
}

function unwrapCdata(raw: string): string {
  return raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
}

export function stripHtml(raw: string): string {
  const html = /<!\[CDATA\[/.test(raw) ? unwrapCdata(raw) : decodeEntities(raw);
  const withoutBlocks = html
    .replace(/<(script|style|noscript|template)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ");
  const withBreaks = withoutBlocks
    .replace(/<(?:br|hr)\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|li|tr|h[1-6]|blockquote|pre|article|section)>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "• ")
    .replace(/<[^>]+>/g, " ");
  const decoded = decodeEntities(withBreaks)
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return decoded.length > MAX_TEXT_CHARS ? decoded.slice(0, MAX_TEXT_CHARS) + "…" : decoded;
}

function plainText(raw: string | undefined): string {
  if (!raw) return "";
  return decodeEntities(unwrapCdata(raw).replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
}

function tagPattern(name: string): RegExp {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}>`, "i");
}

function firstTag(block: string, names: string[]): string | undefined {
  for (const name of names) {
    const match = tagPattern(name).exec(block);
    if (match?.[1] !== undefined) return match[1];
  }
  return undefined;
}

function attrValue(attrs: string, name: string): string | undefined {
  const regex = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i");
  const match = regex.exec(attrs);
  const raw = match?.[1] ?? match?.[2];
  return raw !== undefined ? decodeEntities(raw).trim() : undefined;
}

function atomLink(block: string): string | undefined {
  let fallback: string | undefined;
  const regex = /<link\b([^>]*?)\/?>/gi;
  for (const match of block.matchAll(regex)) {
    const attrs = match[1] ?? "";
    const href = attrValue(attrs, "href");
    if (!href) continue;
    const rel = (attrValue(attrs, "rel") ?? "alternate").toLowerCase();
    if (rel === "alternate") return href;
    fallback ??= href;
  }
  return fallback;
}

function httpUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!/^https?:\/\//i.test(trimmed)) return undefined;
  try { return new URL(trimmed).href; }
  catch { return undefined; }
}

function parseDate(raw: string | undefined, fallback: string): string {
  if (!raw) return fallback;
  const ms = Date.parse(plainText(raw));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : fallback;
}

function makeExcerpt(text: string): string {
  const single = text.replace(/\s+/g, " ").trim();
  return single.length > EXCERPT_CHARS ? single.slice(0, EXCERPT_CHARS) + "…" : single;
}

function fallbackGuid(title: string, publishedAt: string, text: string): string {
  return "hash:" + createHash("sha256").update(`${title}\0${publishedAt}\0${text.slice(0, 512)}`).digest("hex").slice(0, 24);
}

function parseEntry(block: string, atom: boolean, fallbackIso: string): ParsedFeedItem | undefined {
  const title = plainText(firstTag(block, ["title"]));
  const link = httpUrl(atom ? (atomLink(block) ?? plainText(firstTag(block, ["link"]))) : plainText(firstTag(block, ["link"])));
  const rawBody = atom
    ? firstTag(block, ["content", "summary"])
    : firstTag(block, ["content:encoded", "encoded", "description", "summary"]);
  const text = rawBody ? stripHtml(rawBody) : title;
  if (!title && !text) return undefined;
  const publishedAt = parseDate(
    atom ? firstTag(block, ["published", "updated"]) : firstTag(block, ["pubDate", "dc:date", "published", "updated"]),
    fallbackIso,
  );
  const authorBlock = firstTag(block, ["author", "dc:creator", "creator"]);
  const author = authorBlock ? plainText(firstTag(authorBlock, ["name"]) ?? authorBlock) : undefined;
  const rawGuid = plainText(firstTag(block, atom ? ["id"] : ["guid", "id"]));
  const guid = rawGuid || link || fallbackGuid(title, publishedAt, text);
  return {
    guid,
    title: title || makeExcerpt(text).slice(0, 80) || "无标题",
    ...(link ? { link } : {}),
    ...(author ? { author } : {}),
    publishedAt,
    text: text || title,
    excerpt: makeExcerpt(text || title),
  };
}

export function parseFeedXml(xml: string, fallbackIso = new Date().toISOString()): ParsedFeed {
  const source = xml.trim();
  if (!source) throw new Error("订阅返回内容为空。");
  const isAtom = /<feed(?:\s[^>]*)?>/i.test(source) && !/<rss(?:\s[^>]*)?>/i.test(source);
  const entryTag = isAtom ? "entry" : "item";
  const entryRegex = new RegExp(`<${entryTag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${entryTag}>`, "gi");
  const firstEntryIdx = source.search(new RegExp(`<${entryTag}(?:\\s[^>]*)?>`, "i"));
  const header = firstEntryIdx >= 0 ? source.slice(0, firstEntryIdx) : source;
  const title = plainText(firstTag(header, ["title"])) || undefined;

  const isFeed = isAtom || /<rss(?:\s[^>]*)?>/i.test(source) || /<rdf:rdf(?:\s[^>]*)?>/i.test(source) || /<channel(?:\s[^>]*)?>/i.test(source);
  if (!isFeed) throw new Error("内容不是有效的 RSS 或 Atom 订阅格式。");

  const items: ParsedFeedItem[] = [];
  for (const match of source.matchAll(entryRegex)) {
    const parsed = parseEntry(match[1] ?? "", isAtom, fallbackIso);
    if (parsed) items.push(parsed);
  }
  return { ...(title ? { title } : {}), items };
}
