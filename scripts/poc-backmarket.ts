import { chromium, type BrowserContext, type Page, type Response } from "playwright";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  discover, familyFilterFor, parseUsd, titleFromSlug, type DiscoveryResult, type FetchResult, type Seed, type SeedSource,
} from "../src/discovery.js";
import { parseCosmeticNote, ramFromSlug } from "../src/normalizer.js";
import type { PocOutcome } from "../src/types.js";

/**
 * PoC / worker de scraping de Back Market (en-us) para UNA búsqueda.
 *   npx tsx scripts/poc-backmarket.ts "MacBook Pro M1 Pro"
 * Acceso: Chrome real (channel "chrome"), visible, perfil persistente (CHROME_PROFILE_DIR). Fuentes: semillas de Algolia + HTML
 * de la búsqueda (+ productos ya conocidos, POC_SEED_FILE) y recorrido de variantes por /pickers (src/discovery.ts).
 * Siempre escribe un resultado (POC_OUT, por defecto debug/poc-results.json) con `outcome` y diagnósticos, aun si falla.
 *
 * Variables (todas opcionales):
 *   POC_MAX_PRODUCTS=150      seguro anti-bucle del recorrido (el grafo M1 Pro tiene ~60 productos)
 *   POC_DEADLINE_MS=480000    tiempo total; al vencer, corta el recorrido y guarda lo parcial (truncated: "deadline")
 *   CHALLENGE_WAIT_MS=15000   espera por cada challenge de Cloudflare; CHALLENGE_BUDGET_MS=240000 tope total de esas esperas
 *   POC_EXTRA_QUERIES="a|b"   búsquedas EXTRA solo para sembrar (máx. 2; apagado por defecto: cada una es otra navegación)
 *   POC_MAX_SEARCH_PAGES=2    páginas de resultados a leer como máximo, solo si la búsqueda muestra paginación
 *   POC_PRIORITY_RAM=32       RAM (GB, separadas por coma) a explorar primero
 *   POC_SEED_FILE, POC_BASELINE_LISTINGS, POC_RUN_ID, POC_NET_OUT: los pasa server/scan.ts.
 */
const BASE = "https://www.backmarket.com";
const query = process.argv[2] ?? "MacBook Pro M1 Pro";
const DEBUG_DIR = "debug";
const env = process.env;
const posInt = (v: string | undefined, def: number) => (v && Number.isFinite(Number(v)) && Number(v) > 0 ? Math.floor(Number(v)) : def);
const OUT = env.POC_OUT || `${DEBUG_DIR}/poc-results.json`;
const NET_OUT = env.POC_NET_OUT || `${DEBUG_DIR}/network-json.json`;
const MAX_PRODUCTS = posInt(env.POC_MAX_PRODUCTS, 150);
const DEADLINE_MS = posInt(env.POC_DEADLINE_MS, 8 * 60_000);
const CHALLENGE_WAIT_MS = posInt(env.CHALLENGE_WAIT_MS, 15_000);
const CHALLENGE_BUDGET_MS = posInt(env.CHALLENGE_BUDGET_MS, 4 * 60_000);
const MAX_SEARCH_PAGES = Math.min(posInt(env.POC_MAX_SEARCH_PAGES, 2), 5);
const EXTRA_QUERIES = (env.POC_EXTRA_QUERIES ?? "").split("|").map((q) => q.trim()).filter((q) => q && q !== query).slice(0, 2);
const PRIORITY_RAM = (env.POC_PRIORITY_RAM ?? "").split(",").map(Number).filter((n) => Number.isFinite(n) && n > 0);
const BASELINE = Number(env.POC_BASELINE_LISTINGS) || null;
const t0 = Date.now();
const deadlineAt = t0 + DEADLINE_MS;
const family = familyFilterFor(query);

