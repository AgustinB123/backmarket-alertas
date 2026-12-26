import assert from "node:assert/strict";
import { classifyChange, nextPreviousPass, planDigests, runAlerts, type PreviousPass } from "../src/alerts.js";
import { memoryAlertStore } from "../src/alertStore.js";
import { coverageLine, evaluateHealth, healthSignature, type HistoryEntry, type QueryMetrics } from "../src/health.js";
import { evaluate } from "../src/matcher.js";
import { normalizeSpecs } from "../src/normalizer.js";
import { specsToTerms, termsToSpecs } from "../src/ruleSpecs.js";
import { formatDigest } from "../src/telegram.js";
import type { AlertRule, ListingRow, RawListing } from "../src/types.js";

/**
 * Verificación offline de lo agregado en la auditoría del 24/12: términos "o más" de RAM/SSD, coincidencia título/slug,
 * anti-spam con la pasada anterior (🔁 "volvió", sin spam con precios oscilantes ni pasadas parciales), división de mensajes,
 * línea de cobertura y anomalías de salud.
 *   npm run verify:health
 */

// ---- 1) ruleSpecs: ida y vuelta con mínimos ----
for (const s of [
  { ram_gb: 16, storage_gb: 512, screen_inch: 14, ram_min: true, storage_min: false },
  { ram_gb: 32, storage_gb: 1024, screen_inch: null, ram_min: false, storage_min: true },
  { ram_gb: null, storage_gb: null, screen_inch: 16, ram_min: false, storage_min: false },
]) assert.deepEqual(termsToSpecs(specsToTerms(s)), s, `ida y vuelta ${JSON.stringify(s)}`);
assert.deepEqual(specsToTerms({ ram_gb: 16, storage_gb: null, screen_inch: null, ram_min: true }), ["16GB+ RAM"]);
assert.equal(termsToSpecs(["16GB RAM"]).ram_min, false, "las reglas viejas siguen siendo RAM exacta");

// ---- 2) matcher: RAM/SSD mínimas y query por título O slug ----
const raw = (title: string, slug: string, price: number, pickers?: Parameters<typeof normalizeSpecs>[1]): RawListing => ({
  title, priceUsd: price, url: `https://www.backmarket.com/en-us/p/${slug}/00000000-0000-0000-0000-000000000001?l=12`, condition: "Fair", pickerSpecs: pickers,
} as RawListing);
const rule = (terms: string[], max = 800): AlertRule => ({ id: "r", search_query: "MacBook Pro M1 Pro", required_terms: terms, excluded_terms: [], max_price_usd: max, active: true });
const mbp32 = raw("MacBook Pro 16-inch (2021) - Apple M1 Pro", "macbook-pro-2021-16-inch-apple-m1-pro-10-core-and-16-core-gpu-32gb-ram-ssd-512gb", 730);
const sp32 = normalizeSpecs(mbp32);
assert.equal(sp32.ram_gb, 32);
assert.ok(evaluate(mbp32, sp32, rule(["16GB+ RAM"])).matches, "32 GB cumple '16 GB o más'");
assert.ok(evaluate(mbp32, sp32, rule(["32GB+ RAM", "512GB+ SSD"])).matches, "32 GB / 512 cumple '32+ / 512+'");
assert.ok(!evaluate(mbp32, sp32, rule(["16GB RAM"])).matches, "RAM exacta 16 sigue excluyendo 32 GB");
assert.ok(!evaluate(mbp32, sp32, rule(["64GB+ RAM"])).matches, "32 GB no cumple '64 o más'");
assert.ok(evaluate(mbp32, sp32, rule(["16GB+ RAM"], 750)).withinPrice, "$730 ≤ $750");
// Falso positivo previo: título "MacBook Pro 13 M1" + slug "macbook-pro-...-m1" -> la concatenación contenía "macbook pro ... m1 pro"? no debe pasar.
const m1 = raw("MacBook Pro 13-inch (2020) - Apple M1 8-core", "macbook-pro-2020-13-inch-apple-m1-8-core-and-8-core-gpu-16gb-ram-ssd-512gb", 500);
assert.ok(evaluate(m1, normalizeSpecs(m1), rule([])).reasons.includes("no coincide con search_query"), "un M1 de 13\" no es M1 Pro");
const sticker = raw("Ugly MacBook Pro (2021,M1 series) with sticker marks", "ugly-macbook-pro-2021-m1-series-with-sticker-marks-14-inch-m1-pro-32-standard-display", 690);
assert.ok(evaluate(sticker, normalizeSpecs(sticker), rule([])).matches, "la variante con stickers coincide (por slug) y no se descarta");

