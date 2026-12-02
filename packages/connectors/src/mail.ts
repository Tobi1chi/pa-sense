import { InvalidSourceEvent, type SourceConnector, type SourceEvent, type SourceItem, type SourceRange, type SourceSink, type SourceState } from "@pa-sense/core";

type Address = { name?: string; address: string };
interface MailHit {
  id: string; date: string; subject: string; from: Address[]; to: Address[];
  folder: "inbox" | "sent"; threadId: string; excerpt: string; replied: boolean;
}
interface MailMessage {
  id: string; date: string; subject: string; text: string; from: Address[]; to: Address[];
  folder: "inbox" | "sent"; truncated: boolean; nextOffset?: number;
}

export interface MailSource {
  status(): { state: string }[];
  failure?(): boolean;
  search(args: { text?: string; since?: string; until?: string; limit?: number; offset?: number }): MailHit[];
  read(args: { id: string; maxChars?: number }): { threadId: string; messages: MailMessage[] };
  subscribeNew(listener: (event: {
    id: string; kind: string; occurredAt: string; summary: string; refs: string[];
    trust?: "system" | "external"; asked?: boolean; data?: Record<string, unknown>;
  }) => Promise<void>): () => void;
}

const accountPrefix = "mail:";
const formatAddress = ({ name, address }: Address) => name ? `${name} <${address}>` : address;
function item(row: MailHit | MailMessage, threadId = "threadId" in row ? row.threadId : ""): SourceItem {
  return {
    ref: row.id, at: row.date, kind: "mail", text: "excerpt" in row ? row.excerpt : row.text, title: row.subject,
    meta: {
      from: row.from.map(formatAddress), to: row.to.map(formatAddress), folder: row.folder, threadId,
      ...("replied" in row ? { replied: row.replied } : { truncated: row.truncated || row.nextOffset !== undefined }),
    },
  };
}

function state(mail: MailSource): SourceState {
  if (mail.failure?.()) return { status: "failed", detail: "邮件服务启动失败。" };
  const accounts = mail.status().filter(a => a.state !== "disabled");
  if (accounts.some(a => a.state === "connected")) {
    const unavailable = accounts.filter(a => a.state !== "connected").length;
    return { status: "connected", ...(unavailable ? { detail: `${unavailable} 个邮箱尚未连接。` } : {}) };
  }
  if (accounts.some(a => !["needs-login", "needs-config"].includes(a.state))) return { status: "reconnecting" };
  return { status: "needs-config", detail: accounts.length ? "请检查邮箱配置或授权码。" : "请先用 pa-mail 配置邮箱。" };
}

export function createMailConnector(mail: MailSource, warn?: (message: string) => void): SourceConnector {
  let unsubscribe: (() => void) | undefined;
  let timer: NodeJS.Timeout | undefined;

  function search(query: string, range: SourceRange, limit: number) {
    if (limit <= 0 || range.from && range.to && Date.parse(range.from) >= Date.parse(range.to)) return [];
    const items: SourceItem[] = [];
    // pa-mail's archive stores millisecond ISO times and uses an inclusive upper bound.
    const until = range.to === undefined ? undefined : new Date(Date.parse(range.to) - 1).toISOString();
    for (let offset = 0; items.length < limit; offset += 100) {
      const size = Math.min(limit - items.length, 100);
      const rows = mail.search({ text: query, since: range.from, until, offset, limit: size });
      items.push(...rows.map(row => item(row)));
      if (rows.length < size) break;
    }
    return items;
  }

  return {
    id: "mail", label: "邮件", capabilities: { push: true, days: true, search: true, read: true },
    start(sink: SourceSink) {
      const report = () => sink.state(state(mail));
      report();
      timer = setInterval(report, 5_000);
      timer.unref();
      unsubscribe = mail.subscribeNew(async event => {
        const body = {
          id: event.id, kind: event.kind.replace(/^mail\./, ""), at: event.occurredAt, summary: event.summary,
          refs: event.refs.filter(ref => ref.startsWith(accountPrefix)),
        };
        const converted: SourceEvent = event.kind === "mail.account" && event.trust === "system"
          ? { ...body, trust: "system", asked: event.asked }
          : { ...body, data: event.data };
        try { await sink.event(converted); }
        catch (error) {
          if (!(error instanceof InvalidSourceEvent)) throw error;
          warn?.("已跳过一条无效的邮件来源事件。");
        }
      });
    },
    stop() { clearInterval(timer); unsubscribe?.(); },
    days: range => search("", range, Infinity),
    search,
    read(ref, around = 0) {
      if (!/^mail:[1-9]\d*$/.test(ref)) return [];
      const focus = mail.read({ id: ref, maxChars: 8_000 });
      const found = focus.messages.find(m => m.id === ref);
      if (!found) return [];
      const first = item(found, focus.threadId);
      if (!around) return [first];
      const { messages } = mail.read({ id: focus.threadId, maxChars: 1_000 });
      const index = messages.findIndex(m => m.id === ref);
      if (index < 0) return [first];
      return [first, ...messages.slice(Math.max(0, index - around), index + around + 1)
        .filter(m => m.id !== ref).map(m => item(m, focus.threadId))];
    },
  };
}
