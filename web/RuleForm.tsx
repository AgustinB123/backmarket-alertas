import { useState, type FormEvent } from "react";
import type { RuleRow } from "../src/types";
import type { RuleInput } from "./api";

const split = (s: string) => s.split(",").map((x) => x.trim()).filter(Boolean);
/** Campo numérico opcional: vacío -> null (no se exige). */
const num = (s: string): number | null => (s.trim() === "" ? null : Number(s.replace(",", ".")));
const field = "w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm focus:border-indigo-500 focus:outline-none focus:ring-1 focus:ring-indigo-500";

function Optional({ label, hint, value, onChange, placeholder, step = "1", min }: { label: string; hint: string; value: string; onChange: (v: string) => void; placeholder: string; step?: string; min: string }) {
  return (
    <label className="block text-sm">
      <span className="mb-1 flex items-baseline justify-between text-slate-600">
        {label} <span className="text-xs text-slate-400">opcional</span>
      </span>
      <input className={field} type="number" inputMode="decimal" min={min} step={step} value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} />
      <span className="mt-0.5 block text-xs text-slate-500">{hint}</span>
    </label>
  );
}

function MinToggle({ checked, onChange }: { checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="mt-1 flex items-center gap-1.5 text-xs text-slate-600">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} /> o más (si no, exacta)
    </label>
  );
}

export function RuleForm({ editing, onSave, onCancel }: { editing: RuleRow | null; onSave: (r: RuleInput) => Promise<void>; onCancel: () => void }) {
  const [query, setQuery] = useState(editing?.search_query ?? "MacBook Pro M1 Pro");
  const [ram, setRam] = useState(editing?.ram_gb != null ? String(editing.ram_gb) : "");
  const [screen, setScreen] = useState(editing?.screen_inch != null ? String(editing.screen_inch) : "");
  const [storage, setStorage] = useState(editing?.storage_gb != null ? String(editing.storage_gb) : "");
  // "o más": por defecto activado en reglas nuevas (un 32 GB cumple "16 GB o más"); al editar se respeta lo guardado.
  const [ramMin, setRamMin] = useState(editing ? Boolean(editing.ram_min) : true);
  const [storageMin, setStorageMin] = useState(editing ? Boolean(editing.storage_min) : true);
  const [excluded, setExcluded] = useState(editing?.excluded_terms.join(", ") ?? "");
  const [max, setMax] = useState(editing ? String(editing.max_price_usd) : "");
  const [active, setActive] = useState(editing?.active ?? true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await onSave({ search_query: query, ram_gb: num(ram), ram_min: ramMin, screen_inch: num(screen), storage_gb: num(storage), storage_min: storageMin, excluded_terms: split(excluded), max_price_usd: Number(max), active });
      if (!editing) {
        setRam("");
        setScreen("");
        setStorage("");
        setExcluded("");
        setMax("");
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-3 rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
      <h2 className="font-semibold">{editing ? "Editar regla" : "Nueva regla"}</h2>
      <label className="block text-sm">
        <span className="mb-1 block text-slate-600">Búsqueda <span className="text-red-500">*</span></span>
        <input className={field} value={query} onChange={(e) => setQuery(e.target.value)} required minLength={2} maxLength={120} />
      </label>
      <label className="block text-sm">
        <span className="mb-1 block text-slate-600">Precio máximo (USD) <span className="text-red-500">*</span></span>
        <input className={field} type="number" min="1" step="0.01" value={max} onChange={(e) => setMax(e.target.value)} required placeholder="600" />
      </label>

      <fieldset className="space-y-3 rounded-lg bg-slate-50 p-3">
        <legend className="px-1 text-xs font-medium uppercase tracking-wide text-slate-500">Filtros de specs (dejá vacío para no filtrar)</legend>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <Optional label="Memoria RAM (GB)" hint="ej. 16, 32" value={ram} onChange={setRam} placeholder="Cualquiera" min="1" />
            <MinToggle checked={ramMin} onChange={setRamMin} />
          </div>
          <Optional label="Pantalla (pulgadas)" hint="ej. 14, 16" value={screen} onChange={setScreen} placeholder="Cualquiera" step="0.1" min="5" />
        </div>
        <div>
          <Optional label="Almacenamiento (GB)" hint="ej. 512, 1024 (1 TB = 1024)" value={storage} onChange={setStorage} placeholder="Cualquiera" min="16" />
          <MinToggle checked={storageMin} onChange={setStorageMin} />
        </div>
        <p className="text-xs text-slate-500">Poné la RAM, el SSD y la pantalla en estos campos, no en “Búsqueda”: escritos en la búsqueda pueden dejar afuera variantes (p. ej. las “with sticker marks”).</p>
      </fieldset>

      <label className="block text-sm">
        <span className="mb-1 flex items-baseline justify-between text-slate-600">
          Términos excluidos <span className="text-xs text-slate-400">opcional</span>
        </span>
        <input className={field} value={excluded} onChange={(e) => setExcluded(e.target.value)} placeholder="Air, M2, M3" />
        <span className="mt-1 block text-xs text-slate-500">Separados por coma. Las variantes “Ugly” / “with sticker marks” se incluyen salvo que las excluyas acá.</span>
      </label>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} /> Activa
      </label>
      {error && <p className="rounded bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
      <div className="flex gap-2">
        <button disabled={busy} className="rounded-md bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700 disabled:opacity-50">
          {editing ? "Guardar cambios" : "Agregar regla"}
        </button>
        {editing && (
          <button type="button" onClick={onCancel} className="rounded-md border border-slate-300 px-4 py-2 text-sm hover:bg-slate-50">
            Cancelar
          </button>
        )}
      </div>
    </form>
  );
}
