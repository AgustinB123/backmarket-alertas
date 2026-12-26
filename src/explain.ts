import { classifyChange, externalIdFromUrl, previousFor, type PreviousPass } from "./alerts.js";
import { evaluate } from "./matcher.js";
import { ramFromSlug, slugFromUrl } from "./normalizer.js";
import type { NormalizedSpecs, RawListing } from "./types.js";

/**
 * "¿Por qué NO se alertó X?" — desglose de una pasada (módulo puro: recibe los datos, no lee archivos ni la base).
 * Recorre las compuertas en el mismo orden que el monitor:
 *   cobertura (¿se revisó esa variante?) → búsqueda/specs de la regla → precio máximo → dedup por regla → anti-spam.
 */
export interface ExplainRule {
  id: string;
  search_query: string;
  required_terms: string[];
  excluded_terms: string[];
  max_price_usd: number;
}
export interface ExplainFilter {
  /** Regex (sin distinguir mayúsculas) sobre título + slug. */
  match?: string;
  ramGb?: number;
  maxPrice?: number;
  /** uuid de producto o URL de Back Market. */
  product?: string;
}
export interface ExplainInput {
  scans: Record<string, { scannedAt: string; listings: { raw: RawListing; specs: NormalizedSpecs }[] }>;
  /** poc-results por búsqueda (diagnóstico de cobertura). */
  pocs: Record<string, any>;
  rules: ExplainRule[];
  /** Último precio notificado (alert_logs, solo lectura). Sin esto no se evalúa el anti-spam. */
  lastNotified?: (ruleId: string, externalId: string) => Promise<number | null>;
  previous?: PreviousPass | null;
  filter: ExplainFilter;
}

const KIND_TEXT: Record<string, string> = { new: "🆕 nuevo", drop: "📉 bajó", back: "🔁 volvió" };

const usd = (n: number | null | undefined) => (n == null ? "?" : `$${n.toLocaleString("en-US", { maximumFractionDigits: 2 })}`);
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;
const ruleLabel = (r: ExplainRule) => (r.id.startsWith("hipotetica") ? r.id : r.id.slice(0, 8));
const specsText = (s: NormalizedSpecs) =>
  [s.chip, s.ram_gb != null ? `${s.ram_gb} GB` : null, s.storage_gb != null ? `${s.storage_gb >= 1024 ? s.storage_gb / 1024 + " TB" : s.storage_gb + " GB"}` : null, s.screen_inch != null ? `${s.screen_inch}"` : null]
    .filter(Boolean)
    .join(" · ");

