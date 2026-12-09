import type { PickerSpecs } from "./types.js";

/** Forma mínima de la respuesta de `/product-page/products/{uuid}/pickers` que usamos. */
export interface PickersResponse {
  pickerGroups?: {
    id: string;
    items: { label: string; productId?: string; selected?: boolean; available?: boolean }[];
  }[];
}

/** Grupos de `pickers` -> campo de `PickerSpecs`. */
const GROUP_TO_FIELD: Record<string, keyof PickerSpecs> = {
  memory: "memory",
  storage: "storage",
  processor_type_and_graphic_card: "processor",
  screen_size: "screenSize",
};

/**
 * Extrae de una respuesta de `pickers` las specs del producto `productId`:
 * el ítem `selected` de cada grupo (o, si no hay, el que tenga ese `productId` y sea único).
 * Los campos ausentes quedan `undefined` y `normalizeSpecs` cae al regex.
 */
export function extractPickerSpecs(resp: PickersResponse | null | undefined, productId?: string): PickerSpecs {
  const out: PickerSpecs = {};
  for (const g of resp?.pickerGroups ?? []) {
    const field = GROUP_TO_FIELD[g.id];
    if (!field) continue;
    const items = g.items ?? [];
    const item = items.find((i) => i.selected) ?? (productId ? items.find((i) => i.productId === productId) : undefined);
    if (item?.label?.trim()) out[field] = item.label.trim();
  }
  return out;
}
