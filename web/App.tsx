import { useCallback, useEffect, useState } from "react";
import type { ListingRow, RuleRow, ScanStatus } from "../src/types";
import { api, type RuleInput } from "./api";
import { ListingsTable } from "./ListingsTable";
import { RuleForm } from "./RuleForm";

const usd = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD" });

export function App() {
  const [rules, setRules] = useState<RuleRow[]>([]);
  const [listings, setListings] = useState<ListingRow[]>([]);
  const [ruleFilter, setRuleFilter] = useState("");
  const [onlyUnder, setOnlyUnder] = useState(false);
  const [editing, setEditing] = useState<RuleRow | null>(null);
  const [scan, setScan] = useState<ScanStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const [r, l] = await Promise.all([api.rules(), api.listings(ruleFilter, onlyUnder)]);
      setRules(r);
      setListings(l);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, [ruleFilter, onlyUnder]);

  useEffect(() => void refresh(), [refresh]);
  useEffect(() => void api.scanStatus().then(setScan).catch(() => {}), []);

  // Mientras hay un escaneo en curso, consultar su estado cada 3 s; al terminar, refrescar datos.
  useEffect(() => {
    if (!scan?.running) return;
    const t = setInterval(async () => {
      const s = await api.scanStatus().catch(() => null);
      if (!s) return;
      setScan(s);
      if (!s.running) void refresh();
    }, 3000);
    return () => clearInterval(t);
  }, [scan?.running, refresh]);

  const guard = (fn: () => Promise<unknown>) => async () => {
    try {
      await fn();
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  async function save(input: RuleInput) {
    if (editing) await api.updateRule(editing.id, input);
    else await api.createRule(input);
    setEditing(null);
    await refresh();
  }

  const underTotal = rules.reduce((a, r) => a + r.under_count, 0);

  return (
    <div className="mx-auto max-w-7xl space-y-6 p-4 sm:p-6">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          {/* public/logo.png; si el archivo aún no existe, la imagen se oculta sin romper la interfaz */}
          <img src="/logo.png" alt="BackMarket Alertas" className="h-12 w-12 rounded-lg object-contain" onError={(e) => (e.currentTarget.style.display = "none")} />
          <div>
            <h1 className="text-2xl font-bold">BackMarket Alertas</h1>
            <p className="text-sm text-slate-500">Reglas guardadas en Neon · resultados del último escaneo de backmarket.com/en-us · {underTotal} bajo el límite</p>
          </div>
        </div>
        <div className="flex gap-2">
          <button onClick={() => void refresh()} disabled={loading} className="rounded-md border border-slate-300 bg-white px-4 py-2 text-sm hover:bg-slate-50 disabled:opacity-50">
            {loading ? "Actualizando…" : "↻ Refrescar"}
          </button>
          <button
            onClick={() => api.startScan().then(setScan).catch((e: Error) => setError(e.message))}
            disabled={scan?.running}
            className="rounded-md bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700 disabled:opacity-60"
          >
            {scan?.running ? "Escaneando…" : "Escanear ahora"}
          </button>
        </div>
      </header>

      {error && <p className="rounded-lg bg-red-50 px-4 py-3 text-sm text-red-700">{error}</p>}

      {scan && (scan.running || scan.steps.length > 0 || scan.error) && (
        <div className={`rounded-lg border px-4 py-3 text-sm ${scan.error ? "border-red-200 bg-red-50 text-red-800" : "border-indigo-200 bg-indigo-50 text-indigo-900"}`}>
          <p className="font-medium">
            {scan.running ? "Escaneo en curso (se abre una ventana de Chrome; no la cierres)…" : scan.error ? "El escaneo falló" : `Escaneo terminado · ${scan.matched} resultados cumplen alguna regla`}
          </p>
          <ul className="mt-1 list-inside list-disc text-xs">{scan.steps.map((s, i) => <li key={i}>{s}</li>)}</ul>
          {scan.alerts && !scan.running && (
            <p className="mt-2 text-xs font-medium">
              {scan.alerts.telegram === "no-configurado"
                ? "📵 Telegram sin configurar: no se enviaron alertas."
                : scan.alerts.telegram === "error"
                  ? `⚠ Alertas no procesadas: ${scan.alerts.error}`
                  : `📨 Telegram: ${scan.alerts.sent} artículos notificados (un resumen por regla con novedades)${scan.alerts.failed ? `, ${scan.alerts.failed} fallidos` : ""}${scan.alerts.skippedAlreadyNotified ? `, ${scan.alerts.skippedAlreadyNotified} sin cambios (no se reenvían)` : ""}`}
            </p>
          )}
          {scan.error && <p className="mt-1 text-xs">{scan.error}</p>}
        </div>
      )}

      <div className="grid gap-6 lg:grid-cols-[22rem_1fr]">
        <aside className="space-y-4">
          <RuleForm key={editing?.id ?? "new"} editing={editing} onSave={save} onCancel={() => setEditing(null)} />
          <section className="space-y-2">
            <h2 className="font-semibold">Reglas ({rules.length})</h2>
            {rules.length === 0 && <p className="text-sm text-slate-500">Todavía no hay reglas.</p>}
            {rules.map((r) => (
              <div key={r.id} className={`rounded-xl border bg-white p-3 text-sm shadow-sm ${r.active ? "border-slate-200" : "border-slate-200 opacity-60"}`}>
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <p className="font-medium">{r.search_query}</p>
                    <p className="text-xs text-slate-500">máx. {usd(r.max_price_usd)}</p>
                    <p className="mt-0.5 text-xs text-slate-600">
                      {[r.ram_gb != null && `RAM ${r.ram_min ? "≥ " : ""}${r.ram_gb} GB`, r.storage_gb != null && `SSD ${r.storage_min ? "≥ " : ""}${r.storage_gb} GB`, r.screen_inch != null && `${r.screen_inch}"`].filter(Boolean).join(" · ") || "Sin filtros de specs"}
                      {r.excluded_terms.length > 0 && ` · excluye: ${r.excluded_terms.join(", ")}`}
                    </p>
                    <p className="mt-1 text-xs text-slate-500">
                      {r.scanned_at ? `${r.listing_count} resultados` : "sin escanear"} · <span className="font-semibold text-emerald-700">{r.under_count} bajo el límite</span>
                    </p>
                  </div>
                  <span className={`rounded-full px-2 py-0.5 text-xs ${r.active ? "bg-emerald-100 text-emerald-800" : "bg-slate-200 text-slate-600"}`}>{r.active ? "activa" : "pausada"}</span>
                </div>
                <div className="mt-2 flex gap-3 text-xs">
                  <button className="text-indigo-700 hover:underline" onClick={() => setEditing(r)}>Editar</button>
                  <button className="text-indigo-700 hover:underline" onClick={guard(() => api.updateRule(r.id, { search_query: r.search_query, ram_gb: r.ram_gb, ram_min: r.ram_min, storage_gb: r.storage_gb, storage_min: r.storage_min, screen_inch: r.screen_inch, excluded_terms: r.excluded_terms, max_price_usd: r.max_price_usd, active: !r.active }))}>
                    {r.active ? "Pausar" : "Activar"}
                  </button>
                  <button
                    className="text-red-700 hover:underline"
                    onClick={guard(async () => {
                      if (confirm(`¿Borrar la regla "${r.search_query}"?`)) await api.deleteRule(r.id);
                    })}
                  >
                    Borrar
                  </button>
                </div>
              </div>
            ))}
          </section>
        </aside>

        <main className="space-y-3">
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <h2 className="font-semibold">Resultados ({listings.length})</h2>
            <select value={ruleFilter} onChange={(e) => setRuleFilter(e.target.value)} className="rounded-md border border-slate-300 bg-white px-2 py-1.5">
              <option value="">Todas las reglas</option>
              {rules.map((r) => (
                <option key={r.id} value={r.id}>{r.search_query} (≤ {usd(r.max_price_usd)})</option>
              ))}
            </select>
            <label className="flex items-center gap-1.5">
              <input type="checkbox" checked={onlyUnder} onChange={(e) => setOnlyUnder(e.target.checked)} /> Solo bajo el límite
            </label>
          </div>
          <ListingsTable listings={listings} />
        </main>
      </div>
    </div>
  );
}
