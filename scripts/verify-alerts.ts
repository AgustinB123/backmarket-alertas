import assert from "node:assert/strict";
import { externalIdFromUrl, runAlerts } from "../src/alerts.js";
import { memoryAlertStore } from "../src/alertStore.js";
import type { ListingRow } from "../src/types.js";

/** Verificación de la lógica anti-spam (sin red, sin base de datos): npm run verify:alerts */
const mk = (price: number, over: Partial<ListingRow> = {}): ListingRow => ({
  id: "r:p:12", rule_id: "rule-1", search_query: "MacBook Pro M1 Pro", max_price_usd: 700, title: "MacBook Pro With sticker marks (2021)",
  price_usd: price, condition: "Fair", cosmetic_note: "with sticker marks", chip: "M1 Pro", ram_gb: 16, storage_gb: 512, screen_inch: 14, scanned_at: "now",
  url: "https://www.backmarket.com/en-us/p/macbook-pro-x/f54d5cc2-f32c-443f-a003-a103edcc9a80?l=12", ...over,
});
const sent: number[] = [];
const ok = async (l: ListingRow) => void sent.push(l.price_usd);

assert.equal(externalIdFromUrl(mk(1).url), "f54d5cc2-f32c-443f-a003-a103edcc9a80:12");

let store = memoryAlertStore();
let r = await runAlerts({ listings: [mk(679)], store, send: ok });
assert.equal(r.sent, 1, "primera vez bajo el límite -> notifica (variante cosmética incluida)");
r = await runAlerts({ listings: [mk(679)], store, send: ok });
assert.equal(r.sent, 0, "mismo precio -> no repite");
r = await runAlerts({ listings: [mk(689)], store, send: ok });
assert.equal(r.sent, 0, "precio más alto que el último notificado -> no notifica");
r = await runAlerts({ listings: [mk(659)], store, send: ok });
assert.equal(r.sent, 1, "baja de precio -> notifica");
r = await runAlerts({ listings: [mk(720)], store, send: ok });
assert.equal(r.candidates, 0, "sobre el límite -> nunca");

store = memoryAlertStore();
r = await runAlerts({ listings: [mk(650)], store, send: async () => { throw new Error("Telegram respondió 400"); } });
assert.equal(r.failed, 1);
r = await runAlerts({ listings: [mk(650)], store, send: ok });
assert.equal(r.sent, 1, "un envío fallido NO consume el anti-spam: se reintenta");

store = memoryAlertStore();
r = await runAlerts({ listings: [mk(650, { rule_id: "rule-1" }), mk(650, { rule_id: "rule-2" })], store, send: ok });
assert.equal(r.sent, 2, "el anti-spam es por regla");

store = memoryAlertStore();
const many = Array.from({ length: 25 }, (_, i) => mk(600 + i, { url: `https://www.backmarket.com/en-us/p/x/${String(i).padStart(8, "0")}-0000-0000-0000-000000000000?l=12` }));
r = await runAlerts({ listings: many, store, send: ok, maxPerRun: 10 });
assert.deepEqual([r.sent, r.deferred], [10, 15], "tope por corrida");
console.log("verify-alerts: todas las comprobaciones pasaron ✔");