export async function explain(input: ExplainInput): Promise<string> {
  const out: string[] = [];
  const f = input.filter;
  const re = f.match ? new RegExp(f.match, "i") : null;
  const productId = f.product?.match(UUID)?.[0] ?? null;
  const hasFilter = Boolean(re || f.ramGb || f.maxPrice || productId);
  const filterText = [f.match && `texto /${f.match}/`, f.ramGb && `RAM ${f.ramGb} GB`, f.maxPrice && `≤ ${usd(f.maxPrice)}`, productId && `producto ${productId}`].filter(Boolean).join(", ");
  const wanted = (raw: RawListing, specs: NormalizedSpecs) =>
    (!re || re.test(`${raw.title} ${slugFromUrl(raw.url) ?? ""}`)) &&
    (!f.ramGb || specs.ram_gb === f.ramGb) &&
    (!f.maxPrice || (raw.priceUsd != null && raw.priceUsd <= f.maxPrice)) &&
    (!productId || raw.url.includes(productId));
  const queries = [...new Set([...Object.keys(input.scans), ...Object.keys(input.pocs), ...input.rules.map((r) => r.search_query)])];
  if (!queries.length) return "No hay escaneos guardados (debug/last-scan.json) ni reglas: corré primero `npm run monitor -- --dry-run`.";

  for (const q of queries) {
    const scan = input.scans[q];
    const poc = input.pocs[q];
    const listings = scan?.listings ?? [];
    out.push(`\n══ Búsqueda "${q}" ══`);
    out.push(scan ? `Escaneo: ${scan.scannedAt} · ${listings.length} listings` : "Sin escaneo guardado para esta búsqueda (falló o nunca corrió).");

    // 1) Cobertura
    const bfs = poc?.diagnostics?.bfs;
    if (poc && bfs) {
      const errs = Object.entries(bfs.errors ?? {}).map(([k, v]) => `${k}×${v}`).join(", ");
      out.push(
        `Cobertura: resultado=${poc.outcome} · HTTP ${poc.httpStatus ?? "?"} · ${bfs.explored} variantes revisadas (tope ${bfs.maxProducts}) · ` +
          `${bfs.truncated ? `⚠️ TRUNCADO (${bfs.truncated}): ${bfs.queueRemaining} sin revisar` : "sin truncar"} · semillas ${JSON.stringify(poc.diagnostics?.seeds ?? {})}`,
      );
      out.push(
        `           por RAM ${JSON.stringify(bfs.exploredByRam ?? {})} · más barato por RAM ${JSON.stringify(bfs.minPriceByRam ?? {})} · ` +
          `ofertas de otro producto redirigidas ${bfs.aliasRedirected ?? 0} · descartadas por familia ${bfs.filteredByQuery ?? 0}${errs ? ` · errores /pickers ${errs}` : ""}`,
      );
    } else if (poc) {
      const n = poc.diagnostics?.productsExplored;
      out.push(`Cobertura (formato viejo, sin detalle): ${n} productos revisados${n === 40 ? " = el tope anterior de 40: casi seguro TRUNCADO (los de 32 GB eran los primeros en quedar afuera)" : ""}.`);
    } else out.push("Cobertura: sin poc-results para esta búsqueda.");

    // 2) Compuertas por regla
    const rulesQ = input.rules.filter((r) => r.search_query === q);
    if (!rulesQ.length) out.push("Reglas: ninguna activa con esta búsqueda (o no se cargaron: --no-db sin --rule/--rules-file).");
    for (const rule of rulesQ) {
      const hist: Record<string, number> = {};
      const bump = (k: string) => (hist[k] = (hist[k] ?? 0) + 1);
      const seenIds = new Set<string>();
      let under = 0;
      const anti: Record<string, number> = {};
      for (const { raw, specs } of listings) {
        const ext = externalIdFromUrl(raw.url);
        if (!ext || raw.priceUsd == null) { bump("sin URL/precio válido"); continue; }
        const ev = evaluate(raw, specs, { ...rule, active: true });
        if (!ev.matches) { for (const r of ev.reasons) bump(r); continue; }
        if (raw.priceUsd > rule.max_price_usd) { bump(`precio > máximo ${usd(rule.max_price_usd)}`); continue; }
        if (seenIds.has(ext)) { bump("duplicado (misma clave producto:grado)"); continue; }
        seenIds.add(ext);
        under++;
        if (input.lastNotified) {
          const last = await input.lastNotified(rule.id, ext);
          const c = classifyChange(raw.priceUsd, last, previousFor(input.previous, rule.id, ext));
          const k = c ? KIND_TEXT[c.kind] : "vigente (ya avisado)";
          anti[k] = (anti[k] ?? 0) + 1;
        }
      }
      const terms = [...rule.required_terms.map((t) => `+${t}`), ...rule.excluded_terms.map((t) => `−${t}`)].join(" ") || "sin filtros de specs";
      out.push(`Regla ${ruleLabel(rule)} (≤ ${usd(rule.max_price_usd)}; ${terms}) — descartes (un listing puede tener varios motivos):`);
      for (const [k, v] of Object.entries(hist).sort((a, b) => b[1] - a[1])) out.push(`   ✗ ${v} × ${k}`);
      out.push(`   ✓ ${under} cumplen y están bajo el límite` + (input.lastNotified ? ` → ${Object.entries(anti).map(([k, v]) => `${v} ${k}`).join(" · ") || "—"}` : " (anti-spam no consultado: sin base)"));
    }

    // 3) Ítems buscados
    if (hasFilter) {
      out.push(`Ítems que coinciden con ${filterText}:`);
      const items = listings.filter(({ raw, specs }) => wanted(raw, specs)).sort((a, b) => (a.raw.priceUsd ?? 0) - (b.raw.priceUsd ?? 0));
      for (const { raw, specs } of items.slice(0, 25)) {
        out.push(`  • ${usd(raw.priceUsd)} ${raw.condition ?? ""} · ${specsText(specs)}${specs.cosmetic_note ? ` · ⚠️ ${specs.cosmetic_note}` : ""}\n    ${raw.url}`);
        for (const rule of rulesQ) {
          const ev = evaluate(raw, specs, { ...rule, active: true });
          let v: string;
          if (!ev.matches) v = `✗ ${ev.reasons.join(", ")}`;
          else if ((raw.priceUsd ?? Infinity) > rule.max_price_usd) v = `✗ ${usd(raw.priceUsd)} > máximo ${usd(rule.max_price_usd)}`;
          else if (input.lastNotified) {
            const ext = externalIdFromUrl(raw.url)!;
            const last = await input.lastNotified(rule.id, ext);
            const p = previousFor(input.previous, rule.id, ext);
            const c = classifyChange(raw.priceUsd!, last, p);
            v = !c
              ? `✓ cumple → ya avisado a ${usd(last)}: va en "siguen vigentes"${p.overLimit && p.backAt ? ` (🔁 ya avisado el ${p.backAt.slice(0, 16)})` : ""}`
              : c.kind === "new" ? "✓ cumple → 🆕 se alertaría como nuevo"
              : c.kind === "drop" ? `✓ cumple → 📉 bajó (último aviso ${usd(last)})`
              : `✓ cumple → 🔁 volvió bajo el límite (antes ${usd(p.overPriceUsd)})`;
          } else v = "✓ cumple y está bajo el límite (se incluiría en el resumen)";
          out.push(`      regla ${ruleLabel(rule)} (≤ ${usd(rule.max_price_usd)}): ${v}`);
        }
      }
      if (items.length > 25) out.push(`  … y ${items.length - 25} más.`);
      // Variantes vistas como vecinas pero no revisadas (no generan listings): la causa típica de "nunca apareció".
      const frontier: any[] = poc?.frontier ?? [];
      const fr = frontier.filter(
        (x) =>
          (!productId || x.id === productId) &&
          (!f.ramGb || (x.ram ?? (x.slug ? ramFromSlug(x.slug) : null)) === f.ramGb) &&
          (!f.maxPrice || (x.edgePriceUsd != null && x.edgePriceUsd <= f.maxPrice)) &&
          (!re || re.test(x.slug ?? "")),
      );
      for (const x of fr.slice(0, 15))
        out.push(`  ⚠️ NO REVISADO: ${x.slug ?? x.id} (Fair ${usd(x.edgePriceUsd)} según ${x.via}) — quedó en la frontera por ${bfs?.truncated || "corte"}.`);
      if (!items.length && !fr.length) {
        const explored = (poc?.explored ?? []).some((e: any) => e.id === productId);
        out.push(
          explored
            ? "  Ese producto se revisó pero no tenía ofertas disponibles en ningún grado."
            : "  No aparece en este escaneo ni como variante sin revisar. Causas posibles: no existía en esa pasada (o se vendió), es de otra familia " +
                `(descartadas: ${(bfs?.filteredSample ?? []).slice(0, 3).join(", ") || "?"}), o la pasada de ese momento no corrió/falló.`,
        );
      }
    }

    // 4) Lo más barato por RAM (dentro y fuera de las reglas)
    const byRam = new Map<string, { raw: RawListing; specs: NormalizedSpecs }>();
    for (const l of listings) {
      const k = String(l.specs.ram_gb ?? "?");
      if (l.raw.priceUsd != null && (!byRam.has(k) || l.raw.priceUsd < byRam.get(k)!.raw.priceUsd!)) byRam.set(k, l);
    }
    if (byRam.size)
      out.push(
        "Más barato por RAM: " +
          [...byRam].sort((a, b) => Number(a[0]) - Number(b[0])).map(([k, l]) => `${k} GB ${usd(l.raw.priceUsd)} (${l.raw.condition ?? "?"}${l.specs.cosmetic_note ? ", sticker" : ""})`).join(" · "),
      );
  }
  return out.join("\n");
}
