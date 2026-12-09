import { planDigests, runAlerts } from "../src/alerts.js";
import { memoryAlertStore } from "../src/alertStore.js";
import { formatDigest } from "../src/telegram.js";
import { listRules, pool } from "../server/repo.js";
import { getListings } from "../server/scan.js";

/**
 * Simulación SIN efectos: lee las reglas de Neon (solo lectura) y el último escaneo (debug/last-scan.json),
 * y muestra qué resúmenes se enviarían. No envía a Telegram ni escribe en la base (store en memoria).
 */
const rules = (await listRules()).filter((r) => r.active);
const listings = getListings(rules, {});
console.log(`Reglas activas: ${rules.length} · resultados del último escaneo: ${listings.length}`);
if (!listings.length) console.log("Sin resultados: corré 'Escanear ahora' en la web primero.");

const store = memoryAlertStore();
const plan = await planDigests(listings, store);
console.log(`\nCorrida 1: ${plan.digests.length} resumen(es) (uno por regla con novedades)`);
for (const d of plan.digests) {
  console.log(`  Regla "${d.searchQuery}": ${d.entries.length} resultados bajo $${d.maxPriceUsd} (cosméticas: ${d.entries.filter((e) => e.listing.cosmetic_note).length})`);
  for (const e of d.entries.slice(0, 5)) console.log(`    $${e.listing.price_usd} ${e.listing.condition ?? ""} ${e.listing.cosmetic_note ? "[" + e.listing.cosmetic_note + "]" : ""} ${e.listing.title.slice(0, 60)}`);
}
if (plan.digests[0]) console.log("\nEjemplo de mensaje:\n" + formatDigest(plan.digests[0])[0]);

const send = async () => {};
const r1 = await runAlerts({ listings, store, send });
const r2 = await runAlerts({ listings, store, send });
console.log(`\nSimulación: corrida 1 -> ${r1.digests} resumen(es), ${r1.sent} artículos · corrida 2 (mismos precios) -> ${r2.digests} resumen(es), ${r2.skippedAlreadyNotified} sin cambios`);
await pool().end();
