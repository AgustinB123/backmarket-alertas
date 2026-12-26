import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { discover, familyFilterFor, type FetchResult, type PickersPayload, type Seed } from "../src/discovery.js";
import { parseCosmeticNote } from "../src/normalizer.js";

/**
 * Verificación OFFLINE del recorrido de variantes (src/discovery.ts): reproduce /pickers con las capturas de debug/
 * (sin red, sin Chrome, sin Neon, sin Telegram).  npm run verify:discovery
 *  - debug/measure-net.json: grafo COMPLETO del 9/12 (51 productos; el tope de 40 dejaba afuera 9 de 32 GB).
 *  - debug/network-json.json: corrida con tope del 24/12 (40 explorados; 661fa903, 32 GB a $765, quedaba sin revisar).
 */
type Net = { url: string; status: number; body: unknown }[];
const QUERY = "MacBook Pro M1 Pro";
const family = familyFilterFor(QUERY);

function load(file: string) {
  const net = JSON.parse(readFileSync(file, "utf8")) as Net;
  const byId = new Map<string, PickersPayload>();
  const seeds: Seed[] = [];
  for (const n of net) {
    const m = n.url.match(/\/product-page\/products\/([0-9a-f-]{36})\/pickers/);
    if (m && n.status === 200) byId.set(m[1], n.body as PickersPayload);
    if (n.url.includes("search.backmarket.com"))
      for (const r of (n.body as { results?: { index: string; hits?: any[] }[] }).results ?? [])
        if (/backbox_model/.test(r.index))
          for (const h of r.hits ?? []) {
            const p = h.link_grade_v2?.params;
            if (p?.uuid && family(p.slugV2)) seeds.push({ id: p.uuid, slug: p.slugV2, title: h.title, source: "algolia", cosmeticNote: parseCosmeticNote(h.title) ?? parseCosmeticNote(h.title_model ?? "") });
          }
  }
  const requested: string[] = [];
  const fetchPickers = async (id: string): Promise<FetchResult> => {
    requested.push(id);
    const data = byId.get(id);
    return data ? { ok: true, data } : { ok: false, status: 404 }; // no capturado = desconocido en esa fecha
  };
  return { byId, seeds, fetchPickers, requested };
}

/** RAM real de un producto según su propia respuesta (label `selected` del grupo memory). */
const ramOf = (body: PickersPayload | undefined) =>
  Number(body?.pickerGroups?.find((g) => g.id === "memory")?.items?.find((i) => i.selected)?.label?.match(/\d+/)?.[0] ?? NaN);

