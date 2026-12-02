import { chmodSync, closeSync, mkdirSync, openSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { InvalidSourceEvent, type SourceCapabilities, type SourceConnector, type SourceEvent, type SourceItem, type SourceRange, type SourceState } from "@pa-sense/core";

interface ExternalEvent {
  id: string;
  source: string;
  kind: string;
  occurredAt: string;
  trust: "external" | "system";
  asked: boolean;
  summary: string;
  refs: string[];
  data?: Record<string, unknown>;
}

export interface AgentmsgBus {
  publish(event: ExternalEvent): Promise<{ accepted: boolean; duplicate: boolean }>;
}

interface SourceStatus extends SourceState {
  id: string;
  label: string;
  capabilities: SourceCapabilities;
  updatedAt: string;
}

type Entry = { status: SourceStatus; connector?: SourceConnector; started?: Promise<void> };
interface Options {
  dataDir: string;
  bus(): AgentmsgBus | undefined;
  retryMs?: number;
  now?(): number;
  warn?(message: string): void;
}

const noCapabilities = { push: false, days: false, search: false, read: false };
const newerFirst = (a: SourceItem, b: SourceItem) => Date.parse(b.at) - Date.parse(a.at) || a.ref.localeCompare(b.ref);
const dayMs = 86_400_000;
const deliveredRetentionMs = 30 * dayMs;
const str = (value: unknown): value is string => typeof value === "string" && !!value.trim();

function toExternalEvent(id: string, event: SourceEvent): ExternalEvent {
  const at = typeof event?.at === "string" ? Date.parse(event.at) : NaN;
  if (!Number.isFinite(at) || !str(event.id) || !str(event.kind) || !/^[\w-]+(?:\.[\w-]+)*$/.test(event.kind)
    || typeof event.summary !== "string" || !Array.isArray(event.refs) || !event.refs.every(str)
    || event.trust !== undefined && event.trust !== "system" && event.trust !== "external"
    || event.asked !== undefined && (typeof event.asked !== "boolean" || event.asked && event.trust !== "system")
    || event.data !== undefined && (!event.data || typeof event.data !== "object" || Array.isArray(event.data))) {
    throw new InvalidSourceEvent("感知事件无效，请检查编号、时间、种类、信任等级和引用。");
  }
  return {
    id: `pa-sense:${id}:${event.id}`, kind: `sense.${id}.${event.kind}`, source: `pa-sense:${id}`,
    occurredAt: new Date(at).toISOString(), trust: event.trust ?? "external", asked: event.asked ?? false,
    summary: event.summary, refs: event.refs, data: event.data,
  };
}

export function dbPath(dataDir: string) {
  return join(dataDir, "pa-sense", "sense.sqlite");
}

export function readStatus(db: DatabaseSync): SourceStatus[] {
  return db.prepare("SELECT payload FROM source_status ORDER BY id").all().map(row => JSON.parse(String(row.payload)));
}

export function readRejected(db: DatabaseSync) {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('outgoing') WHERE name='rejected'").get()) return { count: 0, recent: [] };
  const count = Number(db.prepare("SELECT count(*) AS n FROM outgoing WHERE rejected=1").get()!.n);
  const recent = db.prepare("SELECT id, source, at FROM outgoing WHERE rejected=1 ORDER BY seq DESC LIMIT 20").all();
  return { count, recent };
}

export function createGateway({ dataDir, bus, retryMs = 5_000, now = Date.now, warn }: Options) {
  const timestamp = () => new Date(now()).toISOString();
  const file = dbPath(dataDir);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  closeSync(openSync(file, "a", 0o600));
  chmodSync(file, 0o600);
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS outgoing (
      seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, source TEXT NOT NULL, at TEXT NOT NULL, payload TEXT
    );
    CREATE INDEX IF NOT EXISTS outgoing_source_at ON outgoing(source, at);
    CREATE TABLE IF NOT EXISTS source_status (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
    DELETE FROM source_status;
  `);
  const columns = new Set(db.prepare("PRAGMA table_info(outgoing)").all().map(row => row.name));
  if (!columns.has("rejected")) db.exec("ALTER TABLE outgoing ADD COLUMN rejected INTEGER NOT NULL DEFAULT 0");
  if (!columns.has("delivered_at")) db.exec("ALTER TABLE outgoing ADD COLUMN delivered_at TEXT");
  db.exec(`
    UPDATE outgoing SET delivered_at=at WHERE payload IS NULL AND delivered_at IS NULL;
    DROP INDEX IF EXISTS outgoing_pending;
    CREATE INDEX IF NOT EXISTS outgoing_ready ON outgoing(seq) WHERE payload IS NOT NULL AND rejected=0;
    CREATE INDEX IF NOT EXISTS outgoing_delivered ON outgoing(delivered_at) WHERE delivered_at IS NOT NULL;
  `);
  const entries = new Map<string, Entry>();
  let closed = false;
  let active: Promise<void> | undefined;
  let pruneAt = -Infinity;

  function save(entry: Entry, state: SourceState) {
    entry.status = { id: entry.status.id, label: entry.status.label, capabilities: entry.status.capabilities, ...state, updatedAt: timestamp() };
    db.prepare("INSERT OR REPLACE INTO source_status (id, payload) VALUES (?, ?)").run(entry.status.id, JSON.stringify(entry.status));
  }

  function install(id: string, label: string, capabilities: SourceCapabilities, state: SourceState) {
    if (closed || !/^[a-z0-9][a-z0-9_-]*$/.test(id) || entries.has(id)) throw new Error(`来源无法注册：${id}`);
    const entry: Entry = { status: { id, label, capabilities, ...state, updatedAt: "" } };
    entries.set(id, entry);
    save(entry, state);
    return entry;
  }

  async function remove(entry: Entry) {
    const { id } = entry.status;
    if (entries.get(id) !== entry) return;
    entries.delete(id);
    db.prepare("DELETE FROM source_status WHERE id = ?").run(id);
    await entry.started;
    await entry.connector?.stop();
  }

  async function drain() {
    if (closed) return;
    if (now() >= pruneAt) {
      db.prepare("DELETE FROM outgoing WHERE delivered_at < ?").run(new Date(now() - deliveredRetentionMs).toISOString());
      pruneAt = now() + dayMs;
    }
    const publisher = bus();
    if (!publisher) return;
    const pending = db.prepare("SELECT id, payload FROM outgoing WHERE payload IS NOT NULL AND rejected=0 ORDER BY seq LIMIT 1");
    const complete = db.prepare("UPDATE outgoing SET payload=NULL, delivered_at=? WHERE id=?");
    const reject = db.prepare("UPDATE outgoing SET rejected=1 WHERE id=?");
    while (!closed) {
      const row = pending.get();
      if (!row) break;
      let event: ExternalEvent;
      try { event = JSON.parse(String(row.payload)); }
      catch {
        reject.run(row.id!);
        continue;
      }
      try {
        const ack = await publisher.publish(event);
        if (closed) return;
        if (!ack.accepted && !ack.duplicate) {
          reject.run(row.id!);
          continue;
        }
        // Retain only the id and clock so retries of accepted events cannot wake the bus again.
        complete.run(timestamp(), row.id!);
      } catch {
        if (!closed) warn?.("感知事件暂时无法投递，稍后重试。");
        return;
      }
    }
  }

  function flush() {
    if (closed) return Promise.resolve();
    active ??= Promise.resolve().then(drain).finally(() => { active = undefined; });
    return active;
  }

  const timer = setInterval(() => void flush(), retryMs);
  timer.unref();

  function register(connector: SourceConnector) {
    const { id, label, capabilities } = connector;
    const entry = install(id, label, capabilities, { status: "reconnecting" });
    entry.connector = connector;
    const current = () => !closed && entries.get(id) === entry;
    entry.started = Promise.resolve().then(async () => {
      if (!current()) return;
      await connector.start({
        async event(event) {
          if (!current()) throw new Error("感知来源已停止。");
          const record = toExternalEvent(id, event);
          let payload: string;
          try { payload = JSON.stringify(record); }
          catch { throw new InvalidSourceEvent("感知事件的数据无法保存为 JSON。"); }
          db.prepare("INSERT OR IGNORE INTO outgoing(id, source, at, payload) VALUES (?, ?, ?, ?)")
            .run(record.id, id, record.occurredAt, payload);
          void flush();
        },
        state(state) {
          if (current() && (entry.status.status !== state.status || entry.status.detail !== state.detail)) save(entry, state);
        },
      });
    }).catch(() => {
      if (current()) save(entry, { status: "failed", detail: "来源启动失败。" });
    });
    return () => remove(entry);
  }

  return {
    register, flush,
    unavailable(id: string, detail: string, label = id) {
      const entry = install(id, label, noCapabilities, { status: "needs-config", detail });
      return () => remove(entry);
    },
    async list(since?: string) {
      const after = since ? new Date(since).toISOString() : undefined;
      const pushed = db.prepare("SELECT count(*) AS count, max(at) AS last FROM outgoing WHERE source = ? AND at >= ?");
      return Promise.all([...entries.values()].map(async ({ status, connector }) => {
        if (!after) return status;
        const row = pushed.get(status.id, after)!;
        const to = timestamp();
        const range = { from: after, to };
        let items: SourceItem[] = [];
        if (connector && after < to && status.status !== "failed") {
          try {
            if (connector.capabilities.search && connector.search) items = await connector.search("", range, 5);
            else if (connector.capabilities.days && connector.days) items = await connector.days(range);
          } catch {
            return { ...status, newEvents: Number(row.count), recentError: "最近的来源条目暂时无法读取。" };
          }
        }
        return { ...status, newEvents: Number(row.count), lastEventAt: row.last, recent: items.sort(newerFirst).slice(0, 5) };
      }));
    },
    async search(source: string | undefined, query: string, range: SourceRange, limit: number) {
      if (source && !entries.has(source)) throw new Error(`找不到来源 ${source}。`);
      const selected = source ? [[source, entries.get(source)!] as const] : [...entries];
      const errors: { source: string; detail: string }[] = [];
      const results = await Promise.all(selected.map(async ([id, { status, connector }]) => {
        if (!connector?.capabilities.search || !connector.search || status.status === "failed") {
          if (source) errors.push({ source: id, detail: "来源暂时无法搜索。" });
          return [];
        }
        try { return await connector.search(query, range, limit); }
        catch {
          errors.push({ source: id, detail: "来源搜索失败。" });
          return [];
        }
      }));
      return { items: results.flat().sort(newerFirst).slice(0, limit), ...(errors.length ? { errors } : {}) };
    },
    async read(ref: string, around: number) {
      const id = ref.split(":", 1)[0];
      const entry = entries.get(id);
      if (!entry?.connector?.capabilities.read || !entry.connector.read || entry.status.status === "failed") {
        throw new Error("找不到可读取这条引用的来源。");
      }
      return { items: await entry.connector.read(ref, around) };
    },
    async close() {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      const remaining = [...entries.values()];
      for (const entry of remaining) if (entry.connector) save(entry, { status: "reconnecting", detail: "感知网关已停止。" });
      entries.clear();
      db.close();
      await Promise.all(remaining.map(async entry => {
        await entry.started;
        await entry.connector?.stop();
      }));
    },
  };
}

export type Gateway = ReturnType<typeof createGateway>;
