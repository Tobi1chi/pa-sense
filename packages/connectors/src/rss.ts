import { createHash } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  connectorConfigPath,
  InvalidSourceEvent,
  type SourceConnector,
  type SourceItem,
  type SourceRange,
  type SourceSink,
  type SourceState,
} from "@pa-sense/core";
import { parseFeedXml, type ParsedFeedItem } from "./rss-parser.ts";

export interface RssFeedConfig {
  url: string;
  name?: string;
  enabled?: boolean;
}

export interface RssConfig {
  enabled?: boolean;
  pollIntervalMs?: number;
  timeoutMs?: number;
  maxItemsPerFeed?: number;
  feeds: Array<string | RssFeedConfig>;
}

export interface NormalizedRssFeed {
  url: string;
  name?: string;
  enabled: boolean;
}

export interface NormalizedRssConfig {
  enabled: boolean;
  pollIntervalMs: number;
  timeoutMs: number;
  maxItemsPerFeed: number;
  feeds: NormalizedRssFeed[];
}

export interface RssFetchResponse {
  status: number;
  ok: boolean;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}

export type RssFetch = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<RssFetchResponse>;

export interface RssConnectorOptions {
  dataDir: string;
  config: RssConfig;
  fetch?: RssFetch;
  now?: () => number;
  warn?: (message: string) => void;
  /** Default false so initial backfill archives items without flooding attention. */
  emitOnInitial?: boolean;
  /** Default "background" so start() returns promptly and stop() can abort in-flight fetches. */
  pollOnStart?: "background" | "await" | "none";
}

const DEFAULT_POLL_MS = 15 * 60_000;
const MIN_POLL_MS = 10_000;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_ITEMS = 200;

export function rssDbPath(dataDir: string) {
  return join(dataDir, "pa-sense", "rss", "rss.sqlite");
}

export function normalizeFeedUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!/^https?:\/\//i.test(trimmed)) throw new Error(`RSS 订阅地址必须以 http:// 或 https:// 开头：${raw}`);
  return new URL(trimmed).href;
}

export function normalizeRssConfig(raw: unknown): NormalizedRssConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("RSS 配置格式无效。");
  const obj = raw as Partial<RssConfig>;
  const enabled = obj.enabled !== false;
  const pollIntervalMs = typeof obj.pollIntervalMs === "number" && Number.isFinite(obj.pollIntervalMs)
    ? Math.max(MIN_POLL_MS, Math.trunc(obj.pollIntervalMs))
    : DEFAULT_POLL_MS;
  const timeoutMs = typeof obj.timeoutMs === "number" && Number.isFinite(obj.timeoutMs)
    ? Math.max(1_000, Math.trunc(obj.timeoutMs))
    : DEFAULT_TIMEOUT_MS;
  const maxItemsPerFeed = typeof obj.maxItemsPerFeed === "number" && Number.isFinite(obj.maxItemsPerFeed)
    ? Math.max(10, Math.trunc(obj.maxItemsPerFeed))
    : DEFAULT_MAX_ITEMS;
  const list = Array.isArray(obj.feeds) ? obj.feeds : [];
  const seen = new Set<string>();
  const feeds: NormalizedRssFeed[] = [];
  for (const entry of list) {
    const rawUrl = typeof entry === "string" ? entry : entry?.url;
    if (typeof rawUrl !== "string" || !rawUrl.trim()) continue;
    const url = normalizeFeedUrl(rawUrl);
    if (seen.has(url)) continue;
    seen.add(url);
    const name = typeof entry === "object" && entry && typeof entry.name === "string" && entry.name.trim()
      ? entry.name.trim()
      : undefined;
    const feedEnabled = typeof entry === "object" && entry ? entry.enabled !== false : true;
    feeds.push({ url, ...(name ? { name } : {}), enabled: feedEnabled });
  }
  return { enabled, pollIntervalMs, timeoutMs, maxItemsPerFeed, feeds };
}

export function loadRssConfig(dataDir: string): NormalizedRssConfig | undefined {
  const file = connectorConfigPath(dataDir, "rss");
  if (!existsSync(file)) return undefined;
  return normalizeRssConfig(JSON.parse(readFileSync(file, "utf8")));
}

export function saveRssConfig(dataDir: string, config: NormalizedRssConfig) {
  const file = connectorConfigPath(dataDir, "rss");
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
  chmodSync(file, 0o600);
}

export function rssItemHash(feedUrl: string, guid: string): string {
  return createHash("sha256").update(`${feedUrl}\0${guid}`).digest("hex").slice(0, 16);
}