// ---- 3) classifyChange / planDigests / nextPreviousPass (anti-spam con la pasada anterior) ----
const none = { overLimit: false };
assert.deepEqual(classifyChange(700, null, none), { kind: "new", previousPriceUsd: null });
assert.deepEqual(classifyChange(650, 700, none), { kind: "drop", previousPriceUsd: 700 });
assert.equal(classifyChange(700, 700, none), null, "mismo precio: vigente");
assert.equal(classifyChange(690, 600, none), null, "subió sin pasar el límite: vigente (sin re-alertar)");
assert.deepEqual(classifyChange(650, 600, { overLimit: true }), { kind: "back", previousPriceUsd: null }, "visto sobre el límite y vuelve: 🔁");
const t0 = new Date("2026-12-24T12:00:00Z");
assert.equal(classifyChange(650, 600, { overLimit: true, backAt: "2026-12-24T02:00:00Z" }, { now: t0 }), null, "🔁 con enfriamiento de 24 h");
assert.equal(classifyChange(650, 600, { overLimit: true, backAt: "2026-12-23T11:00:00Z" }, { now: t0 })?.kind, "back", "pasado el enfriamiento vuelve a avisar");

const row = (id: string, price: number, max = 800): ListingRow => ({
  id, rule_id: "rule-1", search_query: "MacBook Pro M1 Pro", max_price_usd: max, title: `MacBook ${id}`, price_usd: price, condition: "Fair",
  cosmetic_note: null, chip: "M1 Pro", ram_gb: 32, storage_gb: 512, screen_inch: 16, scanned_at: "now",
  url: `https://www.backmarket.com/en-us/p/x/0000000${id}-0000-0000-0000-000000000000?l=12`,
});

/** Simula pasadas reales consecutivas (como server/scan.ts): runAlerts + nextPreviousPass. Devuelve el tipo de novedad por pasada. */
async function simulate(passes: (number | null)[], opts: { failSendAt?: number } = {}) {
  const store = memoryAlertStore();
  let previous: PreviousPass | null = null;
  const kinds: (string | null)[] = [];
  for (let i = 0; i < passes.length; i++) {
    const now = new Date(t0.getTime() + i * 3_600_000);
    const price = passes[i];
    const seen = price == null ? [] : [row("1", price)];
    const r = await runAlerts({
      listings: seen.filter((l) => l.price_usd <= l.max_price_usd), store, previous, now, always: true,
      rules: [{ id: "rule-1", search_query: "MacBook Pro M1 Pro", max_price_usd: 800 }],
      send: async () => { if (opts.failSendAt === i) throw new Error("telegram caído"); },
    });
    const e = r.sentDigests[0]?.entries.find((x) => x.changed);
    kinds.push(opts.failSendAt === i ? "falló" : (e?.kind ?? null));
    previous = nextPreviousPass(previous, seen, r.sentDigests, now);
  }
  return kinds;
}
assert.deepEqual(await simulate([600, 590, 600, 590, 600, 590]), ["new", "drop", null, null, null, null], "precio oscilante: sin spam");
assert.deepEqual(await simulate([590, null, 590, null, 590]), ["new", null, null, null, null], "ausente en pasadas parciales: sin 🔁 falsos");
assert.deepEqual(await simulate([700, 900, 720]), ["new", null, "back"], "subió sobre el límite y volvió a $720 (> último aviso $700): 🔁 (antes quedaba oculto)");
assert.deepEqual(await simulate([700, 900, null, 720]), ["new", null, null, "back"], "lo visto sobre el límite se arrastra aunque falte una pasada");
assert.deepEqual(await simulate([790, 810, 790, 810, 790]), ["new", null, "back", null, null], "oscila alrededor del límite: un 🔁 cada 24 h como máximo");
assert.deepEqual(await simulate([700, 900, 720, 720], { failSendAt: 2 }), ["new", null, "falló", "back"], "si el envío del 🔁 falla, se reintenta en la pasada siguiente");

