import type { RuleSpecs } from "./types.js";

/**
 * Los filtros de specs de una regla (RAM, almacenamiento, pantalla) se guardan en `alert_rules.required_terms`
 * con términos inequívocos que entiende el matcher, así no hace falta cambiar el esquema:
 *   RAM 16 -> "16GB RAM" (exacta) · RAM 16 o más -> "16GB+ RAM" · SSD 512 -> "512GB SSD" · "512GB+ SSD" · pantalla 14 -> "14 inch"
 */
export function specsToTerms(s: RuleSpecs): string[] {
  const terms: string[] = [];
  if (s.ram_gb != null) terms.push(`${s.ram_gb}GB${s.ram_min ? "+" : ""} RAM`);
  if (s.storage_gb != null) terms.push(`${s.storage_gb}GB${s.storage_min ? "+" : ""} SSD`);
  if (s.screen_inch != null) terms.push(`${s.screen_inch} inch`);
  return terms;
}

/** Inversa de `specsToTerms`; entiende también los formatos antiguos ("16GB", "1TB", "16 inch"). */
export function termsToSpecs(terms: string[]): RuleSpecs {
  const out: RuleSpecs = { ram_gb: null, storage_gb: null, screen_inch: null, ram_min: false, storage_min: false };
  for (const raw of terms) {
    const t = raw.trim().toLowerCase();
    let m: RegExpMatchArray | null;
    if ((m = t.match(/^(\d+)\s?gb(\+)? ram$/))) {
      out.ram_gb = Number(m[1]);
      out.ram_min = Boolean(m[2]);
    } else if ((m = t.match(/^(\d+(?:\.\d+)?)\s?(gb|tb)(\+)? ssd$/))) {
      out.storage_gb = m[2] === "tb" ? Number(m[1]) * 1024 : Number(m[1]);
      out.storage_min = Boolean(m[3]);
    } else if ((m = t.match(/^(\d+(?:\.\d+)?)\s?(?:inch|in)$/))) out.screen_inch = Number(m[1]);
    else if ((m = t.match(/^(\d+)\s?(gb|tb)$/))) {
      const gb = m[2] === "tb" ? Number(m[1]) * 1024 : Number(m[1]);
      if (m[2] === "gb" && gb <= 128) out.ram_gb = gb;
      else out.storage_gb = gb;
    }
  }
  return out;
}