export function rssItemRef(feedUrl: string, guid: string): string {
  return `rss:${rssItemHash(feedUrl, guid)}`;
}

interface StoredRow {
  ref: string;
  feed_url: string;
  feed_name: string;
  guid: string;
  title: string;
  link: string | null;
  author: string | null;
  published_at: string;
  text: string;
  excerpt: string;
}

function rowToItem(row: StoredRow, full: boolean): SourceItem {
  return {
    ref: row.ref,
    at: row.published_at,
    kind: "rss",
    title: row.title,
    text: full ? row.text : row.excerpt,
    meta: {
      feed: row.feed_name,
      feedUrl: row.feed_url,
      ...(row.link ? { url: row.link } : {}),
      ...(row.author ? { author: row.author } : {}),
    },
  };
}

function openDb(dataDir: string): DatabaseSync {
  const file = rssDbPath(dataDir);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  closeSync(openSync(file, "a", 0o600));
  chmodSync(file, 0o600);
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS feeds (
      url TEXT PRIMARY KEY,
      name TEXT,
      etag TEXT,
      last_modified TEXT,
      initialized INTEGER NOT NULL DEFAULT 0,
      last_polled_at TEXT,
      last_error TEXT
    );
    CREATE TABLE IF NOT EXISTS items (
      ref TEXT PRIMARY KEY,
      feed_url TEXT NOT NULL,
      feed_name TEXT NOT NULL,
      guid TEXT NOT NULL,
      title TEXT NOT NULL,
      link TEXT,
      author TEXT,
      published_at TEXT NOT NULL,
      text TEXT NOT NULL,
      excerpt TEXT NOT NULL,
      fetched_at TEXT NOT NULL,
      UNIQUE(feed_url, guid)
    );
    CREATE INDEX IF NOT EXISTS items_published ON items(published_at DESC, ref ASC);
    CREATE INDEX IF NOT EXISTS items_feed_published ON items(feed_url, published_at DESC, ref ASC);
  `);
  return db;
}

const defaultFetch: RssFetch = (url, init) => fetch(url, init);

export function createRssConnector(options: RssConnectorOptions): SourceConnector {
  const config = normalizeRssConfig(options.config);
  const activeFeeds = config.enabled ? config.feeds.filter(f => f.enabled) : [];
  const fetchImpl = options.fetch ?? defaultFetch;
  const now = options.now ?? Date.now;
  const warn = options.warn;
  const emitOnInitial = options.emitOnInitial ?? false;
  const pollOnStart = options.pollOnStart ?? "background";

  let db: DatabaseSync | undefined;
  let sink: SourceSink | undefined;
  let timer: NodeJS.Timeout | undefined;
  let polling: Promise<void> | undefined;
  let abortController: AbortController | undefined;
  let stopped = true;

  function ensureDb(): DatabaseSync {
    db ??= openDb(options.dataDir);
    return db;
  }

  function reportState() {
    if (!sink || stopped) return;
    if (!activeFeeds.length) {
      sink.state({ status: "needs-config", detail: "请用 pa sense rss add <url> 添加 RSS 订阅。" });
      return;
    }
    const conn = ensureDb();
    const placeholders = activeFeeds.map(() => "?").join(",");
    const rows = conn.prepare(`SELECT url, last_polled_at, last_error FROM feeds WHERE url IN (${placeholders})`)
      .all(...activeFeeds.map(f => f.url)) as Array<{ url: string; last_polled_at: string | null; last_error: string | null }>;
    const byUrl = new Map(rows.map(r => [r.url, r]));
    const polled = activeFeeds.filter(f => byUrl.get(f.url)?.last_polled_at);
    const failed = polled.filter(f => byUrl.get(f.url)?.last_error);
    let next: SourceState;
    if (!polled.length) {
      next = { status: "connected", detail: `已配置 ${activeFeeds.length} 个订阅源。` };
    } else if (failed.length === polled.length) {
      const firstError = byUrl.get(failed[0].url)?.last_error ?? "抓取失败";
      next = { status: "failed", detail: `订阅抓取失败：${firstError}` };
    } else if (failed.length > 0) {
      next = { status: "connected", detail: `${activeFeeds.length} 个订阅源中 ${failed.length} 个抓取失败。` };
    } else {
      next = { status: "connected", detail: `已订阅 ${activeFeeds.length} 个源。` };
    }
    sink.state(next);
  }

  async function pollFeed(feed: NormalizedRssFeed, signal: AbortSignal) {
    const conn = ensureDb();
    const existing = conn.prepare("SELECT name, etag, last_modified, initialized FROM feeds WHERE url = ?").get(feed.url) as
      { name: string | null; etag: string | null; last_modified: string | null; initialized: number } | undefined;
    const headers: Record<string, string> = {
      "user-agent": "DSH-OpenPA/pa-sense-rss (+https://github.com/Tobi1chi/DSH-OpenPA)",
      accept: "application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.8",
    };
    if (existing?.etag) headers["if-none-match"] = existing.etag;
    if (existing?.last_modified) headers["if-modified-since"] = existing.last_modified;

    const polledAt = new Date(now()).toISOString();
    const timeout = AbortSignal.timeout(config.timeoutMs);
    const combined = AbortSignal.any([signal, timeout]);
    try {
      const response = await fetchImpl(feed.url, { headers, signal: combined });
      if (stopped) return;
      if (response.status === 304) {
        conn.prepare(`
          INSERT INTO feeds (url, name, etag, last_modified, initialized, last_polled_at, last_error)
          VALUES (?, ?, ?, ?, ?, ?, NULL)
          ON CONFLICT(url) DO UPDATE SET last_polled_at=excluded.last_polled_at, last_error=NULL
        `).run(feed.url, feed.name ?? existing?.name ?? null, existing?.etag ?? null, existing?.last_modified ?? null, existing?.initialized ?? 1, polledAt);
        return;
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const xml = await response.text();
      if (stopped) return;
      const parsed = parseFeedXml(xml, polledAt);
      const feedName = feed.name ?? parsed.title ?? existing?.name ?? new URL(feed.url).hostname;
      const etag = response.headers.get("etag") ?? existing?.etag ?? null;
      const lastModified = response.headers.get("last-modified") ?? existing?.last_modified ?? null;
      const wasInitialized = existing?.initialized === 1;

      const insertItem = conn.prepare(`
        INSERT OR IGNORE INTO items (ref, feed_url, feed_name, guid, title, link, author, published_at, text, excerpt, fetched_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const added: Array<{ ref: string; item: ParsedFeedItem }> = [];
      for (const item of parsed.items.slice(0, config.maxItemsPerFeed)) {
        const ref = rssItemRef(feed.url, item.guid);
        const result = insertItem.run(
          ref, feed.url, feedName, item.guid, item.title, item.link ?? null, item.author ?? null,
          item.publishedAt, item.text, item.excerpt, polledAt,
        );
        if (Number(result.changes) > 0) added.push({ ref, item });
      }
      // Trim archived items per feed to keep SQLite compact.
      conn.prepare(`
        DELETE FROM items WHERE feed_url = ? AND ref NOT IN (
          SELECT ref FROM items WHERE feed_url = ? ORDER BY published_at DESC, ref ASC LIMIT ?
        )
      `).run(feed.url, feed.url, config.maxItemsPerFeed);

      conn.prepare(`
        INSERT INTO feeds (url, name, etag, last_modified, initialized, last_polled_at, last_error)
        VALUES (?, ?, ?, ?, 1, ?, NULL)
        ON CONFLICT(url) DO UPDATE SET
          name=excluded.name, etag=excluded.etag, last_modified=excluded.last_modified,
          initialized=1, last_polled_at=excluded.last_polled_at, last_error=NULL
      `).run(feed.url, feedName, etag, lastModified, polledAt);

      if ((wasInitialized || emitOnInitial) && sink && !stopped) {
        // Emit oldest new item first so attention sees chronological order.
        const ordered = [...added].sort((a, b) => Date.parse(a.item.publishedAt) - Date.parse(b.item.publishedAt));
        for (const { ref, item } of ordered) {
          if (stopped) break;
          const summary = item.excerpt && item.excerpt !== item.title
            ? `[${feedName}] ${item.title} — ${item.excerpt}`
            : `[${feedName}] ${item.title}`;
          try {
            await sink.event({
              id: ref.slice("rss:".length),
              kind: "item",
              at: item.publishedAt,
              summary,
              refs: [ref],
              trust: "external",
              data: {
                feed: feedName,
                feedUrl: feed.url,
                title: item.title,
                ...(item.link ? { url: item.link } : {}),
                ...(item.author ? { author: item.author } : {}),
              },
            });
          } catch (error) {
            if (!(error instanceof InvalidSourceEvent)) throw error;
            warn?.("已跳过一条无效的 RSS 来源事件。");
          }
        }
      }
    } catch (error) {
      if (stopped || signal.aborted) return;
      const message = error instanceof Error ? error.message : String(error);
      conn.prepare(`
        INSERT INTO feeds (url, name, etag, last_modified, initialized, last_polled_at, last_error)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(url) DO UPDATE SET last_polled_at=excluded.last_polled_at, last_error=excluded.last_error
      `).run(feed.url, feed.name ?? existing?.name ?? null, existing?.etag ?? null, existing?.last_modified ?? null, existing?.initialized ?? 0, polledAt, message);
      warn?.(`RSS 订阅抓取失败（${feed.name ?? feed.url}）：${message}`);
    }
  }

  function pollAll(): Promise<void> {
    if (stopped || !activeFeeds.length) return Promise.resolve();
    polling ??= (async () => {
      const signal = abortController!.signal;
      for (const feed of activeFeeds) {
        if (stopped || signal.aborted) break;
        await pollFeed(feed, signal);
      }
      reportState();
    })().finally(() => { polling = undefined; });
    return polling;
  }

  function queryItems(range: SourceRange, query: string, limit: number): SourceItem[] {
    if (limit <= 0) return [];
    const fromIso = range.from ? new Date(Date.parse(range.from)).toISOString() : undefined;
    const toIso = range.to ? new Date(Date.parse(range.to)).toISOString() : undefined;
    if (fromIso && toIso && fromIso >= toIso) return [];
    const conn = ensureDb();
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (fromIso) { where.push("published_at >= ?"); params.push(fromIso); }
    if (toIso) { where.push("published_at < ?"); params.push(toIso); }
    const sql = `SELECT ref, feed_url, feed_name, guid, title, link, author, published_at, text, excerpt
      FROM items ${where.length ? "WHERE " + where.join(" AND ") : ""}
      ORDER BY published_at DESC, ref ASC`;
    const rows = conn.prepare(sql).all(...params) as unknown as StoredRow[];
    const words = query.trim().toLowerCase().split(/\s+/u).filter(Boolean);
    const filtered = words.length
      ? rows.filter(row => {
        const hay = `${row.title}\n${row.text}\n${row.feed_name}\n${row.author ?? ""}`.toLowerCase();
        return words.every(word => hay.includes(word));
      })
      : rows;
    const capped = Number.isFinite(limit) ? filtered.slice(0, limit) : filtered;
    return capped.map(row => rowToItem(row, false));
  }

  return {
    id: "rss",
    label: "RSS 订阅",
    capabilities: { push: true, days: true, search: true, read: true },
    async start(nextSink: SourceSink) {
      stopped = false;
      sink = nextSink;
      abortController = new AbortController();
      ensureDb();
      reportState();
      if (!activeFeeds.length) return;
      if (pollOnStart === "await") await pollAll();
      else if (pollOnStart === "background") void pollAll();
      if (stopped) return;
      timer = setInterval(() => { void pollAll(); }, config.pollIntervalMs);
      timer.unref();
    },
    async stop() {
      stopped = true;
      clearInterval(timer);
      timer = undefined;
      abortController?.abort();
      await polling;
      db?.close();
      db = undefined;
      sink = undefined;
    },
    days(range: SourceRange) {
      return queryItems(range, "", Infinity);
    },
    search(query: string, range: SourceRange, limit: number) {
      return queryItems(range, query, limit);
    },
    read(ref: string, around = 0) {
      if (!ref.startsWith("rss:")) return [];
      const conn = ensureDb();
      const row = conn.prepare(`
        SELECT ref, feed_url, feed_name, guid, title, link, author, published_at, text, excerpt
        FROM items WHERE ref = ?
      `).get(ref) as StoredRow | undefined;
      if (!row) return [];
      const focus = rowToItem(row, true);
      if (around <= 0) return [focus];
      const older = conn.prepare(`
        SELECT ref, feed_url, feed_name, guid, title, link, author, published_at, text, excerpt
        FROM items WHERE feed_url = ? AND (published_at < ? OR (published_at = ? AND ref > ?))
        ORDER BY published_at DESC, ref ASC LIMIT ?
      `).all(row.feed_url, row.published_at, row.published_at, row.ref, around) as unknown as StoredRow[];
      const newer = conn.prepare(`
        SELECT ref, feed_url, feed_name, guid, title, link, author, published_at, text, excerpt
        FROM items WHERE feed_url = ? AND (published_at > ? OR (published_at = ? AND ref < ?))
        ORDER BY published_at ASC, ref DESC LIMIT ?
      `).all(row.feed_url, row.published_at, row.published_at, row.ref, around) as unknown as StoredRow[];
      return [focus, ...newer.reverse().map(r => rowToItem(r, false)), ...older.map(r => rowToItem(r, false))];
    },
  };
}
