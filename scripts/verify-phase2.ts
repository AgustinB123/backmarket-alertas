import { readFile } from "node:fs/promises";
import { evaluate } from "../src/matcher.js";
import { normalizeSpecs } from "../src/normalizer.js";
import { extractPickerSpecs, type PickersResponse } from "../src/pickers.js";
import type { AlertRule, RawListing } from "../src/types.js";

const data = JSON.parse(await readFile("debug/poc-results.json", "utf8")) as { listings: RawListing[] };
const listings = data.listings;
const rows = listings.map((l) => ({ l, s: normalizeSpecs(l) }));
const count = <T,>(xs: T[]) => Object.entries(xs.reduce<Record<string, number>>((a, x) => ((a[String(x)] = (a[String(x)] ?? 0) + 1), a), {})).sort();

console.log(`Listings: ${listings.length}`);
for (const f of ["ram_gb", "storage_gb", "chip", "screen_inch"] as const) {
  const missing = rows.filter((r) => r.s[f] == null);
  console.log(`\n${f}: ${rows.length - missing.length}/${rows.length} normalizados  ->`, JSON.stringify(Object.fromEntries(count(rows.map((r) => r.s[f])))));
  for (const m of missing.slice(0, 3)) console.log("   SIN", f, "|", m.l.url.split("/p/")[1]?.slice(0, 100));
}

const rules: { name: string; rule: AlertRule }[] = [
  { name: "A) M1 Pro 16GB < $600", rule: { search_query: "MacBook Pro M1 Pro", required_terms: ["16GB"], excluded_terms: ["Air", "M2", "M3"], max_price_usd: 600, active: true } },
  { name: "B) M1 Pro 32GB < $800", rule: { search_query: "MacBook Pro M1 Pro", required_terms: ["32GB"], excluded_terms: ["Air", "M2", "M3"], max_price_usd: 800, active: true } },
  { name: "C) M1 Pro 16GB < $700 (prueba)", rule: { search_query: "MacBook Pro M1 Pro", required_terms: ["16GB"], excluded_terms: [], max_price_usd: 700, active: true } },
  { name: "D) M1 Pro 32GB 1TB 16\" < $1300", rule: { search_query: "MacBook Pro M1 Pro", required_terms: ["32GB", "1TB", "16 inch"], excluded_terms: [], max_price_usd: 1300, active: true } },
];
for (const { name, rule } of rules) {
  const ev = rows.map((r) => ({ ...r, e: evaluate(r.l, r.s, rule) }));
  const matched = ev.filter((x) => x.e.matches);
  const alerts = ev.filter((x) => x.e.shouldNotify);
  console.log(`\n== ${name} ==  coinciden: ${matched.length}  | alertas: ${alerts.length}`);
  const why = count(ev.filter((x) => !x.e.matches).flatMap((x) => x.e.reasons.map((r) => r.replace(/"[^"]*"/, '"…"'))));
  console.log("   descartes por motivo:", JSON.stringify(Object.fromEntries(why)));
  for (const x of matched.sort((a, b) => a.l.priceUsd! - b.l.priceUsd!).slice(0, 3))
    console.log(`   $${x.l.priceUsd} ${x.l.condition} ${x.s.chip} ${x.s.ram_gb}GB/${x.s.storage_gb}GB ${x.s.screen_inch}" ${x.e.shouldNotify ? "🔔" : ""}`);
}

// Variantes cosméticas: no deben descartarse y deben tener specs completas.
const cosmetic = rows.filter((r) => r.s.cosmetic_note);
console.log(`\n== Variantes cosméticas == ${cosmetic.length} listings con nota; mínimo $${Math.min(...cosmetic.map((r) => r.l.priceUsd!))}`);
console.log("   notas:", JSON.stringify(Object.fromEntries(count(cosmetic.map((r) => r.s.cosmetic_note)))));
const ruleCos = rules[2].rule;
console.log("   coinciden con regla C:", cosmetic.filter((r) => evaluate(r.l, r.s, ruleCos).matches).length, "/", cosmetic.length);
console.log("   excluidas si el usuario agrega 'sticker marks':", cosmetic.filter((r) => !evaluate(r.l, r.s, { ...ruleCos, excluded_terms: ["sticker marks"] }).matches).length);
for (const t of ["Ugly MacBook Pro (2021, M1 series) with sticker marks", "MacBook Pro With sticker marks (2021) 14-inch - Apple M1 Pro 8-core and 14-core GPU - 16GB RAM - SSD 512GB - Standard display"]) {
  const l: RawListing = { title: t, priceUsd: 599, condition: "Fair", productId: "x", url: "https://www.backmarket.com/en-us/p/macbook-pro-14-space-gray-2021-512-ssd-m1-pro-8-core-14-core-gpu-16-standard-display/f54d5cc2-f32c-443f-a003-a103edcc9a80?l=12" };
  const s = normalizeSpecs(l);
  console.log(`   "${t.slice(0, 45)}…" ->`, s.cosmetic_note, s.chip, s.ram_gb, s.storage_gb, s.screen_inch, "| alerta A:", evaluate(l, s, rules[0].rule).shouldNotify);
}

// Anti-spam: misma oferta en corridas sucesivas.
const demo = rows.find((r) => r.l.priceUsd === Math.min(...listings.filter((x) => /16-standard|16gb/i.test(x.url)).map((x) => x.priceUsd!)))!;
const ruleC = rules[2].rule;
console.log("\n== Anti-spam (regla C, listing más barato 16GB) ==");
let last: number | null = null;
for (const price of [demo.l.priceUsd!, demo.l.priceUsd!, demo.l.priceUsd! - 20, demo.l.priceUsd! + 10]) {
  const r = evaluate({ ...demo.l, priceUsd: price }, demo.s, ruleC, last);
  console.log(`   precio $${price}, última notificada ${last ?? "NULL"} -> notificar: ${r.shouldNotify}`);
  if (r.shouldNotify) last = price;
}

// Payload real de /pickers (si existe la exploración local) -> extractPickerSpecs -> normalizeSpecs.
try {
  const net = JSON.parse(await readFile("debug/explore-net.json", "utf8")) as { url: string; body: PickersResponse }[];
  const hit = net.find((r) => r.url.includes("/pickers?"));
  if (hit) {
    const id = hit.url.match(/products\/([0-9a-f-]{36})\//)![1];
    const ps = extractPickerSpecs(hit.body, id);
    const l: RawListing = { title: "Macbook Pro 2021 14 Inch M1 Pro 8 Core And 14 Core Gpu 16 Ssd 512", priceUsd: 716, condition: "Fair", productId: id, url: `https://www.backmarket.com/en-us/p/x/${id}` };
    console.log("\n== pickers reales ==", JSON.stringify(ps), "->", JSON.stringify(normalizeSpecs(l, ps)));
    console.log("   pickers con campos nulos/vacíos -> regex:", JSON.stringify(normalizeSpecs(l, { memory: "", storage: null, processor: undefined }).sources));
  }
} catch { console.log("\n(sin debug/explore-net.json: se omite la prueba con payload real de pickers)"); }

// Prioridad pickers sobre regex.
const n = normalizeSpecs({ title: "Macbook Pro 14 Silver 2021 512 Ssd M1 Pro 8 Core 14 Core Gpu 16 Standard Display", url: "https://www.backmarket.com/en-us/p/x/1" }, { memory: "32 GB", storage: "1000 GB" });
console.log("\n== pickers vs regex ==", JSON.stringify(n));
