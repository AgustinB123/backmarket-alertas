import { chromium, type Page, type Response } from "playwright";
import { mkdir, writeFile } from "node:fs/promises";

const BASE = "https://www.backmarket.com";
const query = process.argv[2] ?? "MacBook Pro M1 Pro";
const DEBUG_DIR = "debug";
const MAX_PRODUCTS = 40; // tope de productos (uuid) a explorar vía pickers

interface Listing {
  title: string;
  priceUsd: number | null;
  condition: string | null;
  url: string;
  productId: string | null;
  source: "pickers" | "algolia" | "dom-family-tile";
  valid: boolean;
  invalidReason?: string;
}

const GRADE_CODES: Record<string, number> = { Fair: 12, Good: 11, Excellent: 10, Premium: 9 };
const parseUsd = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v.replace(/[^0-9.]/g, "")) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
};
const titleFromSlug = (slug: string) =>
  slug.split("-").map((w) => (/^\d/.test(w) || w.length <= 2 ? w.toUpperCase() : w[0].toUpperCase() + w.slice(1))).join(" ");

// La query debe aparecer en orden (como subsecuencia de palabras) dentro del slug.
const matchesQuery = (slug: string) => {
  const words = slug.toLowerCase().split("-");
  let i = 0;
  for (const t of query.toLowerCase().split(/\s+/)) {
    const j = words.indexOf(t, i);
    if (j === -1) return false;
    i = j + 1;
  }
  return true;
};

const validate = (l: Listing): Listing => {
  if (l.priceUsd == null) return { ...l, valid: false, invalidReason: "sin precio numérico" };
  if (!/^https:\/\/www\.backmarket\.com\/en-us\/p\/.+\/[0-9a-f-]{36}/.test(l.url) && l.source !== "dom-family-tile")
    return { ...l, valid: false, invalidReason: "URL de listing inválida" };
  if (l.source === "dom-family-tile") return { ...l, valid: false, invalidReason: "tarjeta de familia (precio 'desde'), no es un listing" };
  return { ...l, valid: true };
};

async function pickers(page: Page, productId: string, grade = 12) {
  return page.evaluate(
    async ({ id, grade }) => {
      const r = await fetch(
        `/product-page/products/${id}/pickers?cheapest_for_first_picker=true&grade=${grade}&premium_grade=true&show_out_of_stock_grade_aliases=true`,
        { headers: { accept: "application/json" } },
      );
      return r.ok ? await r.json() : { error: r.status };
    },
    { id: productId, grade },
  );
}

