import assert from "node:assert/strict";
import { test } from "node:test";
import { conformanceClocks as times, conformanceQuery as subject, defineConformance } from "@pa-sense/conformance";
import { createCalendarConnector, createMailConnector, type CalendarSource, type MailSource } from "../src/index.ts";

const clocks = [times.from, times.inside, times.to];

defineConformance("邮件连接器", () => {
  const refs: [string, string, string] = ["mail:1", "mail:2", "mail:3"];
  const messages = clocks.map((date, i) => ({
    id: refs[i], date, subject, text: subject, from: { name: "老王", address: "wang@example.test" }, to: [], folder: "inbox" as const, truncated: false,
  }));
  let deliver: Parameters<MailSource["subscribeNew"]>[0] | undefined;
  const mail: MailSource = {
    status: () => [{ state: "connected" }],
    search: ({ text, since, until, limit = 100, offset = 0 }) => messages.filter(m =>
      (!since || since <= m.date) && (!until || m.date <= until) && (!text || m.text.includes(text)))
      .reverse().slice(offset, offset + limit).map(m => ({ ...m, excerpt: m.text, threadId: "thread:1", replied: false })),
    read: ({ id }) => ({ threadId: "thread:1", messages: id === "thread:1" ? messages : messages.filter(m => m.id === id) }),
    subscribeNew(listener) { deliver = listener; return () => { deliver = undefined; }; },
  };
  return { connector: createMailConnector(mail), refs, async trace() {
    assert(deliver);
    await deliver({
      id: "pa-mail:test:one@example.test", kind: "mail.new", occurredAt: times.from, summary: subject, refs: [refs[0], "thread:1"],
    });
  } };
});

test("mail items carry the sender as pa-mail reports it (one address)", async () => {
  const row = { id: "mail:9", date: times.inside, subject: "报价", text: "可以确认报价吗？", excerpt: "可以确认报价吗？",
    from: { name: "老王", address: "wang@example.test" }, to: [{ address: "me@example.test" }], folder: "inbox" as const,
    threadId: "thread:9", replied: false, truncated: false };
  const mail: MailSource = {
    status: () => [{ state: "connected" }],
    search: () => [row],
    read: () => ({ threadId: "thread:9", messages: [row] }),
    subscribeNew: () => () => {},
  };
  const connector = createMailConnector(mail);
  const [hit] = await connector.search!("报价", {}, 5);
  const [read] = await connector.read!("mail:9");
  assert.deepEqual([hit.meta?.from, read.meta?.from], ["老王 <wang@example.test>", "老王 <wang@example.test>"]);
});

defineConformance("日程连接器", () => {
  const events = [
    { id: "e1@2025-01-02", title: subject, start: times.from },
    { id: "e2", title: subject, start: times.to },
  ];
  const todos = [{ id: "t1", title: subject, due: times.inside, done: true, createdAt: "2025-01-01T00:00:00Z" }];
  const agenda: CalendarSource = {
    // Real agenda also returns an earlier event when it overlaps the requested window.
    events: ({ from, to }) => events.filter(e => e.start < to && (e.start >= from || e.id === events[0].id)),
    readEvent: id => events.find(e => e.id === id),
    todos: options => options?.includeDone ? todos : [],
    toInstant: value => value,
  };
  return {
    connector: createCalendarConnector(agenda, () => Date.parse("2026-12-02T00:00:00Z")),
    refs: ["calendar:e1@2025-01-02", "calendar:t1", "calendar:e2"],
  };
});

test("邮件没有可用账号时报告待配置", () => {
  const mail: MailSource = { status: () => [{ state: "needs-login" }], search: () => [],
    read: () => ({ threadId: "thread:1", messages: [] }), subscribeNew: () => () => {} };
  const connector = createMailConnector(mail);
  try {
    connector.start({
      async event() {},
      state(report) { assert.deepEqual(report, { status: "needs-config", detail: "请检查邮箱配置或授权码。" }); },
    });
  } finally { connector.stop(); }
});
