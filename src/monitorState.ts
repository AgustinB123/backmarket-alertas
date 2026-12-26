import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { PreviousPass } from "./alerts.js";
import { join } from "node:path";
import type { HistoryEntry } from "./health.js";

/**
 * Estado del monitor ENTRE corridas, fuera de Neon (sin cambios de esquema) y fuera del workspace del runner
 * (actions/checkout borra debug/ en cada corrida). El workflow exporta MONITOR_STATE_DIR=$HOME/.backmarket-alertas/state;
 * en local, por defecto debug/state.
 *   history.jsonl       una línea por pasada (cobertura y conteos) -> línea de base para detectar caídas fuertes
 *   known-products.json productos ya explorados por búsqueda -> semillas extra (no depender de 2 hits de Algolia)
 *   last-pass.json      lo visto sobre/bajo el límite en pasadas REALES -> "volvió bajo el límite" (🔁, ver src/alerts.ts)
 *   health.json         último aviso de salud enviado -> no repetir el mismo aviso cada hora
 */
export const stateDir = () => process.env.MONITOR_STATE_DIR || "debug/state";

function readJson<T>(file: string, fallback: T): T {
  try {
    return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as T) : fallback;
  } catch {
    return fallback;
  }
}
/** Escritura atómica (archivo temporal + rename): un corte a mitad no deja JSON roto. */
function writeJson(file: string, data: unknown) {
  mkdirSync(stateDir(), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 1));
  renameSync(tmp, file);
}

// ---- historial ----
const HISTORY_MAX = 500;
export function readHistory(): HistoryEntry[] {
  const f = join(stateDir(), "history.jsonl");
  if (!existsSync(f)) return [];
  return readFileSync(f, "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((l) => {
      try {
        return [JSON.parse(l) as HistoryEntry];
      } catch {
        return [];
      }
    });
}
export function appendHistory(e: HistoryEntry) {
  const all = [...readHistory(), e].slice(-HISTORY_MAX);
  mkdirSync(stateDir(), { recursive: true });
  const f = join(stateDir(), "history.jsonl");
  writeFileSync(`${f}.tmp`, all.map((x) => JSON.stringify(x)).join("\n") + "\n");
  renameSync(`${f}.tmp`, f);
}

// ---- productos conocidos (semillas) ----
export interface KnownProduct {
  id: string;
  slug: string | null;
  cosmeticNote: string | null;
  ram: number | null;
  lastSeen: string;
}
type KnownFile = Record<string, Record<string, KnownProduct>>; // search_query -> id -> producto
const KNOWN_TTL_DAYS = 14;
const knownFile = () => join(stateDir(), "known-products.json");

export function knownProducts(query: string): KnownProduct[] {
  return Object.values(readJson<KnownFile>(knownFile(), {})[query] ?? {});
}
export function updateKnownProducts(query: string, explored: Omit<KnownProduct, "lastSeen">[], stale: string[], now = new Date()) {
  const all = readJson<KnownFile>(knownFile(), {});
  const cur = (all[query] ??= {});
  for (const p of explored) cur[p.id] = { ...cur[p.id], ...p, cosmeticNote: p.cosmeticNote ?? cur[p.id]?.cosmeticNote ?? null, lastSeen: now.toISOString() };
  for (const id of stale) delete cur[id];
  const minTs = now.getTime() - KNOWN_TTL_DAYS * 86_400_000;
  for (const [id, p] of Object.entries(cur)) if (Date.parse(p.lastSeen) < minTs) delete cur[id];
  writeJson(knownFile(), all);
}
/** Escribe las semillas de una búsqueda en un archivo para la PoC (POC_SEED_FILE); null si no hay ninguna. */
export function writeSeedFile(query: string, slug: string): string | null {
  const seeds = knownProducts(query).map(({ id, slug, cosmeticNote }) => ({ id, slug, cosmeticNote }));
  if (!seeds.length) return null;
  const f = join(stateDir(), `seeds-${slug}.json`);
  writeJson(f, seeds);
  return f;
}

// ---- última pasada real ----
export type LastPass = PreviousPass;
const lastPassFile = () => join(stateDir(), "last-pass.json");
export const readLastPass = (): LastPass | null => readJson<LastPass | null>(lastPassFile(), null);
export const writeLastPass = (p: LastPass) => writeJson(lastPassFile(), p);

// ---- avisos de salud ----
export interface HealthSent {
  signature: string;
  sentAt: string;
}
const healthFile = () => join(stateDir(), "health.json");
export const readHealthSent = (): HealthSent | null => readJson<HealthSent | null>(healthFile(), null);
export const writeHealthSent = (h: HealthSent) => writeJson(healthFile(), h);
