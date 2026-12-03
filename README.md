<div align="center">

<img src="https://raw.githubusercontent.com/Tobi1chi/DSH-OpenPA/main/brand/A-%E9%9D%9B%E8%93%9D%E5%BA%95%E5%A5%B6%E7%99%BD%E7%8C%AB.png" width="56" alt="DSH-OpenPA" />

# pa-sense

**`@pa-sense/core` + `@pa-sense/connectors` + `@pa-sense/conformance` + `@pa-sense/dsh` — PA 感知网关，将邮件、日程与待办统一接入 DeepSeek Harness 只读检索与事件推送。**

**简体中文** · [English](README.en.md)

[![Ecosystem](https://img.shields.io/badge/Ecosystem-DSH--OpenPA-4150D6?style=flat-square)](https://github.com/Tobi1chi/DSH-OpenPA)
![Node](https://img.shields.io/badge/Node-%3E%3D24.9-339933?style=flat-square)
![DSH](https://img.shields.io/badge/DSH-0.2.2--rc.5-5B6EE1?style=flat-square)
![Status](https://img.shields.io/badge/Status-Default_Assembly-4150D6?style=flat-square)
![License](https://img.shields.io/badge/License-MIT-blue?style=flat-square)

[文档总览](https://github.com/Tobi1chi/DSH-OpenPA) · [发行组装](https://github.com/Tobi1chi/pa-app) · [模块文档](https://github.com/Tobi1chi/DSH-OpenPA/blob/main/docs/modules/pa-sense.md)

</div>

---

## 安装与运行

需要 **Node.js >= 24.9** 与 **DeepSeek Harness 0.2.2-rc.5**。在 PA 的 profile 中启用 `@pa-sense/dsh`，安装 `@pa-mail/dsh` 与 `@pa-agenda/dsh` 后会自动接入对应来源；邮箱仍沿用 `pa-mail` 的账号配置，日程和待办沿用 `pa-agenda` 的数据。

```sh
pa-sense status
npm test
npm run typecheck
```

在源码工作区也可直接运行 `node packages/dsh/bin/pa-sense.ts status`。

- **存储位置**：状态、待投递事件与去重编号存放在 `$PA_DATA_DIR/pa-sense/sense.sqlite`（未设置 `$PA_DATA_DIR` 时使用 DSH home 下的 `pa` 目录）。每个数据目录运行一个网关实例。

## 只读检索工具

注意力中枢与夜间整理通过同一套只读工具读取来源原文：

| 工具 | 用途 |
| --- | --- |
| `source_list` | 查看来源状态和能力；传入 `since` 时同步返回该时刻以来的新推送数量与最近条目 |
| `source_search` | 跨来源检索关键词，支持按来源与时间范围筛选；空关键词返回最近条目 |
| `source_read` | 按 `ref` 读取原文，传入 `around` 时同时读取附近条目 |

- **时间与范围**：时间范围左闭右开（含起点、不含终点），使用带时区的 ISO 时间。未指定日程范围时默认展开最近 30 天与未来 90 天的实例；传入过去的时间范围可查历史实例，待办支持查询已完成记录。
- **读写边界**：来源内容附带外部内容标记；发邮件、修改日程和待办仍使用各模块自身的工具。
- **邮件与补投保障**：邮件由 `pa-mail` 存档，每封新来信通过网关发布一次 `sense.mail.new`，授权异常走 `sense.mail.account` 作为系统提醒直达。当 `pa-mail` 单独运行、邮件连接器停用或配置不可读时，仍从其自身队列直投。消息总线暂不可用时网关会缓存事件并在重启后用相同编号补投；被总线拒绝的事件留在 SQLite 中可通过 `pa-sense status` 查看。已送达事件的去重编号保留 30 天。

## 接入自定义来源

| 组件 / 接口 | 用途 |
| --- | --- |
| `SourceConnector`（`@pa-sense/core`） | 定义连接器实现，按实际支持的读取方法声明能力；条目 `ref` 以来源 ID 开头（如 `mail:12`） |
| `start(sink)` / `stop()` | 从 `start(sink)` 获取推送与状态接口并在 `stop()` 清理连接；事件编号须跨重连和重启保持稳定，`sink.event()` 完成时事件已落库 |
| `trust: "system"` / `asked: true` | 仅连接器自生成且完全不含外部内容的状态事件可标 `trust: "system"`，用户期望直达的可加 `asked: true` |
| `ctx.paSense.register(connector)` | 在 DSH 插件中注册来源；缺配置时调用 `ctx.paSense.unavailable(id, detail)` 报告 |
| `$PA_DATA_DIR/pa-sense/<id>/config.json` | 约定配置文件路径；邮件与日程可在此设 `{"enabled":false}` |
| `defineConformance`（`@pa-sense/conformance`） | 验证连接器契约一致性 |

## 许可

MIT，见 [LICENSE](LICENSE)。
