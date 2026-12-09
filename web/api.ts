import type { AlertRule, ListingRow, RuleRow, ScanStatus } from "../src/types";

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, { ...init, headers: { "content-type": "application/json", ...init?.headers } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok && res.status !== 409) throw new Error((body as { error?: string }).error ?? `Error ${res.status}`);
  return body as T;
}

export type RuleInput = Omit<AlertRule, "id">;

export const api = {
  rules: () => call<RuleRow[]>("/api/rules"),
  createRule: (r: RuleInput) => call<RuleRow>("/api/rules", { method: "POST", body: JSON.stringify(r) }),
  updateRule: (id: string, r: RuleInput) => call<RuleRow>(`/api/rules/${id}`, { method: "PUT", body: JSON.stringify(r) }),
  deleteRule: (id: string) => call<{ ok: true }>(`/api/rules/${id}`, { method: "DELETE", body: "{}" }),
  listings: (ruleId: string, onlyUnder: boolean) =>
    call<ListingRow[]>(`/api/listings?${new URLSearchParams({ ...(ruleId ? { ruleId } : {}), ...(onlyUnder ? { onlyUnder: "1" } : {}) })}`),
  scanStatus: () => call<ScanStatus>("/api/scan"),
  startScan: () => call<ScanStatus>("/api/scan", { method: "POST", body: "{}" }),
};
