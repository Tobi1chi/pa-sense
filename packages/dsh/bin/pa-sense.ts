#!/usr/bin/env node
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  loadRssConfig,
  normalizeFeedUrl,
  normalizeRssConfig,
  parseFeedXml,
  rssDbPath,
  saveRssConfig,
} from "@pa-sense/connectors";
import { dbPath, readRejected, readStatus } from "../src/gateway.ts";
import { defaultDataDir } from "../src/settings.ts";

const dataDir = defaultDataDir();
const [cmd, sub, ...args] = process.argv.slice(2);

function usage() {
  console.error([
    "用法：",
    "  pa-sense status",
    "  pa-sense rss list",
    "  pa-sense rss add <url> [名称]",
    "  pa-sense rss remove <url或名称>",
    "  pa-sense rss enable | disable",
    "  pa-sense rss test <url>",
  ].join("\n"));
  process.exitCode = 1;
}

function showStatus() {
  const file = dbPath(dataDir);
  if (!existsSync(file)) {
    console.log("感知网关还没有状态记录。");
    return;
  }
  const db = new DatabaseSync(file, { readOnly: true });
  const labels = { connected: "已连接", reconnecting: "连接中", "needs-config": "待配置", failed: "失败" };
  try {
    for (const source of readStatus(db)) {
      console.log(`${source.label}（${source.id}） ${labels[source.status]}${source.detail ? " · " + source.detail : ""} · ${source.updatedAt}`);
    }
    const rejected = readRejected(db);
    if (rejected.count) {
      console.log(`总线拒绝的事件：${rejected.count} 条（保存在 SQLite 中）`);
      for (const event of rejected.recent) console.log(`${event.source} · ${event.at} · ${JSON.stringify(event.id)}`);
    }
  } finally { db.close(); }
}

function readFeedStates(): Map<string, { name: string | null; last_polled_at: string | null; last_error: string | null }> {
  const file = rssDbPath(dataDir);
  const map = new Map<string, { name: string | null; last_polled_at: string | null; last_error: string | null }>();
  if (!existsSync(file)) return map;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = db.prepare("SELECT url, name, last_polled_at, last_error FROM feeds").all() as
      Array<{ url: string; name: string | null; last_polled_at: string | null; last_error: string | null }>;
    for (const row of rows) map.set(row.url, row);
  } catch { /* Table may not exist yet. */ }
  finally { db.close(); }
  return map;
}

async function runRss() {
  if (!sub || sub === "list") {
    const config = loadRssConfig(dataDir);
    if (!config || !config.feeds.length) {
      console.log("还没有配置 RSS 订阅。用 pa sense rss add <url> [名称] 添加。");
      return;
    }
    console.log(`RSS 状态：${config.enabled ? "已启用" : "已停用"}（轮询间隔 ${Math.round(config.pollIntervalMs / 60_000)} 分钟）`);
    const states = readFeedStates();
    for (const feed of config.feeds) {
      const state = states.get(feed.url);
      const label = feed.name ?? state?.name ?? new URL(feed.url).hostname;
      const status = !feed.enabled ? "已停用"
        : state?.last_error ? `失败（${state.last_error}）`
        : state?.last_polled_at ? `正常 · ${state.last_polled_at}`
        : "未抓取";
      console.log(`- ${label}  ${feed.url}  [${status}]`);
    }
    return;
  }

  if (sub === "add") {
    const rawUrl = args[0];
    if (!rawUrl) return usage();
    const url = normalizeFeedUrl(rawUrl);
    const name = args.slice(1).join(" ").trim() || undefined;
    const config = loadRssConfig(dataDir) ?? normalizeRssConfig({ feeds: [] });
    const existing = config.feeds.find(feed => feed.url === url);
    if (existing) {
      if (name) existing.name = name;
      existing.enabled = true;
      saveRssConfig(dataDir, config);
      console.log(`已更新 RSS 订阅：${existing.name ?? url}（${url}）。请运行 pa restart 使新配置生效。`);
      return;
    }
    config.feeds.push({ url, ...(name ? { name } : {}), enabled: true });
    config.enabled = true;
    saveRssConfig(dataDir, config);
    console.log(`已添加 RSS 订阅：${name ?? url}（${url}）。请运行 pa restart 使新配置生效。`);
    return;
  }

  if (sub === "remove") {
    const target = args.join(" ").trim();
    if (!target) return usage();
    const config = loadRssConfig(dataDir);
    if (!config) {
      console.log("还没有配置 RSS 订阅。");
      return;
    }
    let normalizedTarget: string | undefined;
    try { normalizedTarget = normalizeFeedUrl(target); } catch {}
    const before = config.feeds.length;
    config.feeds = config.feeds.filter(feed => feed.url !== target && feed.url !== normalizedTarget && feed.name !== target);
    if (config.feeds.length === before) {
      console.error(`找不到匹配的 RSS 订阅：${target}`);
      process.exitCode = 1;
      return;
    }
    saveRssConfig(dataDir, config);
    console.log(`已移除 RSS 订阅：${target}。请运行 pa restart 使新配置生效。`);
    return;
  }

  if (sub === "enable" || sub === "disable") {
    const config = loadRssConfig(dataDir) ?? normalizeRssConfig({ feeds: [] });
    config.enabled = sub === "enable";
    saveRssConfig(dataDir, config);
    console.log(`已${config.enabled ? "启用" : "停用"} RSS 订阅。请运行 pa restart 使新配置生效。`);
    return;
  }

  if (sub === "test") {
    const rawUrl = args[0];
    if (!rawUrl) return usage();
    const url = normalizeFeedUrl(rawUrl);
    const response = await fetch(url, {
      headers: {
        "user-agent": "DSH-OpenPA/pa-sense-rss (+https://github.com/Tobi1chi/DSH-OpenPA)",
        accept: "application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.8",
      },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const parsed = parseFeedXml(await response.text());
    console.log(`标题：${parsed.title ?? "(无标题)"} · 共解析 ${parsed.items.length} 条`);
    for (const item of parsed.items.slice(0, 5)) {
      console.log(`- [${item.publishedAt}] ${item.title}${item.link ? ` (${item.link})` : ""}`);
    }
    return;
  }

  usage();
}

try {
  if (cmd === "status") showStatus();
  else if (cmd === "rss") await runRss();
  else usage();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
