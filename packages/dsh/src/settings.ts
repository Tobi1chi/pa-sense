import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveDshHome } from "@deepseek-ai/dsh-home-paths";
import { connectorConfigPath } from "@pa-sense/core";

export function defaultDataDir() {
  return process.env.PA_DATA_DIR?.trim() || join(resolveDshHome(), "pa");
}

export function connectorDisabled(dataDir: string, id: string) {
  const path = connectorConfigPath(dataDir, id);
  return existsSync(path) && (JSON.parse(readFileSync(path, "utf8")) as { enabled?: boolean }).enabled === false;
}