interface Listing {
  title: string;
  priceUsd: number | null;
  condition: string | null;
  url: string;
  productId: string | null;
  source: "pickers" | "algolia" | "dom-family-tile";
  valid: boolean;
  invalidReason?: string;
  pickerSpecs?: Record<string, string>;
  cosmeticNote?: string | null;
}

const validate = (l: Listing): Listing => {
  if (l.priceUsd == null) return { ...l, valid: false, invalidReason: "sin precio numérico" };
  if (l.source === "dom-family-tile") return { ...l, valid: false, invalidReason: "tarjeta de familia (precio 'desde'), no es un listing" };
  if (!/^https:\/\/www\.backmarket\.com\/en-us\/p\/.+\/[0-9a-f-]{36}/.test(l.url)) return { ...l, valid: false, invalidReason: "URL de listing inválida" };
  return { ...l, valid: true };
};

const firstLine = (e: unknown) => String((e as Error)?.message ?? e).split("\n")[0].slice(0, 300);

/** Clasifica un error de Playwright/red para que el aviso diga qué pasó y qué hacer. */
function classify(msg: string, phase: string): PocOutcome {
  if (/ProcessSingleton|already in use|existing browser session|user data directory is already/i.test(msg)) return "profile-locked";
  if (phase === "launch") return "launch-failed";
  if (/testchallengepage|challenge/i.test(msg)) return "blocked";
  if (/net::ERR_|ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|Failed to fetch|NetworkError/i.test(msg)) return "network-error";
  if (/Timeout \d+ms exceeded/i.test(msg)) return "network-error";
  return "crash";
}

// ---- estado de la corrida (se escribe SIEMPRE en finally) ----
let phase = "launch";
let fatal: { outcome: PocOutcome; error: string } | null = null;
let abortReason: string | null = null;
let context: BrowserContext | null = null;
let page: Page | null = null;
const netLog: { url: string; status: number; size: number; body: unknown }[] = [];
const pendingParses: Promise<void>[] = [];
const algoliaHits: { hit: any; tag: SeedSource }[] = [];
let algoliaResponses = 0;
let algoliaNbHits: number | null = null;
const statuses: { url: string; status: number }[] = [];
const challenges: { where: string; resolved: boolean; ms: number }[] = [];
const navigationErrors: string[] = [];
let challengeSpent = 0;
let hitTag: SeedSource = "algolia";
const ssrSeeds = new Map<string, string>(); // uuid -> slug (anclas /p/{slug}/{uuid} del HTML)
const search = { status: null as number | null, statusSource: "none" as "document" | "inferred" | "none", finalUrl: "", pagesVisited: 0, paginationDetected: false };
const extra: { query: string; ok: boolean; seedsAdded: number; error?: string }[] = [];
let discovery: DiscoveryResult | null = null;
const timings: Record<string, number> = {};
const mark = (k: string) => (timings[k] = Date.now() - t0);

process.on("SIGTERM", () => (abortReason ??= "sigterm"));
process.on("SIGINT", () => (abortReason ??= "sigint"));

const searchUrlFor = (q: string) => `${BASE}/en-us/search?q=${encodeURIComponent(q)}`;
const searchUrl = searchUrlFor(query);
const onChallenge = (p: Page) => p.url().includes("/testchallengepage") || p.url().includes("__cf_chl_");
const looksLikeChallenge = async (p: Page) => onChallenge(p) || /^(just a moment|attention required|un momento)/i.test((await p.title().catch(() => "")).trim());

