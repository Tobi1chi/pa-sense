import type { Context } from "@deepseek-ai/cordis";
import Schema from "@deepseek-ai/schemastery";
import type { SourceConnector } from "@pa-sense/core";
import {
  createCalendarConnector,
  createMailConnector,
  createRssConnector,
  loadRssConfig,
  type CalendarSource,
  type MailSource,
} from "@pa-sense/connectors";
import { createGateway, type AgentmsgBus, type Gateway } from "./gateway.ts";
import { connectorDisabled, defaultDataDir } from "./settings.ts";
import { registerTools } from "./tools.ts";

export type PaSense = Pick<Gateway, "register" | "unavailable" | "list" | "read"> & { routesMail: boolean };
declare module "@deepseek-ai/cordis" {
  interface Context { paSense: PaSense }
}

export const name = "pa-sense";
export const inject = ["tools"];
export interface Config { dataDir?: string }
export const Config: Schema<Config> = Schema.object({ dataDir: Schema.string() });

function configProblem(dataDir: string, id: string) {
  try {
    if (connectorDisabled(dataDir, id)) return "此来源已停用。";
  } catch {
    return "来源配置无法读取，请检查 config.json。";
  }
}

function mountSource<T>(ctx: Context, gateway: Gateway, id: string, label: string,
  provider: string, factory: (service: T) => SourceConnector, missing: string, detail?: string) {
  let detach: (() => Promise<void>) | undefined;
  let last: T | undefined;
  function refresh() {
    const service = detail ? undefined : ctx.get(provider) as T | undefined;
    if (detach && last === service) return;
    void detach?.().catch(() => ctx.logger(name).warn("来源停止失败。"));
    last = service;
    detach = service ? gateway.register(factory(service)) : gateway.unavailable(id, detail ?? missing, label);
  }
  const unlisten = ctx.on("internal/service", key => { if (key === provider) refresh(); });
  refresh();
  return unlisten;
}

function mountRss(gateway: Gateway, dataDir: string, warn: (message: string) => void) {
  let config;
  try {
    config = loadRssConfig(dataDir);
  } catch {
    return gateway.unavailable("rss", "来源配置无法读取，请检查 config.json。", "RSS 订阅");
  }
  if (!config) return gateway.unavailable("rss", "请用 pa sense rss add <url> 添加订阅。", "RSS 订阅");
  if (!config.enabled) return gateway.unavailable("rss", "此来源已停用。", "RSS 订阅");
  if (!config.feeds.some(feed => feed.enabled)) {
    return gateway.unavailable("rss", "请用 pa sense rss add <url> 添加订阅。", "RSS 订阅");
  }
  return gateway.register(createRssConnector({ dataDir, config, warn }));
}

export function apply(ctx: Context, config: Config = {}) {
  const dataDir = config.dataDir || defaultDataDir();
  const logger = ctx.logger(name);
  let ready = false;
  let closed = false;
  const gateway = createGateway({
    dataDir,
    bus: () => ready ? ctx.get("paAgentmsg") as AgentmsgBus | undefined : undefined,
    warn: text => logger.warn(text),
  });
  const mailProblem = configProblem(dataDir, "mail");
  ctx.provide("paSense", { register: gateway.register, unavailable: gateway.unavailable, list: gateway.list, read: gateway.read, routesMail: !mailProblem });
  registerTools(ctx, gateway);
  const stopMail = mountSource<MailSource>(ctx, gateway, "mail", "邮件", "paMailSource",
    service => createMailConnector(service, text => logger.warn(text)),
    "请先启用 pa-mail。", mailProblem);
  const stopCalendar = mountSource<CalendarSource>(ctx, gateway, "calendar", "日程和待办", "paAgenda", createCalendarConnector,
    "请先启用 pa-agenda。", configProblem(dataDir, "calendar"));
  const stopRss = mountRss(gateway, dataDir, text => logger.warn(text));
  const stopBus = ctx.on("internal/service", key => { if (key === "paAgentmsg") void gateway.flush(); });
  void Promise.resolve().then(() => ctx.get("loader")?.await()).then(() => {
    if (closed) return;
    ready = true;
    return gateway.flush();
  }).catch(() => logger.warn("感知网关初始化未完成。"));
  ctx.effect(() => () => {
    closed = true;
    stopMail();
    stopCalendar();
    void stopRss().catch(() => logger.warn("RSS 来源停止失败。"));
    stopBus();
    return gateway.close();
  }, "pa-sense gateway");
}