// ---------- 9/12: grafo completo ----------
if (existsSync("debug/measure-net.json")) {
  const d = load("debug/measure-net.json");
  assert.equal(d.seeds.length, 2, "2 semillas M1 Pro de Algolia (normal + sticker)");
  const r = await discover({ seeds: d.seeds, fetchPickers: d.fetchPickers, familyFilter: family, maxProducts: 150 });
  const explored = new Set(r.explored.map((e) => e.id));
  const all32 = [...d.byId].filter(([, b]) => ramOf(b) === 32).map(([id]) => id);
  assert.equal(r.truncated, false, "con el seguro de 150 no se trunca");
  assert.ok([...d.byId.keys()].every((id) => explored.has(id)), "se exploran los 51 productos capturados");
  assert.ok(all32.length >= 25 && all32.every((id) => explored.has(id)), "todos los de 32 GB se exploran");
  // Ningún listing con la oferta de OTRO producto: el precio debe ser el del grado propio del producto de la URL.
  for (const l of r.listings) {
    const body = d.byId.get(l.productId)!;
    const own = body.pickerGroups!.find((g) => g.id === "grades")!.items!.find((g) => g.label === l.condition)!;
    assert.ok(!own.productId || own.productId === l.productId, `oferta ajena en ${l.url}`);
    assert.equal(l.pickerSpecs.memory != null, true);
  }
  const sticker = r.listings.filter((l) => /-standard-display\//.test(l.url));
  assert.ok(sticker.length > 0 && sticker.every((l) => l.cosmeticNote === "with sticker marks"), "la familia sticker hereda la nota cosmética");
  assert.ok(r.listings.some((l) => l.productId.startsWith("aede0da5") && l.priceUsd === 769), "32 GB sticker a $769");
  console.log(`9/12 completo: ${r.explored.length} explorados, ${r.listings.length} listings, alias redirigidos ${r.stats.aliasRedirected}, sticker ${sticker.length} con nota`);

  // Con un tope bajo (40), la prioridad por precio no pierde ningún producto de ≤ $1000 (FIFO perdía 5).
  const d40 = load("debug/measure-net.json");
  const r40 = await discover({ seeds: d40.seeds, fetchPickers: d40.fetchPickers, familyFilter: family, maxProducts: 40 });
  const exp40 = new Set(r40.explored.map((e) => e.id));
  const fairOf = (b: PickersPayload) => Number(b.pickerGroups!.find((g) => g.id === "grades")!.items!.find((g) => g.label === "Fair" && g.available)?.price?.amount ?? Infinity);
  const cheap = [...d.byId].filter(([, b]) => fairOf(b) <= 1000).map(([id]) => id);
  const lost = cheap.filter((id) => !exp40.has(id));
  assert.equal(r40.truncated, "cap");
  assert.ok(r40.frontier.length > 0, "la frontera sin revisar se informa");
  assert.deepEqual(lost, [], `prioridad por precio con tope 40 no pierde baratos: ${lost.join(",")}`);
  console.log(`9/12 tope 40: truncado=${r40.truncated}, frontera=${r40.frontier.length} (desde $${r40.frontier[0]?.edgePriceUsd}), 0 de ${cheap.length} productos ≤ $1000 perdidos`);
} else console.log("(sin debug/measure-net.json: se omite la prueba del 9/12)");

// ---------- 24/12: corrida truncada ----------
if (existsSync("debug/network-json.json")) {
  const d = load("debug/network-json.json");
  const r = await discover({ seeds: d.seeds, fetchPickers: d.fetchPickers, familyFilter: family, maxProducts: 150, priorityRamGb: [32] });
  const target = "661fa903-61af-4854-90bb-dcb5f0920bcf";
  const pos = d.requested.indexOf(target);
  if (!d.byId.has(target)) {
    // En la captura del 24/12 ese producto nunca se pidió: con la cola nueva se pide (y figura como no capturado = 404 offline).
    assert.ok(pos >= 0, "661fa903 (32 GB, $765) ahora se pide en vez de quedar en la cola");
    console.log(`24/12: 661fa903 se pide en la posición #${pos + 1} de ${d.requested.length} (antes: nunca); errores offline=${JSON.stringify(r.stats.errors)} (productos no capturados ese día)`);
  }
  const misattributed = r.listings.filter((l) => {
    const own = d.byId.get(l.productId)!.pickerGroups!.find((g) => g.id === "grades")!.items!.find((g) => g.label === l.condition)!;
    return own.productId && own.productId !== l.productId;
  });
  assert.equal(misattributed.length, 0, "sin ofertas atribuidas al producto equivocado");
  console.log(`24/12: alias redirigidos ${r.stats.aliasRedirected} (antes se registraban con la URL equivocada)`);
} else console.log("(sin debug/network-json.json: se omite la prueba del 24/12)");

// ---------- Filtro de familia ----------
const sticker32 = "macbook-pro-16-space-gray-2021-512-ssd-m1-pro-10-core-16-core-gpu-32-standard-display";
assert.ok(familyFilterFor("MacBook Pro M1 Pro 32GB")(sticker32), "los tokens de specs no filtran la familia sticker");
assert.ok(familyFilterFor("MacBook Pro M1 Pro 16-inch 32GB RAM")(sticker32));
assert.ok(!family("macbook-pro-2021-14-inch-m1-max-10-core-and-24-core-gpu-32gb-ram-ssd-1000gb"), "M1 Max queda afuera");
assert.ok(!family("macbook-pro-2020-13-inch-m1-8-core-and-8-core-gpu-16gb-ram-ssd-512gb"), "M1 de 13\" queda afuera");
console.log("verify-discovery: todas las comprobaciones pasaron ✔");
