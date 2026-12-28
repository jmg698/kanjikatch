import { existsSync } from "node:fs";
import { join } from "node:path";
import type { LanguagePack } from "./types.ts";

export interface PackRegistry {
  get(lang: string): LanguagePack | null;
  langs(): string[];
}

export function registry(packs: LanguagePack[]): PackRegistry {
  const byLang = new Map(packs.map((p) => [p.lang, p]));
  return { get: (lang) => byLang.get(lang) ?? null, langs: () => [...byLang.keys()] };
}

/** Loads every pack that has been built into `<dataDir>/packs`. */
export async function loadPacks(dataDir: string): Promise<PackRegistry> {
  const packs: LanguagePack[] = [];
  const ja = join(dataDir, "packs", "ja.sqlite");
  if (existsSync(ja)) {
    const { createJaPack } = await import("./packs/ja/index.ts");
    packs.push(createJaPack(ja));
  }
  return registry(packs);
}
