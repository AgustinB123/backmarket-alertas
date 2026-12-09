/** Listing tal como lo produce la PoC (debug/poc-results.json). */
export interface RawListing {
  title: string;
  priceUsd: number | null;
  condition: string | null;
  url: string;
  productId: string | null;
}

/**
 * Specs tal como las informa `/product-page/.../pickers` (label del ítem `selected` de cada grupo).
 * Fuente de verdad: si un campo viene, `normalizeSpecs` lo usa antes que el regex. Se obtienen con `extractPickerSpecs()`.
 */
export interface PickerSpecs {
  /** Grupo `memory`: "16 GB" */
  memory?: string | null;
  /** Grupo `storage`: "512 GB" | "1000 GB" | "1 TB" */
  storage?: string | null;
  /** Grupo `processor_type_and_graphic_card`: "Apple M1 Pro 8-core - 14-core GPU" */
  processor?: string | null;
  /** Grupo `screen_size`: '14 "' */
  screenSize?: string | null;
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

// ---- Fase 3: filas que viajan entre servidor y web ----

export interface RuleRow extends AlertRule {
  id: string;
  created_at: string;
  listing_count: number;
  under_count: number; // listings con precio <= max_price_usd
}

export interface ListingRow {
  id: string;
  rule_id: string;
  search_query: string;
  max_price_usd: number;
  title: string;
  price_usd: number;
  condition: string | null;
  url: string;
  ram_gb: number | null;
  storage_gb: number | null;
  chip: string | null;
  screen_inch: number | null;
  cosmetic_note: string | null;
  last_notified_price_usd: number | null;
  first_seen_at: string;
  last_seen_at: string;
}

export interface ScanStatus {
  running: boolean;
  startedAt: string | null;
  finishedAt: string | null;
  steps: string[];
  error: string | null;
  upserted: number;
}
