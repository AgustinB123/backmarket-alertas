import { useState, type FormEvent } from "react";
import type { RuleRow } from "../src/types";
import type { RuleInput } from "./api";

const split = (s: string) => s.split(",").map((x) => x.trim()).filter(Boolean);
const field = "w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm focus:border-indigo-500 focus:outline-none focus:ring-1 focus:ring-indigo-500";

export function RuleForm({ editing, onSave, onCancel }: { editing: RuleRow | null; onSave: (r: RuleInput) => Promise<void>; onCancel: () => void }) {
  const [query, setQuery] = useState(editing?.search_query ?? "MacBook Pro M1 Pro");
  const [required, setRequired] = useState(editing?.required_terms.join(", ") ?? "");
  const [excluded, setExcluded] = useState(editing?.excluded_terms.join(", ") ?? "");
  const [max, setMax] = useState(String(editing?.max_price_usd ?? ""));
  const [active, setActive] = useState(editing?.active ?? true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await onSave({ search_query: query, required_terms: split(required), excluded_terms: split(excluded), max_price_usd: Number(max), active });
      if (!editing) {
        setRequired("");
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
        <span className="mb-1 block text-slate-600">Búsqueda (search_query)</span>
        <input className={field} value={query} onChange={(e) => setQuery(e.target.value)} required minLength={2} maxLength={120} />
      </label>
      <label className="block text-sm">
        <span className="mb-1 block text-slate-600">Términos requeridos (separados por coma)</span>
        <input className={field} value={required} onChange={(e) => setRequired(e.target.value)} placeholder="16GB, 512GB, 14 inch" />
      </label>
      <label className="block text-sm">
        <span className="mb-1 block text-slate-600">Términos excluidos</span>
        <input className={field} value={excluded} onChange={(e) => setExcluded(e.target.value)} placeholder="Air, M2, M3" />
        <span className="mt-1 block text-xs text-slate-500">Las variantes “Ugly” / “with sticker marks” se incluyen salvo que las excluyas acá.</span>
      </label>
      <label className="block text-sm">
        <span className="mb-1 block text-slate-600">Precio máximo (USD)</span>
        <input className={field} type="number" min="1" step="0.01" value={max} onChange={(e) => setMax(e.target.value)} required />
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
