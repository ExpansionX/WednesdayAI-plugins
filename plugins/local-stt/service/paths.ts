import { homedir } from "node:os";
import { join } from "node:path";

export type SttPaths = { stateDir: string; dir: string; tokenFile: string; modelsDir: string };

/** Same state dir as the gateway ($OPENCLAW_STATE_DIR, default ~/.openclaw). */
export function sttPaths(stateDir?: string, env: NodeJS.ProcessEnv = process.env): SttPaths {
  const root = stateDir ?? env.OPENCLAW_STATE_DIR ?? join(homedir(), ".openclaw");
  const dir = join(root, "stt");
  return { stateDir: root, dir, tokenFile: join(dir, "token"), modelsDir: join(dir, "models") };
}
