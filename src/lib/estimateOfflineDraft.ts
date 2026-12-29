import type { Estimate, LineItem } from "@/types/estimator";

export interface OfflineEstimateDraft {
  estimateId: string;
  baseEstimate: Estimate;
  formData?: Partial<Estimate>;
  lineItems: LineItem[];
  baseLineIds: string[];
  savedAt: number;
}

const keyFor = (estimateId: string) => `electricpmr:estimate-draft:${estimateId}`;

export const readOfflineEstimateDraft = (estimateId: string): OfflineEstimateDraft | null => {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(keyFor(estimateId));
    if (!raw) return null;
    const value = JSON.parse(raw) as OfflineEstimateDraft;
    if (!value || value.estimateId !== estimateId || !value.baseEstimate || !Array.isArray(value.lineItems)) return null;
    return value;
  } catch {
    return null;
  }
};

export const writeOfflineEstimateDraft = (args: {
  estimate: Estimate;
  formData?: Partial<Estimate>;
  lineItems?: LineItem[];
}) => {
  if (typeof window === "undefined") return;
  const { estimate, formData, lineItems } = args;
  const existing = readOfflineEstimateDraft(estimate.id);
  const baseEstimate = existing?.baseEstimate || estimate;
  const baseLineIds = existing?.baseLineIds || (estimate.line_items || []).map((item) => item.id);
  const next: OfflineEstimateDraft = {
    estimateId: estimate.id,
    baseEstimate,
    formData: { ...(existing?.formData || {}), ...(formData || {}) },
    lineItems: lineItems || existing?.lineItems || estimate.line_items || [],
    baseLineIds,
    savedAt: Date.now(),
  };
  try {
    window.localStorage.setItem(keyFor(estimate.id), JSON.stringify(next));
    window.dispatchEvent(new CustomEvent("estimate-offline-draft", { detail: { estimateId: estimate.id, savedAt: next.savedAt } }));
  } catch {
    // Storage may be disabled or full; the live editor still remains usable.
  }
};

export const clearOfflineEstimateDraft = (estimateId: string) => {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(keyFor(estimateId));
    window.dispatchEvent(new CustomEvent("estimate-offline-draft", { detail: { estimateId, cleared: true } }));
  } catch {
    // Ignore storage cleanup failures.
  }
};

export const clearOfflineEstimateFormData = (estimateId: string) => {
  const draft = readOfflineEstimateDraft(estimateId);
  if (!draft) return;
  if (!hasOfflineLineChanges(draft)) {
    clearOfflineEstimateDraft(estimateId);
    return;
  }
  try {
    const updated = { ...draft, formData: {}, savedAt: Date.now() };
    window.localStorage.setItem(keyFor(estimateId), JSON.stringify(updated));
    window.dispatchEvent(new CustomEvent("estimate-offline-draft", { detail: { estimateId, savedAt: updated.savedAt } }));
  } catch {
    // Ignore storage cleanup failures.
  }
};

export const applyOfflineEstimateDraft = (estimate: Estimate, draft: OfflineEstimateDraft): Estimate => ({
  ...estimate,
  ...(draft.formData || {}),
  line_items: hasOfflineLineChanges(draft) ? draft.lineItems : estimate.line_items || [],
});

const lineFields = [
  "position", "item_type", "item_code", "description", "comment", "unit", "quantity", "unit_price",
  "labor_hours", "labor_rate", "cost_price", "markup_pct", "discount_pct", "tax_pct",
] as const;

export const hasOfflineLineChanges = (draft: OfflineEstimateDraft) => {
  const baseIds = new Set(draft.baseLineIds);
  const baseItems = new Map((draft.baseEstimate.line_items || []).map((item) => [item.id, item]));
  if (draft.lineItems.length !== draft.baseLineIds.length) return true;
  return draft.lineItems.some((item) => {
    if (!baseIds.has(item.id)) return true;
    const base = baseItems.get(item.id);
    return !base || lineFields.some((field) => base[field] !== item[field]);
  });
};
