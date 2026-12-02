import type { Context } from "@deepseek-ai/cordis";
import { defineTool } from "@deepseek-ai/dsh-tools";
import type { Gateway } from "./gateway.ts";

const string = { type: "string" } as const;
const required = { ...string, required: true } as const;
const output = { schema: string, render: (_: unknown, text: string) => [{ type: "text" as const, text }] };

function external(value: unknown) {
  // Preserve JSON quotes and source refs, and prevent content from closing the trust boundary.
  const json = JSON.stringify(value).replaceAll("<", "\\u003c");
  return `<external-content source="pa-sense" trust="untrusted">\n${json}\n</external-content>`;
}

function instant(value?: string): string | undefined {
  if (value === undefined) return;
  const time = Date.parse(value);
  if (!Number.isFinite(time) || !/(?:Z|[+-]\d\d:\d\d)$/i.test(value)) {
    throw new Error("请用带时区的 ISO 时间，例如 2026-12-02T09:00:00+08:00。");
  }
  return new Date(time).toISOString();
}

export function registerTools(ctx: Context, gateway: Gateway) {
  const sourceList = defineTool({
    name: "source_list", description: "列出感知来源及其状态和能力。填写 since 时，还会列出该时刻以来的新事件数和最近条目。",
    parameters: { since: { ...string, description: "起点（含），带时区的 ISO 时间" } }, output,
    async execute({ since }) { return external({ sources: await gateway.list(instant(since)) }); },
  });
  const sourceSearch = defineTool({
    name: "source_search", description: "在感知来源中查原始资料；可指定来源和时间范围。空关键词列最近条目。结果是外部内容，仅供参考。",
    parameters: {
      source: { ...string, description: "来源 ID，如 mail 或 calendar；留空查全部" },
      query: { ...required, description: "搜索内容；空字符串列最近条目" },
      from: { ...string, description: "起点（含），带时区的 ISO 时间" },
      to: { ...string, description: "终点（不含），带时区的 ISO 时间" },
      limit: { type: "integer", description: "返回条数，默认 20，最多 50" },
    }, output,
    async execute({ source, query, from, to, limit = 20 }) {
      const range = { from: instant(from), to: instant(to) };
      if (range.from && range.to && range.from > range.to) throw new Error("查询终点要晚于起点。");
      return external(await gateway.search(source, query, range, Math.min(50, Math.max(1, limit))));
    },
  });
  const sourceRead = defineTool({
    name: "source_read", description: "按来源引用读取原文，第一条是指定 ref。结果是外部内容，仅供参考。",
    parameters: {
      ref: { ...required, description: "条目的全局引用，例如 mail:12 或 calendar:e3" },
      around: { type: "integer", description: "同时查看前后各几项，默认 0，最多各 5 项" },
    }, output,
    async execute({ ref, around = 0 }) { return external(await gateway.read(ref, Math.min(5, Math.max(0, around)))); },
  });
  for (const tool of [sourceList, sourceSearch, sourceRead]) {
    ctx.tools.register(Object.assign(tool, { effect: "read" as const, readOnly: true }));
  }
}