/** Espera a que Cloudflare devuelva la página pedida, dentro de un presupuesto TOTAL de esperas (no 5 × CHALLENGE_WAIT_MS). */
async function leftChallenge(p: Page, where: string, cap = CHALLENGE_WAIT_MS) {
  if (!(await looksLikeChallenge(p))) return;
  const wait = Math.max(0, Math.min(cap, CHALLENGE_BUDGET_MS - challengeSpent));
  const s = Date.now();
  if (wait > 0) {
    // Sondeo cada 1 s: sirve tanto si redirige a /testchallengepage como si sirve el challenge en la misma URL ("Just a moment...").
    while (Date.now() - s < wait && (await looksLikeChallenge(p))) await p.waitForTimeout(1000).catch(() => {});
  }
  const ms = Date.now() - s;
  challengeSpent += ms;
  const resolved = !(await looksLikeChallenge(p));
  challenges.push({ where, resolved, ms });
  console.error(`[challenge:${where}] ${resolved ? "resuelto" : "NO se resolvió"} tras ${ms} ms (límite ${wait} ms; usado ${challengeSpent}/${CHALLENGE_BUDGET_MS} ms)`);
}

const humanPause = (p: Page, min = 2000, spread = 2500) => p.waitForTimeout(min + Math.random() * spread).catch(() => {});

async function collectSsrAnchors(p: Page) {
  const links: string[] = await p
    .evaluate(() => [...document.querySelectorAll<HTMLAnchorElement>('a[href*="/p/"]')].map((a) => a.getAttribute("href") ?? ""))
    .catch(() => []);
  for (const href of links) {
    const m = href.match(/\/p\/([^/?]+)\/([0-9a-f-]{36})/);
    if (m && family(m[1]) && !ssrSeeds.has(m[2])) ssrSeeds.set(m[2], m[1]);
  }
}

/** Espera a que llegue y se procese la respuesta de Algolia (antes se leía a los 2 s y a veces llegaba tarde: semillas del HTML). */
let algoliaSeen = 0; // respuestas de Algolia recibidas (se cuenta al llegar, antes de parsear el cuerpo)
let algoliaSeenAtNav = 0;
async function settleAlgolia(p: Page, timeout: number) {
  if (algoliaSeen === algoliaSeenAtNav)
    await p.waitForResponse((r) => r.url().includes("search.backmarket.com"), { timeout }).catch(() => null);
  await p.waitForTimeout(500).catch(() => {});
  await Promise.allSettled(pendingParses);
}

async function gotoSearch(p: Page, url: string, where: string) {
  algoliaSeenAtNav = algoliaSeen;
  const res = await p.goto(url, { waitUntil: "domcontentloaded", timeout: 45_000 });
  console.error(`[${where}] respuesta inicial HTTP ${res?.status()}`);
  await leftChallenge(p, where);
  return res;
}

