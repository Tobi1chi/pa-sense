# PA 来源接入

把邮件、日程、待办和 RSS 订阅接到 DeepSeek Harness。主 PA、注意力中枢和夜间整理通过同一套只读工具取原文。

## 使用

需要 Node.js 24.9 或更新版本，以及 DeepSeek Harness 0.2.2-rc.5。在 PA 的 profile 中启用 `@pa-sense/dsh`，安装 `@pa-mail/dsh` 和 `@pa-agenda/dsh` 后会自动接入对应来源；添加 RSS 订阅后会自动轮询归档并推送新条目。邮箱仍使用 pa-mail 自己的账号配置。日程和待办沿用 pa-agenda 的数据。

```sh
pa-sense status
pa-sense rss add https://example.com/feed.xml 示例博客
pa-sense rss list
pa-sense rss test https://example.com/feed.xml
pa-sense rss remove 示例博客
npm test
npm run typecheck
```

在源码工作区也可执行 `node packages/dsh/bin/pa-sense.ts status`。状态、待投递事件和去重编号存放于 `$PA_DATA_DIR/pa-sense/sense.sqlite`。未设置环境变量时使用 DSH home 下的 `pa` 目录。每个数据目录运行一个网关。

| 工具 | 用途 |
| --- | --- |
| `source_list` | 看来源状态和能力。提供 `since` 时，同时显示该时刻以来的新推送数量与最近条目 |
| `source_search` | 跨来源查关键词，可按来源和时间范围筛选。空关键词列最近条目 |
| `source_read` | 按引用读原文，指定 `around` 时同时读附近的条目 |

时间范围含起点、不含终点，使用带时区的 ISO 时间。未指定日程范围时，日程搜索展开最近 30 天和未来 90 天内的实例；提供过去的范围也可以查历史实例。待办可查已完成的记录。来源内容会带外部内容标记。发邮件、改日程和待办用各模块自己的工具。

邮件由 pa-mail 存档，每封新来信通过网关发一次 `sense.mail.new`。授权异常走 `sense.mail.account`，作为系统提醒直接送达。pa-mail 单独运行、邮件连接器停用或配置无法读取时，继续从自己的队列直投。RSS 订阅配置存于 `$PA_DATA_DIR/pa-sense/rss/config.json`，归档存于 `$PA_DATA_DIR/pa-sense/rss/rss.sqlite`；支持 RSS 2.0 / Atom 1.0 与 ETag/Last-Modified 条件请求，首次抓取只归档不刷屏，后续新增条目推送 `sense.rss.item`（引用形如 `rss:<16位哈希>`）。网关会在总线暂不可用时保留事件，重启后用相同编号补投。总线拒绝的事件留在 SQLite，用 `pa-sense status` 查看。已送达事件的去重编号保留 30 天。

## 接入其他来源

用 `@pa-sense/core` 的 `SourceConnector` 定义实现，按实际支持的读取方法声明能力。条目的 `ref` 以来源 ID 开头，例如 `mail:12`。连接器从 `start(sink)` 拿到推送与状态接口，并在 `stop()` 清理连接。事件编号要在重连和重启后保持稳定，`sink.event()` 完成时事件已经落库。只有连接器自己生成且完全没有外部内容的状态事件可以标记 `trust: "system"`，其中用户期望直达的状态事件可加 `asked: true`。

从 DSH 插件调用 `ctx.paSense.register(connector)` 挂载来源。缺配置时用 `ctx.paSense.unavailable(id, detail)` 报告。配置约定放在 `$PA_DATA_DIR/pa-sense/<id>/config.json`。邮件和日程可在这里设 `{"enabled":false}`。用 `@pa-sense/conformance` 的 `defineConformance` 验证连接器契约。
