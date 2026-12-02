#!/usr/bin/env node
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dbPath, readRejected, readStatus } from "../src/gateway.ts";
import { defaultDataDir } from "../src/settings.ts";

if (process.argv[2] !== "status") {
  console.error("用法：pa-sense status");
  process.exitCode = 1;
} else {
  const file = dbPath(defaultDataDir());
  if (!existsSync(file)) console.log("感知网关还没有状态记录。");
  else {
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
}
