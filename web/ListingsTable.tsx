import type { ListingRow } from "../src/types";

const usd = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD" });
const storage = (gb: number | null) => (gb == null ? null : gb >= 1024 ? `${gb / 1024} TB` : `${gb} GB`);
// Solo se enlaza a productos de Back Market (la URL viene de la base de datos).
const safeUrl = (u: string) => (u.startsWith("https://www.backmarket.com/en-us/p/") ? u : null);
const ago = (iso: string) => {
  const m = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  return m < 1 ? "ahora" : m < 60 ? `hace ${m} min` : m < 1440 ? `hace ${Math.round(m / 60)} h` : `hace ${Math.round(m / 1440)} d`;
};

const CONDITION_STYLE: Record<string, string> = {
  Premium: "bg-violet-100 text-violet-800",
  Excellent: "bg-emerald-100 text-emerald-800",
  Good: "bg-sky-100 text-sky-800",
  Fair: "bg-slate-200 text-slate-700",
};

function Spec({ label, value }: { label: string; value: string | null }) {
  return (
    <div className="min-w-14">
      <div className="text-[10px] uppercase tracking-wide text-slate-400">{label}</div>
      <div className={value ? "font-medium text-slate-800" : "text-slate-300"}>{value ?? "—"}</div>
    </div>
  );
}

export function ListingsTable({ listings }: { listings: ListingRow[] }) {
  if (!listings.length)
    return <p className="rounded-xl border border-dashed border-slate-300 p-8 text-center text-sm text-slate-500">Sin resultados. Creá una regla y presioná “Escanear ahora”: los resultados no se guardan en la base de datos, solo en esta sesión.</p>;
  return (
    <ul className="space-y-2">
      {listings.map((l) => {
        const diff = l.price_usd - l.max_price_usd;
        const under = diff <= 0;
        const href = safeUrl(l.url);
        return (
          <li key={l.id} className={`flex flex-wrap items-center gap-x-5 gap-y-3 rounded-xl border bg-white p-3 shadow-sm ${under ? "border-emerald-300 ring-1 ring-emerald-100" : "border-slate-200"}`}>
            {/* Artículo */}
            <div className="min-w-64 flex-1 basis-80">
              <p className="font-medium leading-snug">{l.title}</p>
              <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs">
                {l.condition && <span className={`rounded-full px-2 py-0.5 font-medium ${CONDITION_STYLE[l.condition] ?? "bg-slate-100 text-slate-700"}`}>Condición: {l.condition}</span>}
                {l.cosmetic_note && (
                  <span className="rounded-full bg-amber-100 px-2 py-0.5 font-semibold text-amber-800 ring-1 ring-amber-300" title="Variante cosmética de Back Market: suele ser más barata">
                    ⚠ {l.cosmetic_note}
                  </span>
                )}
                <span className="text-slate-400">· regla: {l.search_query} · escaneado {ago(l.scanned_at)}</span>
              </div>
            </div>

            {/* Specs normalizadas */}
            <div className="flex gap-4 text-sm">
              <Spec label="Chip" value={l.chip} />
              <Spec label="RAM" value={l.ram_gb != null ? `${l.ram_gb} GB` : null} />
              <Spec label="Almac." value={storage(l.storage_gb)} />
              <Spec label="Pantalla" value={l.screen_inch != null ? `${l.screen_inch}"` : null} />
            </div>

            {/* Precio vs límite */}
            <div className="w-40 text-right">
              <div className="text-xl font-bold tabular-nums">{usd(l.price_usd)}</div>
              <div className="text-xs text-slate-500">límite {usd(l.max_price_usd)}</div>
              <div className={`mt-0.5 inline-block rounded px-1.5 py-0.5 text-xs font-semibold ${under ? "bg-emerald-100 text-emerald-800" : "bg-slate-100 text-slate-600"}`}>
                {under ? `✓ ${usd(-diff)} bajo el límite` : `${usd(diff)} sobre el límite`}
              </div>
            </div>

            {/* Enlace */}
            {href && (
              <a href={href} target="_blank" rel="noopener noreferrer" className="whitespace-nowrap rounded-md bg-slate-900 px-3 py-2 text-sm font-medium text-white hover:bg-slate-700">
                Ver en Back Market ↗
              </a>
            )}
          </li>
        );
      })}
    </ul>
  );
}