async function main() {
  await mkdir(DEBUG_DIR, { recursive: true });
  // CHROME_PROFILE_DIR permite que un runner (CI) conserve el perfil fuera del workspace; por defecto debug/chrome-profile.
  const context = await chromium.launchPersistentContext(process.env.CHROME_PROFILE_DIR || `${DEBUG_DIR}/chrome-profile`, {
    channel: "chrome",
    headless: false,
    viewport: { width: 1366, height: 850 },
    locale: "en-US",
    args: ["--disable-blink-features=AutomationControlled"],
  });
  const page = context.pages()[0] ?? (await context.newPage());

  const netLog: { url: string; status: number; size: number; body: unknown }[] = [];
  const algoliaHits: any[] = [];
  const statuses: { url: string; status: number }[] = [];
  page.on("response", async (res: Response) => {
    const url = res.url();
    if (res.request().resourceType() === "document") statuses.push({ url, status: res.status() });
    if (!(res.headers()["content-type"] ?? "").includes("json")) return;
    // Solo APIs relevantes: búsqueda (Algolia) y product-page. Se descartan reviews, trackers, banners.
    if (!/search\.backmarket\.com|\/product-page\/products\//.test(url)) return;
    try {
      const body = await res.json();
      netLog.push({ url, status: res.status(), size: JSON.stringify(body).length, body });
      if (url.includes("search.backmarket.com"))
        for (const r of (body as any).results ?? []) if (/backbox_model/.test(r.index)) algoliaHits.push(...(r.hits ?? []));
    } catch {}
  });

  const searchUrl = `${BASE}/en-us/search?q=${encodeURIComponent(query)}`;
  let mainStatus: number | null = null;
  // Cloudflare Turnstile redirige a /testchallengepage y, si el navegador es aceptado, vuelve solo a la página pedida.
  // El tiempo que tarda varía (en una Mac a veces >15 s; en un runner de datacenter más), así que la espera es configurable.
  const CHALLENGE_WAIT_MS = Number(process.env.CHALLENGE_WAIT_MS ?? 15000);
  const onChallenge = () => page.url().includes("/testchallengepage");
  let hadChallenge = false;
  const leftChallenge = async (label: string) => {
    if (!onChallenge()) return;
    hadChallenge = true;
    const t0 = Date.now();
    await page.waitForURL((u) => !u.pathname.includes("/testchallengepage"), { timeout: CHALLENGE_WAIT_MS }).catch(() => {});
    console.error(`[challenge:${label}] ${onChallenge() ? "NO se resolvió" : "resuelto"} tras ${Date.now() - t0} ms (límite ${CHALLENGE_WAIT_MS} ms)`);
  };
  const humanPause = (min = 2000, spread = 2500) => page.waitForTimeout(min + Math.random() * spread);
  try {
    const home = await page.goto(`${BASE}/en-us`, { waitUntil: "domcontentloaded", timeout: 45000 });
    console.error(`[home] HTTP ${home?.status()}`);
    await leftChallenge("home");
    if (onChallenge()) {
      // Un reintento: recargar la home. A veces Turnstile queda colgado y una recarga lo destraba (sin clics automáticos).
      console.error("[home] challenge persistente: recargando una vez");
      await page.goto(`${BASE}/en-us`, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
      await leftChallenge("home-recarga");
    }
    if (onChallenge()) throw new Error(`Sigue en /testchallengepage tras 2 intentos de ${CHALLENGE_WAIT_MS} ms`);
    await humanPause();
    await page.getByRole("button", { name: /accept|agree|allow all/i }).first().click({ timeout: 3000 }).catch(() => {});
    let res = await page.goto(searchUrl, { waitUntil: "domcontentloaded", timeout: 45000 });
    console.error(`[search] respuesta inicial HTTP ${res?.status()}`);
    await leftChallenge("search");
    if (onChallenge()) {
      // Un reintento: volver a la home (la cookie de Cloudflare ya pudo emitirse) y repetir la búsqueda.
      console.error("[search] challenge persistente: reintentando una vez desde la home");
      await page.goto(`${BASE}/en-us`, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
      await leftChallenge("home-reintento");
      await humanPause(3000, 3000);
      res = await page.goto(searchUrl, { waitUntil: "domcontentloaded", timeout: 45000 });
      console.error(`[search-reintento] respuesta inicial HTTP ${res?.status()}`);
      await leftChallenge("search-reintento");
    }
    // El 403 inicial puede ser la página del challenge ya superado: el estado real es el de la página final.
    mainStatus = onChallenge() ? 403 : hadChallenge ? 200 : (res?.status() ?? null);
    console.error(`[search] HTTP ${mainStatus} ${page.url()}`);
    await page.waitForLoadState("networkidle", { timeout: 20000 }).catch(() => {});
    await page.waitForTimeout(2000);
  } catch (e) {
    console.error("[error] navegación:", (e as Error).message);
  }

  const all: Listing[] = [];

  // 1) Semillas: hits de Algolia (cada hit = un producto/uuid con su mejor precio).
  const seeds = new Map<string, { slug: string; title: string }>();
  for (const h of algoliaHits) {
    const p = h.link_grade_v2?.params;
    if (!p?.uuid) continue;
    all.push(
      validate({
        title: h.title,
        priceUsd: parseUsd(h.price),
        condition: h.backbox_grade_label ?? null,
        url: String(h.link_grade_v2.href).split("?")[0] + `?l=${h.backbox_grade_value}`,
        productId: p.uuid,
        source: "algolia",
        valid: true,
      }),
    );
    if (matchesQuery(p.slugV2)) seeds.set(p.uuid, { slug: p.slugV2, title: h.title });
  }

  // Si la búsqueda llegó renderizada en el servidor (Nuxt SSR) no hay consulta a Algolia: los resultados vienen en el HTML.
  // Cada tarjeta enlaza a /p/{slug}/{uuid}; ese uuid es un producto válido para /pickers, así que se usa como semilla.
  let seedsFrom = "algolia";
  if (seeds.size === 0 && mainStatus === 200) {
    const links: string[] = await page
      .evaluate(() => [...document.querySelectorAll<HTMLAnchorElement>('a[href*="/p/"]')].map((a) => a.getAttribute("href") ?? ""))
      .catch(() => []);
    for (const href of links) {
      const m = href.match(/\/p\/([^/?]+)\/([0-9a-f-]{36})/);
      if (m && matchesQuery(m[1]) && !seeds.has(m[2])) seeds.set(m[2], { slug: m[1], title: titleFromSlug(m[1]) });
    }
    seedsFrom = "html-ssr";
  }

  // Diagnóstico siempre visible en el log del worker: distingue "sin consulta a Algolia" de "consulta sin resultados".
  console.error(
    `[diag] url=${page.url()} título="${(await page.title().catch(() => "")).slice(0, 60)}" json_capturados=${netLog.length} algolia_hits=${algoliaHits.length} semillas=${seeds.size} (${seedsFrom}) ` +
      `algolia_respuestas=${netLog.filter((n) => n.url.includes("search.backmarket.com")).length}`,
  );

  // 2) BFS por /pickers: por producto, todas las condiciones con precio; y variantes vecinas (RAM, SSD, chip, color, pantalla).
  const queue = [...seeds.keys()];
  const seen = new Set<string>();
  while (queue.length && seen.size < MAX_PRODUCTS && mainStatus === 200) {
    const id = queue.shift()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const data = await pickers(page, id);
    if (data.error || !data.pickerGroups) {
      console.error(`[pickers] ${id} -> ${data.error ?? "sin pickerGroups"}`);
      continue;
    }
    const groups: any[] = data.pickerGroups;
    const grades = groups.find((g) => g.id === "grades")?.items ?? [];
    const self = groups.flatMap((g) => g.items).find((i) => i.productId === id && i.slug);
    const slug: string | undefined = self?.slug;
    if (!slug) continue;
    const title = seeds.get(id)?.title ?? titleFromSlug(slug);
    for (const g of grades) {
      if (!g.available || !g.acquirable) continue;
      const code = g.parameters?.grade?.value ?? GRADE_CODES[g.label];
      all.push(
        validate({
          title,
          priceUsd: parseUsd(g.price?.amount),
          condition: g.label ?? null,
          url: `${BASE}/en-us/p/${slug}/${id}?l=${code}`,
          productId: id,
          source: "pickers",
          valid: true,
        }),
      );
    }
    for (const g of groups.filter((g) => g.id !== "grades"))
      for (const it of g.items)
        if (it.productId && it.available && it.slug && matchesQuery(it.slug) && !seen.has(it.productId)) queue.push(it.productId);
  }

  // 3) Fallback DOM (tarjetas de familia) solo si no hubo nada de Algolia.
  if (all.length === 0) {
    // Si la página navega justo ahora (p. ej. el challenge de Cloudflare recargándose), page.evaluate lanza
    // "Execution context was destroyed": se trata como "sin tarjetas" para que la pasada termine con diagnóstico en vez de romperse.
    const tiles: { title: string; price: number; url: string }[] = await page.evaluate(() => {
      const seenU = new Set<string>();
      const out: any[] = [];
      document.querySelectorAll<HTMLAnchorElement>('a[href*="/p/"]').forEach((a) => {
        const href = a.href.split("?")[0];
        const m = a.closest("div")?.parentElement?.innerText.match(/\$\s?([\d,]+(?:\.\d{2})?)/);
        if (seenU.has(href) || !m) return;
        seenU.add(href);
        out.push({ title: a.getAttribute("aria-label") || a.innerText.split("\n")[0], price: Number(m[1].replace(/,/g, "")), url: href });
      });
      return out;
    }).catch((e) => {
      console.error(`[dom] no se pudo leer la página: ${(e as Error).message.split("\n")[0]}`);
      return [];
    });
    for (const t of tiles)
      all.push(validate({ title: t.title, priceUsd: t.price, condition: null, url: t.url, productId: null, source: "dom-family-tile", valid: true }));
  }

  // Dedup por URL (conserva el de pickers sobre el de algolia).
  const byUrl = new Map<string, Listing>();
  for (const l of all) {
    const key = l.url.split("?")[0] + "|" + (l.condition ?? "");
    const prev = byUrl.get(key);
    if (!prev || (prev.source !== "pickers" && l.source === "pickers")) byUrl.set(key, l);
  }
  const results = [...byUrl.values()];
  const listings = results.filter((l) => l.valid).sort((a, b) => a.priceUsd! - b.priceUsd!);
  const discarded = results.filter((l) => !l.valid);

  const html = await page.content().catch(() => "");
  const blockedSignals = [
    mainStatus === 403 && "HTTP 403",
    /datadome/i.test(html) && "DataDome",
    page.url().includes("/testchallengepage") && "Cloudflare challenge",
  ].filter(Boolean) as string[];
  if (blockedSignals.length || listings.length === 0) {
    // El HTML se guarda primero; la captura es solo evidencia y no debe tumbar la pasada (p. ej. "waiting for fonts to load").
    await writeFile(`${DEBUG_DIR}/blocked.html`, html);
    await page
      .screenshot({ path: `${DEBUG_DIR}/blocked.png`, timeout: 8000 })
      .catch((e) => console.error(`[debug] no se pudo guardar blocked.png: ${(e as Error).message.split("\n")[0]}`));
    console.error(`[bloqueo?] señales=${blockedSignals.join(",") || "ninguna"} listings=${listings.length} HTTP=${mainStatus}`);
  }

  await writeFile(`${DEBUG_DIR}/network-json.json`, JSON.stringify(netLog, null, 2));
  const output = {
    query,
    searchUrl,
    httpStatus: mainStatus,
    blocked: blockedSignals.length > 0,
    blockedSignals,
    diagnostics: { networkJsonSaved: netLog.length, algoliaHits: algoliaHits.length, seedProducts: seeds.size, productsExplored: seen.size, documentStatuses: statuses.slice(0, 8) },
    totalListings: listings.length,
    totalDiscarded: discarded.length,
    listings,
    discarded,
  };
  await writeFile(`${DEBUG_DIR}/poc-results.json`, JSON.stringify(output, null, 2));
  const slim = (l: Listing) => ({ title: l.title, priceUsd: l.priceUsd, condition: l.condition, url: l.url });
  console.log(JSON.stringify({ ...output, listings: listings.slice(0, 12).map(slim), discarded: discarded.slice(0, 5) }, null, 2));
  console.error(`[final] URL=${page.url()} status=${mainStatus}`);
  await context.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
