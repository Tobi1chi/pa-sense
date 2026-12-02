import { join } from "node:path";

export interface SourceRange {
  /** Inclusive start and exclusive end, as ISO instants. */
  from?: string;
  to?: string;
}

export interface SourceItem {
  ref: string;
  at: string;
  kind: string;
  text: string;
  title?: string;
  meta?: Record<string, unknown>;
}

interface SourceEventBody {
  /** Stable within the connector, including after reconnect and restart. */
  id: string;
  kind: string;
  at: string;
  summary: string;
  refs: string[];
  data?: Record<string, unknown>;
}

/** System events contain connector-authored status only, never text from the source. */
export type SourceEvent = SourceEventBody & (
  { trust?: "external"; asked?: false } | { trust: "system"; asked?: boolean }
);

export class InvalidSourceEvent extends Error {}

export interface SourceState {
  status: "connected" | "reconnecting" | "needs-config" | "failed";
  detail?: string;
}

export interface SourceSink {
  /** Resolves once the event is durably queued. A rejection permits the connector to retry. */
  event(event: SourceEvent): Promise<void>;
  state(state: SourceState): void;
}

export interface SourceCapabilities { push: boolean; days: boolean; search: boolean; read: boolean }
type Result<T> = T | Promise<T>;
export interface SourceConnector {
  id: string;
  label: string;
  capabilities: SourceCapabilities;
  start(sink: SourceSink): Result<void>;
  stop(): Result<void>;
  days?(range: SourceRange): Result<SourceItem[]>;
  search?(query: string, range: SourceRange, limit: number): Result<SourceItem[]>;
  /** The requested item comes first, followed by nearby items when available. */
  read?(ref: string, around?: number): Result<SourceItem[]>;
}

export function connectorConfigPath(dataDir: string, id: string) {
  return join(dataDir, "pa-sense", id, "config.json");
}

export function inRange(at: string, { from, to }: SourceRange) {
  const time = Date.parse(at);
  return (!from || Date.parse(from) <= time) && (!to || time < Date.parse(to));
}