async function navigate(p: Page) {
  phase = "home";
  const home = await p.goto(`${BASE}/en-us`, { waitUntil: "domcontentloaded", timeout: 45_000 });
  console.error(`[home] HTTP ${home?.status()}`);
  await leftChallenge(p, "home");
  if (await looksLikeChallenge(p)) {
    // Un reintento: recargar la home. A veces Turnstile queda colgado y una recarga lo destraba (sin clics automáticos).
    console.error("[home] challenge persistente: recargando una vez");
    await p.goto(`${BASE}/en-us`, { waitUntil: "domcontentloaded", timeout: 45_000 }).catch((e) => navigationErrors.push(`home-recarga: ${firstLine(e)}`));
    await leftChallenge(p, "home-recarga");
  }
  if (await looksLikeChallenge(p)) throw new Error(`Sigue en el challenge de Cloudflare (/testchallengepage) tras 2 intentos en la home`);
  mark("home");
  await humanPause(p);
  await p.getByRole("button", { name: /accept|agree|allow all/i }).first().click({ timeout: 3000 }).catch(() => {});

  phase = "search";
  await gotoSearch(p, searchUrl, "search");
  if (await looksLikeChallenge(p)) {
    console.error("[search] challenge persistente: reintentando una vez desde la home");
    await p.goto(`${BASE}/en-us`, { waitUntil: "domcontentloaded", timeout: 45_000 }).catch((e) => navigationErrors.push(`home-reintento: ${firstLine(e)}`));
    await leftChallenge(p, "home-reintento");
    await humanPause(p, 3000, 3000);
    await gotoSearch(p, searchUrl, "search-reintento");
  }
  if (await looksLikeChallenge(p)) return;
  await p.waitForLoadState("networkidle", { timeout: 20_000 }).catch(() => {});
  await settleAlgolia(p, 10_000);
  await collectSsrAnchors(p);
  search.pagesVisited = 1;
  mark("search");

  // Paginación acotada: solo si la página muestra un paginador de resultados; se siguen sus propios enlaces (no se inventa el parámetro).
  const pageLinks: string[] = await p
    .evaluate(() =>
      [...document.querySelectorAll<HTMLAnchorElement>('nav[aria-label*="agination" i] a[href], [data-test*="pagination" i] a[href]')].map((a) => a.href),
    )
    .catch(() => []);
  const nextPages = [...new Set(pageLinks.filter((h) => h.includes("/en-us/search") && h !== p.url()))].slice(0, MAX_SEARCH_PAGES - 1);
  search.paginationDetected = pageLinks.length > 0;
  for (const href of nextPages) {
    if (Date.now() > deadlineAt - 60_000 || abortReason) break;
    await humanPause(p, 1500, 2000);
    try {
      await gotoSearch(p, href, `search-p${search.pagesVisited + 1}`);
      if (await looksLikeChallenge(p)) break;
      await p.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => {});
      await settleAlgolia(p, 5_000);
      await collectSsrAnchors(p);
      search.pagesVisited++;
    } catch (e) {
      navigationErrors.push(`paginación: ${firstLine(e)}`);
      break;
    }
  }

  // Búsquedas extra (opt-in) SOLO para conseguir semillas; nunca filtran el recorrido. Si aparece un challenge se dejan de hacer.
  for (const q of EXTRA_QUERIES) {
    if (Date.now() > deadlineAt - 90_000 || abortReason) break;
    const beforeHits = algoliaHits.length;
    const beforeSsr = ssrSeeds.size;
    hitTag = "extra-query";
    await humanPause(p, 3000, 3000);
    try {
      await gotoSearch(p, searchUrlFor(q), "search-extra");
      if (await looksLikeChallenge(p)) {
        extra.push({ query: q, ok: false, seedsAdded: 0, error: "challenge" });
        break;
      }
      await p.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => {});
      await settleAlgolia(p, 8_000);
      await collectSsrAnchors(p);
      extra.push({ query: q, ok: true, seedsAdded: algoliaHits.length - beforeHits + ssrSeeds.size - beforeSsr });
    } catch (e) {
      extra.push({ query: q, ok: false, seedsAdded: 0, error: firstLine(e) });
      break;
    } finally {
      hitTag = "algolia";
    }
  }
  if (await looksLikeChallenge(p)) {
    // La página 1 ya dio semillas y una página siguiente (paginación o búsqueda extra) cayó en un challenge: volver a una página normal para que los fetch de /pickers salgan desde el sitio y no desde el challenge.
    await p.goto(searchUrl, { waitUntil: "domcontentloaded", timeout: 45_000 }).catch((e) => navigationErrors.push(`volver: ${firstLine(e)}`));
    await leftChallenge(p, "volver", 20_000);
  }
}

async function loadKnownSeeds(): Promise<Seed[]> {
  if (!env.POC_SEED_FILE) return [];
  try {
    const arr = JSON.parse(await readFile(env.POC_SEED_FILE, "utf8")) as { id: string; slug?: string; cosmeticNote?: string | null }[];
    return arr.filter((s) => /^[0-9a-f-]{36}$/.test(s.id) && (!s.slug || family(s.slug))).slice(0, 200).map((s) => ({ ...s, source: "known" as const }));
  } catch (e) {
    console.error(`[semillas] no se pudo leer POC_SEED_FILE: ${firstLine(e)}`);
    return [];
  }
}

