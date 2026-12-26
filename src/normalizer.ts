import type { NormalizedSpecs, PickerSpecs, RawListing, SpecSource } from "./types.js";

const VALID_RAM = new Set([4, 8, 16, 18, 24, 32, 36, 48, 64, 96, 128]);

/** Slug de `/en-us/p/{slug}/{uuid}`; null si la URL no tiene ese formato. */
export function slugFromUrl(url: string): string | null {
  return url.match(/\/p\/([^/?]+)/)?.[1] ?? null;
}

/** Minúsculas, separadores unificados a espacio: "SSD-512GB" -> "ssd 512gb". */
export function normalizeText(s: string): string {
  return s.toLowerCase().replace(/[-_/,()"]/g, " ").replace(/\s+/g, " ").trim();
}

/** Texto de búsqueda de un listing: título + slug, normalizados. */
export function haystack(l: Pick<RawListing, "title" | "url">): string {
  return normalizeText(`${l.title} ${slugFromUrl(l.url) ?? ""}`);
}

/** Back Market informa 1 TB como "1000 GB"; se normaliza a potencias de 2 (1024, 2048...). */
function toStorageGb(value: number, unit: string | undefined): number {
  const gb = unit?.toLowerCase() === "tb" ? value * 1024 : value;
  return gb >= 1000 && gb % 1000 === 0 ? (gb / 1000) * 1024 : gb;
}

function parseStorageLabel(label: string): number | null {
  const m = label.toLowerCase().match(/(\d+(?:\.\d+)?)\s*(gb|tb)/);
  return m ? toStorageGb(Number(m[1]), m[2]) : null;
}

export function parseChip(text: string): string | null {
  const t = normalizeText(text);
  // Prefiere "m1 pro/max/ultra" en cualquier parte (títulos "Ugly ... (M1 series)" + slug "m1-pro"); si no, el chip base.
  const m = t.match(/\bm([1-9]) (pro|max|ultra)\b/) ?? t.match(/\bm([1-9])\b/);
  if (!m) return null;
  return `M${m[1]}${m[2] ? " " + m[2][0].toUpperCase() + m[2].slice(1) : ""}`;
}

function parseScreen(text: string): number | null {
  const t = normalizeText(text);
  let m = t.match(/\b(\d{2,3}(?:\.\d)?)\s?inch\b/);
  if (m) {
    const v = Number(m[1]);
    if (v >= 100) return v === 142 ? 14 : v === 162 ? 16 : v / 10; // "142-inch" = 14.2"
    return v;
  }
  m = t.match(/macbook (?:pro|air)(?: with sticker marks)? (1[1-7])\b/); // slugs tipo "macbook-pro-14-silver-2021"
  return m ? Number(m[1]) : null;
}

function parseRam(text: string): number | null {
  const t = normalizeText(text);
  const candidates = [
    /\b(\d{1,3})\s?gb ram\b/, // "16gb ram"
    /\bram (\d{1,3})\s?gb\b/,
    /\bgpu (\d{1,3}) (?:standard|nano|retina|display)\b/, // slug derivado: "...-gpu-16-standard-display" (RAM sin "GB")
    /\bgpu (\d{1,3}) (?:\d{3,4}|ssd)\b/,
  ];
  for (const re of candidates) {
    const n = Number(t.match(re)?.[1]);
    if (VALID_RAM.has(n)) return n;
  }
  // Último recurso: "NNgb" suelto que no sea almacenamiento (junto a "ssd").
  for (const m of t.matchAll(/\b(\d{1,3})\s?gb\b(?! ?ssd)/g)) {
    const before = t.slice(Math.max(0, m.index! - 4), m.index!);
    if (/ssd $/.test(before)) continue;
    if (VALID_RAM.has(Number(m[1]))) return Number(m[1]);
  }
  return null;
}

function parseStorage(text: string): number | null {
  const t = normalizeText(text);
  let m = t.match(/\bssd (\d+(?:\.\d)?)\s?(gb|tb)?\b/) ?? t.match(/\b(\d+(?:\.\d)?)\s?(gb|tb) ssd\b/);
  if (!m) m = t.match(/\b(\d{3,4}) ssd\b/); // slug: "512-ssd", "1000-ssd"
  if (!m) return null;
  const v = Number(m[1]);
  const unit = m[2] ?? (v <= 8 ? "tb" : "gb");
  return toStorageGb(v, unit);
}

/** Notas cosméticas especiales de Back Market. NO implican descarte: solo se informan. */
export function parseCosmeticNote(text: string): string | null {
  const t = normalizeText(text);
  const notes = [/\bugly\b/.test(t) && "ugly", /\bwith sticker marks\b/.test(t) && "with sticker marks"].filter(Boolean);
  return notes.length ? notes.join(", ") : null;
}

/**
 * Normaliza specs. Prioridad por campo: `pickers` (fuente de verdad) → regex sobre título/slug.
 */
export function normalizeSpecs(listing: Pick<RawListing, "title" | "url" | "cosmeticNote">, pickers?: PickerSpecs): NormalizedSpecs {
  const text = `${listing.title} ${slugFromUrl(listing.url) ?? ""}`;
  const pick = <T>(fromPickers: T | null | undefined, fromRegex: () => T | null): [T | null, SpecSource] => {
    if (fromPickers != null) return [fromPickers, "pickers"];
    const r = fromRegex();
    return r != null ? [r, "regex"] : [null, null];
  };
  // Un label de pickers vacío o ilegible (null) cae al regex; no se inventan valores.
  const [ram_gb, sRam] = pick(pickers?.memory ? parseStorageLabel(pickers.memory) : null, () => parseRam(text));
  const [storage_gb, sSto] = pick(pickers?.storage ? parseStorageLabel(pickers.storage) : null, () => parseStorage(text));
  const [chip, sChip] = pick(pickers?.processor ? parseChip(pickers.processor) : null, () => parseChip(text));
  const [screen_inch, sScr] = pick(
    pickers?.screenSize ? parseScreen(pickers.screenSize.replace(/\s?"/, " inch")) : null,
    () => parseScreen(text),
  );
  // La nota del título manda; si el título salió del slug (no la menciona), se usa la heredada de la familia (CLAUDE.md: mostrarla siempre).
  const cosmetic_note = parseCosmeticNote(text) ?? (listing.cosmeticNote?.trim() || null);
  return { ram_gb, storage_gb, chip, screen_inch, cosmetic_note, sources: { ram_gb: sRam, storage_gb: sSto, chip: sChip, screen_inch: sScr } };
}

/** RAM (GB) deducida de un slug de producto ("...-32gb-ram-..." o "...-gpu-32-standard-display"); null si no se reconoce. */
export function ramFromSlug(slug: string): number | null {
  return parseRam(slug.replace(/-/g, " "));
}
