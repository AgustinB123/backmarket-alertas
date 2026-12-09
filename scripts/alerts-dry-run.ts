import { planAlerts, runAlerts } from "../src/alerts.js";
import { memoryAlertStore } from "../src/alertStore.js";
import { formatAlert } from "../src/telegram.js";
import { listRules, pool } from "../server/repo.js";
import { getListings } from "../server/scan.js";

/**
 * Simulación SIN efectos: lee las reglas de Neon (solo lectura) y el último escaneo (debug/last-scan.json),
 * y muestra qué alertas se enviarían. No envía a Telegram ni escribe en la base (store en memoria).
 */
const rules = (await listRules()).filter((r) => r.active);
const listings = getListings(rules, {});
console.log(`Reglas activas: ${rules.length} · resultados del último escaneo: ${listings.length}`);
if (!listings.length) console.log("Sin resultados: corré 'Escanear ahora' en la web primero.");

const store = memoryAlertStore();
const plan = await planAlerts(listings, store);
console.log(`\nCorrida 1: ${plan.candidates.length} alertas candidatas (variantes cosméticas incluidas: ${plan.candidates.filter((c) => c.listing.cosmetic_note).length})`);
for (const c of plan.candidates.slice(0, 5))
  console.log(`  $${c.listing.price_usd} (límite $${c.listing.max_price_usd}) ${c.listing.condition ?? ""} ${c.listing.cosmetic_note ? "[" + c.listing.cosmetic_note + "]" : ""} ${c.listing.title.slice(0, 60)}`);
if (plan.candidates[0]) console.log("\nEjemplo de mensaje:\n" + formatAlert({ listing: plan.candidates[0].listing }));

const send = async () => {};
const r1 = await runAlerts({ listings, store, send, maxPerRun: 10 });
const r2 = await runAlerts({ listings, store, send, maxPerRun: 10 });
console.log(`\nSimulación de envío (tope 10 por corrida): corrida 1 -> enviadas ${r1.sent}, pendientes ${r1.deferred} · corrida 2 (mismos precios) -> enviadas ${r2.sent}, ya notificadas ${r2.skippedAlreadyNotified}`);
await pool().end();
