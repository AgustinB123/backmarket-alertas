import type { ListingRow } from "../src/types";

const usd = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD" });
const specs = (l: ListingRow) =>
  [l.chip, l.ram_gb && `${l.ram_gb}GB RAM`, l.storage_gb && (l.storage_gb >= 1024 ? `${l.storage_gb / 1024}TB` : `${l.storage_gb}GB`) + " SSD", l.screen_inch && `${l.screen_inch}"`]
    .filter(Boolean)
    .join(" · ");
// Solo se enlaza a productos de Back Market (la URL viene de la base de datos).
const safeUrl = (u: string) => (u.startsWith("https://www.backmarket.com/en-us/p/") ? u : null);
const ago = (iso: string) => {
  const m = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  return m < 1 ? "ahora" : m < 60 ? `hace ${m} min` : m < 1440 ? `hace ${Math.round(m / 60)} h` : `hace ${Math.round(m / 1440)} d`;
};

export function ListingsTable({ listings }: { listings: ListingRow[] }) {
  if (!listings.length)
    return <p className="rounded-xl border border-dashed border-slate-300 p-8 text-center text-sm text-slate-500">Sin listings todavía. Creá una regla y presioná “Escanear ahora”.</p>;
  return (
    <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white shadow-sm">
      <table className="w-full text-left text-sm">
        <thead className="bg-slate-50 text-xs uppercase text-slate-500">
          <tr>
            <th className="px-3 py-2">Producto</th>
            <th className="px-3 py-2">Specs</th>
            <th className="px-3 py-2">Condición</th>
            <th className="px-3 py-2 text-right">Precio</th>
            <th className="px-3 py-2 text-right">vs. máximo</th>
            <th className="px-3 py-2">Visto</th>
            <th className="px-3 py-2" />
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {listings.map((l) => {
            const diff = l.price_usd - l.max_price_usd;
            const under = diff <= 0;
            const href = safeUrl(l.url);
            return (
              <tr key={l.id} className={under ? "bg-emerald-50/60" : undefined}>
                <td className="max-w-md px-3 py-2">
                  <div className="font-medium leading-snug">{l.title}</div>
                  <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-slate-500">
                    <span>Regla: {l.search_query}</span>
                    {l.cosmetic_note && (
                      <span className="rounded-full bg-amber-100 px-2 py-0.5 font-semibold text-amber-800 ring-1 ring-amber-300" title="Variante cosmética de Back Market (suele ser más barata)">
                        ⚠ {l.cosmetic_note}
                      </span>
                    )}
                  </div>
                </td>
                <td className="px-3 py-2 text-slate-700">{specs(l) || "—"}</td>
                <td className="px-3 py-2">{l.condition ?? "—"}</td>
                <td className="px-3 py-2 text-right font-semibold tabular-nums">{usd(l.price_usd)}</td>
                <td className={`px-3 py-2 text-right tabular-nums ${under ? "font-semibold text-emerald-700" : "text-slate-500"}`}>
                  {under ? `✓ ${usd(-diff)} bajo` : `+${usd(diff)}`}
                  <div className="text-xs font-normal text-slate-400">máx {usd(l.max_price_usd)}</div>
                </td>
                <td className="whitespace-nowrap px-3 py-2 text-xs text-slate-500">{ago(l.last_seen_at)}</td>
                <td className="px-3 py-2">
                  {href && (
                    <a href={href} target="_blank" rel="noopener noreferrer" className="whitespace-nowrap rounded-md bg-slate-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-700">
                      Ver en Back Market ↗
                    </a>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
