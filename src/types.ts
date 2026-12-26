/** Listing tal como lo produce la PoC (debug/poc-results.json). */
export interface RawListing {
  title: string;
  priceUsd: number | null;
  condition: string | null;
  url: string;
  productId: string | null;
  /** Origen del dato: "pickers" (BFS de variantes) o "algolia" (hit de búsqueda). */
  source?: string;
  /** Specs del ítem `selected` de `/pickers` (fuente de verdad para normalizeSpecs). */
  pickerSpecs?: PickerSpecs;
  /** Nota cosmética heredada de la familia ("with sticker marks"...) cuando el título sale del slug y no la menciona. */
  cosmeticNote?: string | null;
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

/** Filtros de specs opcionales de una regla (null = no se exige). */
export interface RuleSpecs {
  ram_gb: number | null;
  storage_gb: number | null;
  screen_inch: number | null;
  /** true: la RAM es un mínimo ("32 GB o más", término "32GB+ RAM"); false/ausente: RAM exacta (comportamiento histórico). */
  ram_min?: boolean;
  /** true: el almacenamiento es un mínimo ("512GB+ SSD"). */
  storage_min?: boolean;
}

/** Cuerpo de alta/edición de una regla (lo que envía la web). */
export interface RuleInput extends RuleSpecs {
  search_query: string;
  excluded_terms: string[];
  max_price_usd: number;
  active: boolean;
}

/** Regla tal como se guarda en Neon (única tabla que persiste datos de usuario). */
export interface RuleRecord extends AlertRule, RuleSpecs {
  id: string;
  created_at: string;
}

/** Regla + conteos calculados sobre los últimos resultados del escaneo (no se guardan en la base). */
export interface RuleRow extends RuleRecord {
  listing_count: number;
  under_count: number; // resultados con precio <= max_price_usd
  scanned_at: string | null; // último escaneo de su búsqueda
}

/** Un resultado del escaneo evaluado contra una regla. Efímero: vive en memoria del servidor. */
export interface ListingRow {
  id: string; // `${ruleId}:${productId}:${grado}`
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
  scanned_at: string;
}

export interface ScanStatus {
  running: boolean;
  startedAt: string | null;
  finishedAt: string | null;
  steps: string[];
  error: string | null;
  /** Resultados leídos y evaluados en el último escaneo. */
  matched: number;
  /** Resultado del envío de alertas de Telegram tras el escaneo (null si no se llegó a ejecutar). */
  alerts: AlertSummary | null;
  /** Anomalías de salud detectadas en la pasada (truncado, caída fuerte vs corridas previas, HTTP 200 sin resultados...). */
  health?: Anomaly[];
  /** Línea de cobertura por search_query (productos revisados, truncado...), la misma que va en el resumen de Telegram. */
  coverage?: Record<string, string>;
  /** Búsquedas que fallaron en esta pasada (las demás siguen y envían su resumen). */
  failures?: QueryFailure[];
}

/** Clasificación del resultado de una búsqueda de la PoC. */
export type PocOutcome = "ok" | "partial" | "blocked" | "no-results" | "network-error" | "launch-failed" | "profile-locked" | "timeout" | "crash";

export interface QueryFailure {
  query: string;
  kind: PocOutcome;
  message: string;
}

export interface Anomaly {
  /** Código estable (sirve para no repetir el mismo aviso): "truncated", "drop", "no-results"... */
  code: string;
  /** hard = la pasada falló para esa búsqueda; soft = la pasada sirve pero algo anda raro. */
  severity: "hard" | "soft";
  query?: string;
  message: string;
}

export interface AlertSummary {
  telegram: "enviadas" | "no-configurado" | "error" | "simulado";
  candidates: number;
  sent: number;
  failed: number;
  skippedAlreadyNotified: number;
  deferred: number;
  /** Mensajes de resumen enviados (uno por regla). */
  digests?: number;
  /** Resúmenes cuyo envío falló (aunque no tuvieran novedades). */
  digestErrors?: number;
  error: string | null;
}

// ---- Fase 4: alertas ----

/** Entrada del registro anti-spam (`alert_logs`). */
export interface AlertLogEntry {
  rule_id: string;
  external_id: string;
  title: string;
  url: string;
  condition: string | null;
  cosmetic_note: string | null;
  price_usd: number;
  max_price_usd: number;
  status: "sent" | "failed";
  error?: string | null;
}
