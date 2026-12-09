import assert from "node:assert/strict";
import { externalIdFromUrl, runAlerts, type Digest } from "../src/alerts.js";
import { memoryAlertStore } from "../src/alertStore.js";
import { formatDigest } from "../src/telegram.js";
import type { ListingRow } from "../src/types.js";

/** Verificación de los resúmenes por regla + anti-spam (sin red, sin base de datos): npm run verify:alerts */
const uid = (i: number) => `${String(i).padStart(8, "0")}-0000-0000-0000-000000000000`;
const mk = (price: number, over: Partial<ListingRow> = {}): ListingRow => ({
  id: "r:p:12", rule_id: "rule-1", search_query: "MacBook Pro M1 Pro", max_price_usd: 700, title: "MacBook Pro With sticker marks (2021)",
  price_usd: price, condition: "Fair", cosmetic_note: "with sticker marks", chip: "M1 Pro", ram_gb: 16, storage_gb: 512, screen_inch: 14, scanned_at: "now",
  url: "https://www.backmarket.com/en-us/p/macbook-pro-x/f54d5cc2-f32c-443f-a003-a103edcc9a80?l=12", ...over,
});
const item = (i: number, price: number, rule = "rule-1") => mk(price, { rule_id: rule, url: `https://www.backmarket.com/en-us/p/x/${uid(i)}?l=12` });
const digests: Digest[] = [];
const ok = async (d: Digest) => void digests.push(d);

assert.equal(externalIdFromUrl(mk(1).url), "f54d5cc2-f32c-443f-a003-a103edcc9a80:12");

// 1) Primera vez: un solo resumen con TODO lo que cumple.
let store = memoryAlertStore();
let r = await runAlerts({ listings: [item(1, 650), item(2, 600), item(3, 720)], store, send: ok });
assert.equal(digests.length, 1, "un mensaje por regla");
assert.deepEqual(digests[0].entries.map((e) => e.listing.price_usd), [600, 650], "todo lo que cumple, del más barato al más caro (720 > límite queda fuera)");
assert.equal(r.sent, 2);

// 2) Todo igual a la hora siguiente -> silencio.
digests.length = 0;
r = await runAlerts({ listings: [item(1, 650), item(2, 600)], store, send: ok });
assert.equal(digests.length, 0, "sin novedades no se envía nada");
assert.equal(r.skippedAlreadyNotified, 2);

// 3) Aparece uno nuevo -> se reenvía el resumen COMPLETO (nuevo marcado, los viejos por contexto).
r = await runAlerts({ listings: [item(1, 650), item(2, 600), item(4, 690)], store, send: ok });
assert.equal(digests.length, 1);
assert.deepEqual(digests[0].entries.map((e) => [e.listing.price_usd, e.changed]), [[600, false], [650, false], [690, true]]);
assert.equal(r.sent, 1);

// 4) Baja de precio de uno existente -> reenvía; suba de precio -> silencio.
digests.length = 0;
await runAlerts({ listings: [item(1, 640), item(2, 600), item(4, 690)], store, send: ok });
assert.equal(digests.length, 1, "baja de precio notifica");
assert.equal(digests[0].entries.find((e) => e.listing.price_usd === 640)?.previousPriceUsd, 650);
digests.length = 0;
await runAlerts({ listings: [item(1, 660), item(2, 600), item(4, 690)], store, send: ok });
assert.equal(digests.length, 0, "precio más alto que el último notificado no notifica");

// 5) Un envío fallido NO consume el anti-spam.
store = memoryAlertStore();
r = await runAlerts({ listings: [item(1, 650)], store, send: async () => { throw new Error("Telegram respondió 400"); } });
assert.equal(r.failed, 1);
r = await runAlerts({ listings: [item(1, 650)], store, send: ok });
assert.equal(r.sent, 1, "se reintenta en la próxima pasada");

// 6) Un resumen por regla, cada uno independiente.
store = memoryAlertStore();
digests.length = 0;
r = await runAlerts({ listings: [item(1, 650, "rule-1"), item(1, 650, "rule-2"), item(2, 640, "rule-2")], store, send: ok });
assert.deepEqual(digests.map((d) => [d.ruleId, d.entries.length]), [["rule-1", 1], ["rule-2", 2]]);
digests.length = 0;
await runAlerts({ listings: [item(1, 650, "rule-1"), item(1, 650, "rule-2"), item(2, 640, "rule-2"), item(3, 600, "rule-2")], store, send: ok });
assert.deepEqual(digests.map((d) => d.ruleId), ["rule-2"], "solo la regla con novedades envía");

// 7) Formato: links, cosmética y partición en varios mensajes (<= 4096 caracteres cada uno).
const many = Array.from({ length: 60 }, (_, i) => item(i + 1, 600 + i));
const msgs = formatDigest({ ruleId: "rule-1", searchQuery: "MacBook Pro M1 Pro", maxPriceUsd: 700, entries: many.map((l) => ({ listing: l, externalId: l.url, previousPriceUsd: null, changed: true })) });
assert.ok(msgs.length > 1 && msgs.every((m) => m.length <= 4096), "se parte en varios mensajes");
assert.ok(msgs[0].includes("<a href=") && msgs[0].includes("Variante cosmética: with sticker marks"));
console.log(`verify-alerts: todas las comprobaciones pasaron ✔ (60 resultados -> ${msgs.length} mensajes)`);
