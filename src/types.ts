/** Listing tal como lo produce la PoC (debug/poc-results.json). */
export interface RawListing {
  title: string;
  priceUsd: number | null;
  condition: string | null;
  url: string;
  productId: string | null;
}

/** Specs tal como las informa `/product-page/.../pickers` (labels de los grupos del producto seleccionado). */
export interface PickerSpecs {
  memory?: string; // "16 GB"
  storage?: string; // "512 GB" | "1000 GB" | "1 TB"
  processor?: string; // "Apple M1 Pro 8-core - 14-core GPU"
  screenSize?: string; // '14 "'
}

export type SpecSource = "pickers" | "regex" | null;

export interface NormalizedSpecs {
  ram_gb: number | null;
  storage_gb: number | null;
  chip: string | null; // "M1 Pro"
  screen_inch: number | null;
  /** Nota cosmética del título: "ugly", "with sticker marks" (o ambas, separadas por coma). */
  cosmetic_note: string | null;
  sources: Record<"ram_gb" | "storage_gb" | "chip" | "screen_inch", SpecSource>;
}

export interface AlertRule {
  id?: string;
  search_query: string;
  required_terms: string[];
  excluded_terms: string[];
  max_price_usd: number;
  active: boolean;
}

export interface MatchResult {
  matches: boolean;
  reasons: string[]; // por qué NO coincide (vacío si coincide)
  withinPrice: boolean;
  shouldNotify: boolean;
}