// Resumen con cobertura y etiquetas.
{
  const store = { lastNotifiedPrice: async (_r: string, ext: string) => (ext.startsWith("00000001") ? 700 : null) };
  const previous: PreviousPass = { rules: ["rule-1"], prices: {}, over: { "rule-1|00000001-0000-0000-0000-000000000000:12": 900 } };
  const { digests } = await planDigests([row("1", 700), row("2", 730)], store, {
    previous, coverage: { "MacBook Pro M1 Pro": "🔎 Revisadas 51 variantes · cobertura completa" },
  });
  assert.equal(digests.length, 1);
  assert.deepEqual(digests[0].entries.map((e) => e.kind), ["back", "new"]);
  const text = formatDigest(digests[0]).join("\n");
  assert.ok(text.includes("cobertura completa"), "el resumen muestra la cobertura");
  assert.ok(text.includes("🔁") && text.includes("🆕") && text.includes("volvió bajo tu límite"), "etiquetas 🔁/🆕 en el resumen");
}
// Mensajes largos: con búsqueda larga + cobertura, ninguna parte supera 4096 ni corta HTML a la mitad.
{
  const long = "MacBook Pro M1 Pro 14 o 16 pulgadas con 32 GB de memoria y disco de 1 TB";
  const many = Array.from({ length: 80 }, (_, i) => ({
    listing: { ...row(String(i % 10), 500 + i), search_query: long, title: `MacBook Pro (2021) 16-inch - Apple M1 Pro 10-core and 16-core GPU - 32GB RAM - SSD 1000GB variante ${i}`, url: `https://www.backmarket.com/en-us/p/macbook-pro-2021-16-inch-apple-m1-pro-10-core-and-16-core-gpu-32gb-ram-ssd-1000gb/${String(i).padStart(8, "0")}-0000-0000-0000-000000000000?l=12` },
    externalId: `${i}:12`, previousPriceUsd: null, changed: i % 3 === 0, kind: i % 3 === 0 ? ("new" as const) : null,
  }));
  const parts = formatDigest({ ruleId: "r", searchQuery: long, maxPriceUsd: 800, entries: many, coverage: "⚠️ Cobertura parcial: 150 variantes revisadas, 237 sin revisar (desde $1,234.56) · 60×16 GB, 90×32 GB" });
  assert.ok(parts.length > 1);
  for (const m of parts) {
    assert.ok(m.length <= 4096, `parte de ${m.length} caracteres`);
    for (const tag of ["a", "b"]) assert.equal((m.match(new RegExp(`<${tag}[ >]`, "g")) ?? []).length, (m.match(new RegExp(`</${tag}>`, "g")) ?? []).length, `<${tag}> balanceado`);
  }
}

// ---- 4) Salud ----
const base: QueryMetrics = {
  query: "MacBook Pro M1 Pro", outcome: "ok", httpStatus: 200, relevantListings: 120, explored: 51, truncated: false, queueRemaining: 0,
  pickersRequested: 51, pickersErrors: 0, byRam: { "16": 30, "32": 21 }, seedsBySource: { algolia: 2 }, algoliaHits: 6,
  frontierCheapestUsd: null, gradeItemsPriced: 200,
};
const now = new Date("2026-12-24T12:00:00Z");
const hist: HistoryEntry[] = [5, 4, 3, 2, 1].map((h) => ({ at: new Date(now.getTime() - h * 3_600_000).toISOString(), dryRun: true, queries: [base] }));
const rules = [{ search_query: base.query, max_price_usd: 800 }];
assert.deepEqual(evaluateHealth({ current: [base], failures: [], history: hist, rules, now }), [], "pasada normal: sin anomalías");
const codes = (m: Partial<QueryMetrics>, h = hist) => evaluateHealth({ current: [{ ...base, ...m }], failures: [], history: h, rules, now }).map((a) => a.code).sort();
assert.deepEqual(codes({ relevantListings: 0, explored: 0, gradeItemsPriced: 0, byRam: {} }), ["drop", "ram-missing-16", "ram-missing-32"]);
assert.deepEqual(codes({ truncated: "cap", queueRemaining: 11, frontierCheapestUsd: 765 }), ["truncated", "unreviewed-under-max"]);
assert.deepEqual(codes({ truncated: "cap", queueRemaining: 11, frontierCheapestUsd: 2499 }), ["truncated"]);
assert.deepEqual(codes({ byRam: { "16": 30 } }), ["ram-missing-32"]);
assert.deepEqual(codes({ algoliaHits: 0 }), ["algolia-missing"]);
assert.deepEqual(codes({ gradeItemsPriced: 0 }), ["schema-change"]);
assert.deepEqual(codes({ pickersErrors: 10 }), ["pickers-errors"]);
const oldHist = hist.map((h) => ({ ...h, at: new Date(Date.parse(h.at) - 20 * 3_600_000).toISOString() }));
assert.deepEqual(codes({}, oldHist), ["gap"], "21 h sin pasada OK -> aviso de hueco");
const hard = evaluateHealth({ current: [], failures: [{ query: base.query, kind: "no-results", message: "HTTP 200 sin resultados" }], history: hist, rules, now });
assert.equal(hard[0].severity, "hard");
assert.equal(healthSignature([...hard, ...hard]), "no-results:MacBook Pro M1 Pro", "firma estable y sin duplicados");
assert.match(coverageLine(base), /cobertura completa/);
assert.match(coverageLine({ ...base, truncated: "cap", queueRemaining: 11 }), /parcial/i);

console.log("verify-health: todas las comprobaciones pasaron ✔");
