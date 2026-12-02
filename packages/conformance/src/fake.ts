import { inRange, type SourceConnector, type SourceEvent, type SourceItem, type SourceSink, type SourceState } from "@pa-sense/core";

export function fakeConnector(items: SourceItem[] = [], id = "fake") {
  let sink: SourceSink | undefined;
  const status: SourceState = { status: "connected" };
  const connector: SourceConnector = {
    id, label: "假来源", capabilities: { push: true, days: true, search: true, read: true },
    start(target) { sink = target; target.state(status); },
    stop() { sink = undefined; },
    days(range) { return items.filter(item => inRange(item.at, range)); },
    search(query, range, limit) {
      return items.filter(item => inRange(item.at, range) && item.text.includes(query)).slice(0, limit);
    },
    read(ref, around = 0) {
      const index = items.findIndex(item => item.ref === ref);
      if (index < 0) return [];
      return [items[index], ...items.slice(Math.max(0, index - around), index + around + 1).filter(item => item.ref !== ref)];
    },
  };
  return {
    connector,
    async emit(event: SourceEvent) {
      if (!sink) throw new Error("假来源未启动。");
      await sink.event(event);
    },
  };
}