/** /pickers desde la página (mismo request que hace la web), con timeout, un reintento y pausa humana entre pedidos. */
function makeFetcher(p: Page) {
  let first = true;
  const once = async (id: string): Promise<FetchResult> => {
    try {
      const r = await p.evaluate(
        async ({ id }) => {
          try {
            const res = await fetch(
              `/product-page/products/${id}/pickers?cheapest_for_first_picker=true&grade=12&premium_grade=true&show_out_of_stock_grade_aliases=true`,
              { headers: { accept: "application/json" }, signal: AbortSignal.timeout(15_000) },
            );
            if (!res.ok) return { ok: false as const, status: res.status };
            const ct = res.headers.get("content-type") ?? "";
            if (!ct.includes("json")) return { ok: false as const, status: res.status, message: `no-json (${ct.slice(0, 40)})` };
            return { ok: true as const, data: await res.json() };
          } catch (e) {
            const name = (e as Error).name;
            return { ok: false as const, status: name === "TimeoutError" || name === "AbortError" ? ("timeout" as const) : ("exception" as const), message: String((e as Error).message).slice(0, 200) };
          }
        },
        { id },
      );
      return r as FetchResult;
    } catch (e) {
      // "Execution context was destroyed" (la página navegó, p. ej. un challenge): esperar a que cargue y reintentar una vez.
      await p.waitForLoadState("domcontentloaded", { timeout: 15_000 }).catch(() => {});
      return { ok: false, status: "exception", message: firstLine(e) };
    }
  };
  return async (id: string): Promise<FetchResult> => {
    if (!first) await p.waitForTimeout(200 + Math.random() * 300).catch(() => {});
    first = false;
    let r = await once(id);
    if (!r.ok && (r.status === "exception" || r.status === "timeout" || r.status === 429 || (typeof r.status === "number" && r.status >= 500))) {
      if (await looksLikeChallenge(p)) await leftChallenge(p, "pickers", 30_000);
      await p.waitForTimeout(1500).catch(() => {});
      r = await once(id);
    }
    if (!r.ok) console.error(`[pickers] ${id} -> ${r.status}${r.message ? ` (${r.message})` : ""}`);
    return r;
  };
}

