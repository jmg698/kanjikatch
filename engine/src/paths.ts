import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Where dictionary packs and the learner file live. Chat clients start the
 * stdio server from whatever directory they like, so the default sits next to
 * the code, not in the working directory.
 */
export function dataDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.KK_DATA_DIR ? resolve(env.KK_DATA_DIR) : fileURLToPath(new URL("../data", import.meta.url));
}
