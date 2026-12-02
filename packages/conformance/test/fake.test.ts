import { conformanceClocks as times, conformanceQuery as text, defineConformance, fakeConnector } from "../src/index.ts";

defineConformance("假来源", () => {
  const refs: [string, string, string] = ["fake:1", "fake:2", "fake:3"];
  const f = fakeConnector([times.from, times.inside, times.to].map((at, index) => ({ at, ref: refs[index], kind: "note", text })));
  return {
    connector: f.connector, refs,
    trace: () => f.emit({ id: "first", kind: "new", at: times.from, summary: text, refs: [refs[0]] }),
  };
});