async function main() {
  await mkdir(DEBUG_DIR, { recursive: true });
  // CHROME_PROFILE_DIR permite que un runner (CI) conserve el perfil fuera del workspace; por defecto debug/chrome-profile.
  context = await chromium.launchPersistentContext(env.CHROME_PROFILE_DIR || `${DEBUG_DIR}/chrome-profile`, {
    channel: "chrome",
    headless: false,
    viewport: { width: 1366, height: 850 },
    locale: "en-US",
    args: ["--disable-blink-features=AutomationControlled"],
    timeout: 90_000,
    // Las señales las manejan los handlers de este script (cortan el recorrido, guardan lo parcial y cierran el contexto en finish()).
    // Con los de Playwright, Ctrl+C cerraba todo y salía con 130 sin escribir el resultado.
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
  });
  mark("launch");
  const p = (page = context.pages()[0] ?? (await context.newPage()));
  p.on("response", (res: Response) => {
    const url = res.url();
    if (res.request().resourceType() === "document") statuses.push({ url, status: res.status() });
    if (url.startsWith(`${BASE}/en-us/search`) && res.request().resourceType() === "document" && hitTag === "algolia") {
      search.status = res.status();
      search.statusSource = "document";
    }
    if (!(res.headers()["content-type"] ?? "").includes("json")) return;
    // Solo APIs relevantes: búsqueda (Algolia) y product-page. Se descartan reviews, trackers, banners.
    if (!/search\.backmarket\.com|\/product-page\/products\//.test(url)) return;
    const tag = hitTag;
    if (url.includes("search.backmarket.com")) algoliaSeen++;
    pendingParses.push(
      (async () => {
        try {
          const body = await res.json();
          netLog.push({ url, status: res.status(), size: JSON.stringify(body).length, body });
          if (url.includes("search.backmarket.com")) {
            algoliaResponses++;
            for (const r of (body as any).results ?? [])
              if (/backbox_model/.test(r.index)) {
                if (tag === "algolia") algoliaNbHits = r.nbHits ?? null;
                for (const hit of r.hits ?? []) algoliaHits.push({ hit, tag });
              }
          }
        } catch {}
      })(),
    );
  });

  try {
    await navigate(p);
  } catch (e) {
    navigationErrors.push(`${phase}: ${firstLine(e)}`);
    console.error("[error] navegación:", firstLine(e));
    if (await looksLikeChallenge(p)) fatal = { outcome: "blocked", error: firstLine(e) };
    else if (!algoliaHits.length && !ssrSeeds.size) fatal = { outcome: classify(String((e as Error).message), phase), error: firstLine(e) };
  }
  search.finalUrl = p.url();
  if (await looksLikeChallenge(p)) {
    fatal ??= { outcome: "blocked", error: "La búsqueda quedó en el challenge de Cloudflare" };
    return;
  }
  if (fatal) return;

  // Semillas: Algolia (siempre), anclas del HTML (siempre, no solo como respaldo) y productos ya conocidos (corridas anteriores).
  phase = "seeds";
  const seeds = new Map<string, Seed>();
  for (const { hit, tag } of algoliaHits) {
    const prm = hit.link_grade_v2?.params;
    if (!prm?.uuid || !prm.slugV2 || !family(prm.slugV2) || seeds.has(prm.uuid)) continue;
    seeds.set(prm.uuid, { id: prm.uuid, slug: prm.slugV2, title: hit.title, source: tag, cosmeticNote: parseCosmeticNote(hit.title ?? "") ?? parseCosmeticNote(hit.title_model ?? "") });
  }
  for (const [id, slug] of ssrSeeds) if (!seeds.has(id)) seeds.set(id, { id, slug, title: titleFromSlug(slug), source: "ssr" });
  const known = await loadKnownSeeds();
  for (const s of known) if (!seeds.has(s.id)) seeds.set(s.id, s);
  console.error(
    `[diag] url=${p.url()} título="${(await p.title().catch(() => "")).slice(0, 60)}" algolia_respuestas=${algoliaResponses} algolia_hits=${algoliaHits.length} ` +
      `semillas=${seeds.size} (algolia=${[...seeds.values()].filter((s) => s.source === "algolia").length}, html=${[...seeds.values()].filter((s) => s.source === "ssr").length}, conocidas=${known.length})`,
  );

  phase = "bfs";
  discovery = await discover({
    seeds: [...seeds.values()],
    fetchPickers: makeFetcher(p),
    familyFilter: family,
    maxProducts: MAX_PRODUCTS,
    deadlineAt: deadlineAt - 20_000, // margen para escribir resultados y cerrar Chrome
    priorityRamGb: PRIORITY_RAM,
    shouldStop: () => abortReason,
  });
  mark("bfs");
  const d = discovery;
  console.error(
    `[bfs] explorados=${d.explored.length} truncado=${d.truncated || "no"} frontera=${d.frontier.length} alias_redirigidos=${d.stats.aliasRedirected} ` +
      `errores=${JSON.stringify(d.stats.errors)} filtrados_por_familia=${d.stats.filteredByQuery}`,
  );
}

function summarize() {
  const all: Listing[] = [];
  const discarded: Listing[] = [];
  // Hits de Algolia: solo los de la familia buscada (los M2–M5 del autocompletado eran ruido que el matcher descartaba después).
  for (const { hit } of algoliaHits) {
    const prm = hit.link_grade_v2?.params;
    if (!prm?.uuid) continue;
    const l = validate({
      title: hit.title,
      priceUsd: parseUsd(hit.price),
      condition: hit.backbox_grade_label ?? null,
      url: String(hit.link_grade_v2.href).split("?")[0] + `?l=${hit.backbox_grade_value}`,
      productId: prm.uuid,
      source: "algolia",
      valid: true,
      cosmeticNote: parseCosmeticNote(hit.title ?? "") ?? parseCosmeticNote(hit.title_model ?? ""),
    });
    if (prm.slugV2 && !family(prm.slugV2)) discarded.push({ ...l, valid: false, invalidReason: "no es de la familia buscada" });
    else all.push(l);
  }
  for (const l of discovery?.listings ?? []) all.push(validate({ ...l, pickerSpecs: l.pickerSpecs as Record<string, string> }));
  // Dedup por URL+condición: gana pickers (precio del grado propio) sobre el hit de Algolia del mismo producto y grado.
  const byUrl = new Map<string, Listing>();
  for (const l of all) {
    const key = l.url.split("?")[0] + "|" + (l.condition ?? "");
    const prev = byUrl.get(key);
    if (!prev || (prev.source !== "pickers" && l.source === "pickers")) byUrl.set(key, l);
  }
  const results = [...byUrl.values()];
  const listings = results.filter((l) => l.valid).sort((a, b) => a.priceUsd! - b.priceUsd!);
  return { listings, discarded: [...discarded, ...results.filter((l) => !l.valid)] };
}

async function finish() {
  const { listings, discarded } = summarize();
  const relevant = listings.filter((l) => l.source === "pickers").length;
  const p = page;
  const html = p ? await p.content().catch(() => "") : "";
  const onCh = p ? await looksLikeChallenge(p) : false;
  const httpStatus = onCh ? 403 : (search.status ?? (search.pagesVisited ? 200 : null));
  if (search.statusSource === "none" && search.pagesVisited) search.statusSource = "inferred";
  const blockedSignals = [httpStatus === 403 && "HTTP 403", /datadome/i.test(html) && "DataDome", onCh && "Cloudflare challenge"].filter(Boolean) as string[];
  const d = discovery;
  const errors = d ? Math.max(0, Object.values(d.stats.errors).reduce((a, b) => a + b, 0) - (d.stats.staleKnownErrors ?? 0)) : 0;
  let outcome: PocOutcome;
  if (abortReason && !d) outcome = "timeout";
  else if (blockedSignals.length) outcome = "blocked";
  else if (fatal) outcome = fatal.outcome;
  // 0 listings por un corte del recorrido NO es "la página cambió": se informa la causa real.
  else if (relevant === 0 && d?.truncated === "rate-limited") outcome = "blocked";
  else if (relevant === 0 && (abortReason || d?.truncated === "aborted" || d?.truncated === "deadline")) outcome = "timeout";
  else if (relevant === 0) outcome = httpStatus === 200 ? "no-results" : "network-error";
  else if (d?.truncated || (d && d.stats.requested && errors / d.stats.requested > 0.1) || navigationErrors.length) outcome = "partial";
  else outcome = "ok";

  const byRam: Record<string, number> = {};
  const minPriceByRam: Record<string, number> = {};
  for (const e of d?.explored ?? []) byRam[String(e.ram ?? "?")] = (byRam[String(e.ram ?? "?")] ?? 0) + 1;
  for (const l of listings) {
    const ram = String(l.pickerSpecs?.memory?.match(/\d+/)?.[0] ?? ramFromSlug(l.url.match(/\/p\/([^/]+)/)?.[1] ?? "") ?? "?");
    if (l.priceUsd != null && !(minPriceByRam[ram] <= l.priceUsd)) minPriceByRam[ram] = l.priceUsd;
  }
  const evidence = outcome !== "ok" || (BASELINE != null && relevant < BASELINE * 0.5);
  if (p && (evidence || listings.length === 0)) {
    // El HTML se guarda primero; la captura es solo evidencia y no debe tumbar la pasada (p. ej. "waiting for fonts to load").
    const stem = blockedSignals.length || listings.length === 0 ? `${DEBUG_DIR}/blocked` : `${DEBUG_DIR}/evidence-${query.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40)}`;
    await writeFile(`${stem}.html`, html).catch(() => {});
    await p.screenshot({ path: `${stem}.png`, timeout: 8000 }).catch((e) => console.error(`[debug] no se pudo guardar ${stem}.png: ${firstLine(e)}`));
    console.error(`[evidencia] ${stem}.html/png · outcome=${outcome} señales=${blockedSignals.join(",") || "ninguna"} listings=${relevant}${BASELINE ? ` (habitual ~${BASELINE})` : ""} HTTP=${httpStatus}`);
  }
  mark("total");

  const output = {
    runId: env.POC_RUN_ID ?? null,
    query,
    searchUrl,
    httpStatus,
    blocked: blockedSignals.length > 0,
    blockedSignals,
    outcome,
    phase,
    error: fatal?.error ?? (abortReason ? `abortado (${abortReason})` : null),
    diagnostics: {
      networkJsonSaved: netLog.length,
      algoliaHits: algoliaHits.length,
      seedProducts: d ? d.explored.filter((e) => e.source !== "edge" && e.source !== "alias").length : 0,
      productsExplored: d?.explored.length ?? 0,
      documentStatuses: statuses.slice(-12),
      algolia: { responses: algoliaResponses, hits: algoliaHits.length, nbHits: algoliaNbHits, hitsMatching: algoliaHits.filter((h) => family(h.hit.link_grade_v2?.params?.slugV2 ?? "")).length },
      seeds: d ? Object.fromEntries(["algolia", "ssr", "extra-query", "known"].map((s) => [s, d.explored.filter((e) => e.source === s).length])) : {},
      search: { ...search, extraQueries: extra },
      challenge: challenges,
      navigationErrors,
      bfs: d
        ? {
            maxProducts: MAX_PRODUCTS,
            explored: d.explored.length,
            truncated: d.truncated,
            queueRemaining: d.frontier.length,
            frontierCheapest: d.frontier.slice(0, 20),
            exploredByRam: byRam,
            minPriceByRam,
            ...d.stats,
          }
        : null,
      relevantListings: relevant,
      timings,
    },
    explored: d?.explored ?? [],
    frontier: d?.frontier ?? [],
    totalListings: listings.length,
    totalDiscarded: discarded.length,
    listings,
    discarded,
  };
  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(NET_OUT, JSON.stringify(netLog, null, 2)).catch(() => {});
  await writeFile(OUT, JSON.stringify(output, null, 2));
  if (OUT !== `${DEBUG_DIR}/poc-results.json`) await writeFile(`${DEBUG_DIR}/poc-results.json`, JSON.stringify(output, null, 2)).catch(() => {});
  const slim = (l: Listing) => ({ title: l.title, priceUsd: l.priceUsd, condition: l.condition, url: l.url, cosmeticNote: l.cosmeticNote ?? undefined });
  console.log(JSON.stringify({ ...output, explored: undefined, frontier: undefined, listings: listings.slice(0, 12).map(slim), discarded: discarded.slice(0, 5) }, null, 2));
  console.error(`[final] outcome=${outcome} URL=${search.finalUrl} status=${httpStatus} listings=${relevant} más barato por RAM=${JSON.stringify(minPriceByRam)}`);
}

let exitCode = 0;
try {
  await main();
} catch (e) {
  fatal ??= { outcome: classify(String((e as Error).message), phase), error: firstLine(e) };
  console.error(`[error] ${phase}:`, (e as Error).message);
} finally {
  try {
    await finish();
  } catch (e) {
    console.error("[error] no se pudo escribir el resultado:", e);
    exitCode = 1;
  }
  await (context as BrowserContext | null)?.close().catch(() => {});
}
process.exit(exitCode);
