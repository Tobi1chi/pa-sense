import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { conformanceClocks as times, conformanceQuery as subject, defineConformance } from "@pa-sense/conformance";
import {
  createRssConnector,
  normalizeFeedUrl,
  parseFeedXml,
  rssItemRef,
  type RssFetch,
} from "../src/index.ts";

const tempDirs: string[] = [];
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "pa-sense-rss-"));
  tempDirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function rssXml(items: Array<{ guid: string; title: string; date: string; text: string; link?: string }>) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <channel>
    <title>测试订阅</title>
    ${items.map(item => `<item>
      <guid>${item.guid}</guid>
      <title><![CDATA[${item.title}]]></title>
      ${item.link ? `<link>${item.link}</link>` : ""}
      <dc:creator>编辑部</dc:creator>
      <pubDate>${new Date(item.date).toUTCString()}</pubDate>
      <content:encoded><![CDATA[<p>${item.text}</p><script>alert(1)</script>]]></content:encoded>
    </item>`).join("\n")}
  </channel>
</rss>`;
}

function atomXml(entries: Array<{ id: string; title: string; date: string; summary: string; link: string }>) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Atom 示例</title>
  ${entries.map(e => `<entry>
    <id>${e.id}</id>
    <title>${e.title}</title>
    <link rel="self" href="https://example.test/self/${e.id}" />
    <link rel="alternate" href="${e.link}" />
    <author><name>Alice &amp; Bob</name></author>
    <published>${e.date}</published>
    <summary type="html">&lt;p&gt;${e.summary}&lt;/p&gt;</summary>
  </entry>`).join("\n")}
</feed>`;
}

function mockFetch(handler: (url: string, headers: Record<string, string>) => { status?: number; body?: string; etag?: string }): RssFetch {
  return async (url, init) => {
    const res = handler(url, init.headers);
    const status = res.status ?? 200;
    return {
      status,
      ok: status >= 200 && status < 300,
      headers: { get: name => name.toLowerCase() === "etag" ? (res.etag ?? null) : null },
      async text() { return res.body ?? ""; },
    };
  };
}

