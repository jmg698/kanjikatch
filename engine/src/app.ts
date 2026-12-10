/** Wires the pieces together from environment configuration. */
import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { openDb } from "./db.ts";
import { Learner } from "./learner.ts";
import { createMemoryModel } from "./memory.ts";
import { loadPacks } from "./pack.ts";
import { dataDir } from "./paths.ts";

export interface AppConfig {
  dataDir: string;
  dbPath: string;
  lang: string;
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const dir = dataDir(env);
  return {
    dataDir: dir,
    dbPath: env.KK_DB ? resolve(env.KK_DB) : join(dir, "learner.sqlite"),
    lang: env.KK_LANG ?? "ja",
  };
}

export async function createLearner(config: AppConfig = readConfig()): Promise<Learner> {
  const [packs, memory] = await Promise.all([loadPacks(config.dataDir), createMemoryModel()]);
  mkdirSync(dirname(config.dbPath), { recursive: true });
  return new Learner({ db: openDb(config.dbPath), packs, memory, defaultLang: config.lang });
}
