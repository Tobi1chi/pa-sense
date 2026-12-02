import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { SourceConnector, SourceEvent, SourceState } from "@pa-sense/core";

export const conformanceClocks = {
  from: "2025-01-02T00:00:00.000Z",
  inside: "2025-01-03T00:00:00.000Z",
  to: "2025-01-04T00:00:00.000Z",
};
export const conformanceQuery = "待核对";

export interface Fixture {
  connector: SourceConnector;
  /** Three matching records placed at from, inside and to, respectively. */
  refs: [string, string, string];
  /** Send the same platform event on each call. Omit for connectors without push. */
  trace?(): Promise<void>;
}

export function defineConformance(label: string, make: () => Fixture) {
  describe(label, () => {
    async function start() {
      const fixture = make();
      const states: SourceState[] = [];
      const received: SourceEvent[] = [];
      const unique = new Map<string, SourceEvent>();
      await fixture.connector.start({
        state(report) { states.push(report); },
        async event(event) {
          received.push(event);
          if (!unique.has(event.id)) unique.set(event.id, event);
        },
      });
      return { ...fixture, states, received, unique };
    }
    const { from, to } = conformanceClocks;
    const range = { from, to };
    test("ref 带来源前缀，按引用读回同一个条目", async t => {
      const { connector: a, refs } = await start();
      t.after(() => a.stop());
      if (!a.capabilities.read) return t.skip("来源不提供按编号读取");
      const items = await (a.search?.(conformanceQuery, range, 10) ?? a.days?.(range));
      const expected = refs.slice(0, 2);
      if (items) assert.deepEqual(items.map(item => item.ref).sort(), expected.sort());
      for (const ref of expected) {
        const rows = await a.read?.(ref, 1);
        assert.ok(rows?.length);
        assert.ok(ref.startsWith(`${a.id}:`));
        assert.equal(rows[0].ref, ref);
        const original = items?.find(item => item.ref === ref);
        if (original) assert.equal(Date.parse(rows[0].at), Date.parse(original.at));
      }
    });
    test("列日和搜索都含起点、不含终点", async t => {
      const { connector: a, refs } = await start();
      t.after(() => a.stop());
      if (!a.days && !a.search) return t.skip("来源不提供按时间段读取");
      if (a.days) {
        assert.deepEqual((await a.days(range)).map(item => item.ref).sort(), refs.slice(0, 2).sort());
        assert.deepEqual(await a.days({ from, to: from }), []);
      }
      if (a.search) {
        assert.deepEqual((await a.search(conformanceQuery, range, 10)).map(item => item.ref).sort(), refs.slice(0, 2).sort());
        assert.deepEqual((await a.search(conformanceQuery, { from: to }, 10)).map(item => item.ref), [refs[2]]);
      }
    });
    test("搜索遵守关键词和条数限制", async t => {
      const { connector: a } = await start();
      t.after(() => a.stop());
      if (!a.search) return t.skip("来源不提供搜索");
      assert.equal((await a.search(conformanceQuery, range, 1)).length, 1);
      assert.deepEqual(await a.search("永远不会出现的词", range, 10), []);
    });
    test("有推送时重投的 id 不变，无推送时只提供读取能力", async t => {
      const { connector: a, trace, refs, received, unique } = await start();
      t.after(() => a.stop());
      assert.equal(a.capabilities.push, !!trace);
      if (trace) {
        await trace();
        await trace();
        assert.equal(unique.size, 1);
        assert.ok(received.length >= 1);
        assert.ok(received[0].id && received[0].kind && Number.isFinite(Date.parse(received[0].at)));
        assert.deepEqual(received[0].refs, [refs[0]]);
        assert.ok(received.every(event => event.id === received[0].id));
        if (a.read) assert.equal((await a.read(received[0].refs[0]))[0]?.ref, refs[0]);
      } else assert.deepEqual(received, []);
    });
    test("启动报告连接状态，公开方法保持只读", async t => {
      const { connector: a, states } = await start();
      t.after(() => a.stop());
      assert.equal(states.at(-1)?.status, "connected");
      assert.ok(a.id.trim() && a.label.trim());
      const methods = ["start", "stop", "days", "search", "read"];
      for (const key of Object.keys(a) as Array<keyof SourceConnector>) {
        if (typeof a[key] === "function") assert.ok(methods.includes(key), `意外的连接器方法：${key}`);
      }
      assert.deepEqual([a.capabilities.days, a.capabilities.search, a.capabilities.read],
        [!!a.days, !!a.search, !!a.read]);
    });
  });
}