test("解析 RSS 2.0 与 Atom 1.0，清洗 HTML 与脚本并拒绝非法输入", () => {
  const rss = parseFeedXml(rssXml([
    { guid: "g1", title: "第一篇 &amp; 测试", date: times.from, text: "正文内容 &lt;ok&gt;", link: "https://example.test/1" },
  ]));
  assert.equal(rss.title, "测试订阅");
  assert.equal(rss.items.length, 1);
  assert.deepEqual(
    [rss.items[0].guid, rss.items[0].title, rss.items[0].author, rss.items[0].link, rss.items[0].publishedAt],
    ["g1", "第一篇 & 测试", "编辑部", "https://example.test/1", times.from],
  );
  assert.equal(rss.items[0].text, "正文内容 <ok>");
  assert.doesNotMatch(rss.items[0].text, /alert/);

  const atom = parseFeedXml(atomXml([
    { id: "a1", title: "Atom 标题", date: times.inside, summary: "摘要内容", link: "https://example.test/atom/1" },
  ]));
  assert.equal(atom.title, "Atom 示例");
  assert.equal(atom.items[0].link, "https://example.test/atom/1");
  assert.equal(atom.items[0].author, "Alice & Bob");
  assert.equal(atom.items[0].text, "摘要内容");

  assert.throws(() => parseFeedXml("<html><body>not a feed</body></html>"), /不是有效的 RSS 或 Atom/);
  assert.throws(() => normalizeFeedUrl("file:///etc/passwd"), /http:\/\/ 或 https:\/\//);
});

defineConformance("RSS 连接器", () => {
  const feedUrl = "https://example.test/conformance.xml";
  const guids = ["g-from", "g-inside", "g-to"] as const;
  const refs: [string, string, string] = [
    rssItemRef(feedUrl, guids[0]),
    rssItemRef(feedUrl, guids[1]),
    rssItemRef(feedUrl, guids[2]),
  ];
  const xml = rssXml([
    { guid: guids[0], title: `${subject} 1`, date: times.from, text: subject, link: "https://example.test/1" },
    { guid: guids[1], title: `${subject} 2`, date: times.inside, text: subject, link: "https://example.test/2" },
    { guid: guids[2], title: `${subject} 3`, date: times.to, text: subject, link: "https://example.test/3" },
  ]);
  const dir = tempDir();
  const baseConnector = createRssConnector({
    dataDir: dir,
    config: { feeds: [{ url: feedUrl, name: "契约源" }] },
    fetch: mockFetch(() => ({ body: xml })),
    pollOnStart: "await",
  });
  let currentSink: Parameters<typeof baseConnector.start>[0] | undefined;
  const connector = {
    id: baseConnector.id,
    label: baseConnector.label,
    capabilities: baseConnector.capabilities,
    async start(sink: Parameters<typeof baseConnector.start>[0]) {
      currentSink = sink;
      await baseConnector.start(sink);
    },
    stop: () => baseConnector.stop(),
    days: baseConnector.days,
    search: baseConnector.search,
    read: baseConnector.read,
  };
  return {
    connector,
    refs,
    async trace() {
      assert(currentSink);
      await currentSink.event({
        id: refs[0].slice("rss:".length),
        kind: "item",
        at: times.from,
        summary: `[契约源] ${subject} 1`,
        refs: [refs[0]],
        trust: "external",
      });
    },
  };
});

test("RSS 首次抓取只归档不刷屏，后续增量推送并支持 ETag 304 与失败态", async () => {
  const dir = tempDir();
  const feedUrl = "https://example.test/blog.xml";
  let step = 0;
  const seenEtags: Array<string | undefined> = [];
  const fetchImpl = mockFetch((_url, headers) => {
    seenEtags.push(headers["if-none-match"]);
    step++;
    if (step === 1) {
      return {
        etag: '"v1"',
        body: rssXml([
          { guid: "old-1", title: "历史文章", date: times.from, text: "旧内容", link: "https://example.test/old-1" },
        ]),
      };
    }
    if (step === 2) {
      return {
        etag: '"v2"',
        body: rssXml([
          { guid: "old-1", title: "历史文章", date: times.from, text: "旧内容", link: "https://example.test/old-1" },
          { guid: "new-2", title: "新发布文章", date: times.inside, text: "新正文", link: "https://example.test/new-2" },
        ]),
      };
    }
    if (step === 3) return { status: 304 };
    return { status: 503 };
  });

  const events: Array<{ id: string; kind: string; refs: string[]; data?: Record<string, unknown> }> = [];
  const states: Array<{ status: string; detail?: string }> = [];
  const sink = {
    async event(e: { id: string; kind: string; refs: string[]; data?: Record<string, unknown> }) { events.push(e); },
    state(s: { status: string; detail?: string }) { states.push(s); },
  };

  // 第 1 轮：初始回填只归档、不推送
  const first = createRssConnector({ dataDir: dir, config: { feeds: [{ url: feedUrl, name: "技术博客" }] }, fetch: fetchImpl, pollOnStart: "await" });
  await first.start(sink);
  assert.equal(events.length, 0);
  const initialHits = await first.search!("历史", {}, 10);
  assert.equal(initialHits.length, 1);
  assert.equal(initialHits[0].meta?.url, "https://example.test/old-1");
  await first.stop();

  // 第 2 轮：携带 If-None-Match，只推送新增条目
  const second = createRssConnector({ dataDir: dir, config: { feeds: [{ url: feedUrl, name: "技术博客" }] }, fetch: fetchImpl, pollOnStart: "await" });
  await second.start(sink);
  assert.equal(seenEtags[1], '"v1"');
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, "item");
  assert.deepEqual(events[0].refs, [rssItemRef(feedUrl, "new-2")]);
  assert.equal(events[0].data?.url, "https://example.test/new-2");
  const [full] = await second.read!(events[0].refs[0], 1);
  assert.equal(full.text, "新正文");
  await second.stop();

  // 第 3 轮：304 Not Modified，保持 connected 且无新事件
  const third = createRssConnector({ dataDir: dir, config: { feeds: [{ url: feedUrl, name: "技术博客" }] }, fetch: fetchImpl, pollOnStart: "await" });
  await third.start(sink);
  assert.equal(seenEtags[2], '"v2"');
  assert.equal(events.length, 1);
  assert.equal(states.at(-1)?.status, "connected");
  await third.stop();

  // 第 4 轮：HTTP 503，状态切为 failed
  const fourth = createRssConnector({ dataDir: dir, config: { feeds: [{ url: feedUrl, name: "技术博客" }] }, fetch: fetchImpl, pollOnStart: "await" });
  await fourth.start(sink);
  assert.equal(states.at(-1)?.status, "failed");
  assert.match(states.at(-1)?.detail ?? "", /HTTP 503/);
  await fourth.stop();
});
