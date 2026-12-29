import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { getWorkerApiUrl, supabase } from "@/integrations/supabase/client";
import type { Tables, TablesInsert, TablesUpdate } from "@/integrations/supabase/types";
import { EDITABLE_STATUSES, Estimate, EstimateStatus, LineItem, LineItemPreset, calculateLineTotal } from "@/types/estimator";
import { useToast } from "@/hooks/use-toast";
import type { CatalogCsvItem } from "@/lib/catalogCsv";
import {
  applyOfflineEstimateDraft,
  clearOfflineEstimateDraft,
  hasOfflineLineChanges,
  readOfflineEstimateDraft,
  writeOfflineEstimateDraft,
} from "@/lib/estimateOfflineDraft";

type CatalogItemRow = Tables<"catalog_items">;
type CatalogItemInsert = TablesInsert<"catalog_items">;
type CatalogItemUpdate = TablesUpdate<"catalog_items">;
type EstimateRow = Tables<"estimates">;
type EstimateInsert = TablesInsert<"estimates">;
type EstimateUpdate = TablesUpdate<"estimates">;
type EstimateLineItemRow = Tables<"estimate_line_items">;
type EstimateLineItemInsert = TablesInsert<"estimate_line_items">;
type EstimateLineItemUpdate = TablesUpdate<"estimate_line_items">;
type QueryContext = { previous: EstimateCache | undefined; estimateId: string };

const isNetworkUnavailable = (error: unknown) => {
  const details = error && typeof error === "object" ? error as { message?: unknown; status?: unknown } : null;
  const message = error instanceof Error ? error.message : details?.message;
  const status = Number(details?.status);
  return (typeof navigator !== "undefined" && !navigator.onLine)
    || (typeof message === "string" && /fetch|network|connection|offline|timeout|load failed/i.test(message))
    || [0, 502, 503, 504].includes(status);
};

type CatalogItemInput = {
  name: string;
  description: string;
  unit: string;
  base_price: number;
  market_min?: number | null;
  market_max?: number | null;
  category: string;
  tags?: string[];
  synonyms?: string[];
  complexity?: "low" | "medium" | "high";
  popularity_score?: number;
  calc_default?: string;
  special_type?: "height_markup" | "dismantle_percent" | "emergency_contract" | null;
};

type LineItemInput = Partial<LineItem> & {
  catalog_item_id?: string | null;
  comment?: string;
};

const normalizeCategoryKey = (value: string | null | undefined) => {
  if (!value) return "other";
  const v = value.toLowerCase();
  if (v.includes("розет")) return "sockets";
  if (v.includes("освещ") || v.includes("свет")) return "lighting";
  if (v.includes("кабел") || v.includes("провод") || v.includes("штроб")) return "cable";
  if (v.includes("щит") || v.includes("зазем") || v.includes("ввод")) return "panels";
  if (v.includes("улиц") || v.includes("фасад") || v.includes("транше")) return "outdoor";
  if (v.includes("дополн") || v.includes("авар") || v.includes("демонтаж") || v.includes("высот")) return "additional";
  return "other";
};

const jsonArrayToStringArray = (value: unknown): string[] => {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
};

const mapCatalogRowToPreset = (row: CatalogItemRow): LineItemPreset => ({
  id: row.id,
  name: row.name,
  item_type: row.special_type ? "other" : "service",
  item_code: undefined,
  description: row.description || row.name,
  unit: row.unit || "шт",
  quantity: 1,
  unit_price: row.base_price ?? 0,
  base_price: row.base_price ?? 0,
  labor_hours: 0,
  labor_rate: 0,
  cost_price: 0,
  markup_pct: 0,
  category: row.category,
  category_key: normalizeCategoryKey(row.category),
  tags: jsonArrayToStringArray(row.tags),
  synonyms: jsonArrayToStringArray(row.synonyms),
  keywords: [...jsonArrayToStringArray(row.tags), ...jsonArrayToStringArray(row.synonyms)],
  complexity: row.complexity === "high" || row.complexity === "medium" ? row.complexity : "low",
  popularity_score: row.popularity_score ?? 0,
  popular: (row.popularity_score ?? 0) >= 8,
  market_min: row.market_min,
  market_max: row.market_max,
  special_type:
    row.special_type === "height_markup" || row.special_type === "dismantle_percent" || row.special_type === "emergency_contract"
      ? row.special_type
      : undefined,
  calc_default: row.calc_default || "piece",
  source: "custom",
  is_active: !row.is_hidden,
});

const calculateEstimateTotals = (estimate: Estimate, lineItems: LineItem[]) => {
  const subtotal = lineItems.reduce((sum, item) => sum + (item.line_total || 0), 0);
  const globalDiscountPct = estimate.global_discount_pct || 0;
  const globalDiscountAmount = estimate.global_discount_amount || 0;
  const globalTaxPct = estimate.global_tax_pct || 0;
  const extraFees = estimate.extra_fees || 0;
  const depositPct = estimate.deposit_pct || 0;
  const depositAmount = estimate.deposit_amount || 0;

  const globalDiscount = Math.max(subtotal * (globalDiscountPct / 100), globalDiscountAmount);
  const taxBase = subtotal - globalDiscount;
  const taxAmount = taxBase * (globalTaxPct / 100);
  const total = taxBase + taxAmount + extraFees;
  const deposit = Math.max(total * (depositPct / 100), depositAmount);
  const balanceDue = total - deposit;

  return {
    subtotal: Math.round(subtotal * 100) / 100,
    tax_amount: Math.round(taxAmount * 100) / 100,
    total: Math.round(total * 100) / 100,
    deposit_amount: Math.round(deposit * 100) / 100,
    balance_due: Math.round(balanceDue * 100) / 100,
  };
};

const mapEstimateRow = (row: EstimateRow): Estimate => row as unknown as Estimate;
const mapLineItemRow = (row: EstimateLineItemRow): LineItem => {
  const item = row as unknown as LineItem;
  return {
    ...item,
    line_total: typeof item.line_total === 'number' ? item.line_total : calculateLineTotal(item)
  };
};

export type EstimateListFilter = "all" | "draft" | "sent" | "approved" | "in_progress" | "completed";

const ESTIMATE_LIST_STATUS_GROUPS: Record<Exclude<EstimateListFilter, "all">, EstimateStatus[]> = {
  draft: ["draft"],
  sent: ["sent", "viewed"],
  approved: ["approved", "pending_prepayment", "prepayment_received"],
  in_progress: ["in_progress"],
  completed: ["completed", "closed", "rejected", "converted"],
};

export function useEstimates(options: {
  search?: string;
  status?: EstimateListFilter;
  page?: number;
  pageSize?: number;
} = {}) {
  const { search = "", status = "all", page = 0, pageSize = 25 } = options;
  return useQuery({
    queryKey: ["estimates", { search, status, page, pageSize }],
    queryFn: async () => {
      let query = supabase
        .from("estimates")
        .select("id,estimate_number,title,client_name,client_email,client_phone,status,total,currency,created_at,project_id", { count: "exact" })
        .order("created_at", { ascending: false });

      const normalizedSearch = search.trim().replace(/[,%()]/g, " ").replace(/\s+/g, " ");
      if (normalizedSearch) {
        const term = `%${normalizedSearch}%`;
        query = query.or(`estimate_number.ilike.${term},client_name.ilike.${term},client_email.ilike.${term},client_phone.ilike.${term},title.ilike.${term}`);
      }
      if (status !== "all") query = query.in("status", ESTIMATE_LIST_STATUS_GROUPS[status]);

      const start = page * pageSize;
      const { data, error, count } = await query.range(start, start + pageSize - 1);

      if (error) throw error;
      return { items: (data || []).map((row) => mapEstimateRow(row as EstimateRow)), total: count || 0 };
    },
    placeholderData: (previousData) => previousData,
  });
}

export function useProjectEstimates(projectId: string | undefined, objectId?: string) {
  return useQuery({
    queryKey: ["project-estimates", projectId, objectId || "all"],
    queryFn: async () => {
      if (!projectId) return [] as Estimate[];

      const { data, error } = objectId
        ? await supabase
            .from("estimates")
            .select("*")
            .eq("project_id", projectId)
            .eq("object_id", objectId)
            .order("created_at", { ascending: false })
        : await supabase
            .from("estimates")
            .select("*")
            .eq("project_id", projectId)
            .order("created_at", { ascending: false });

      if (error) throw error;
      return (data || []).map(mapEstimateRow);
    },
    enabled: !!projectId,
  });
}

export function useEstimate(id: string | undefined) {
  return useQuery({
    queryKey: ["estimate", id],
    queryFn: async () => {
      if (!id) return null;
      const offlineDraft = readOfflineEstimateDraft(id);
      try {
        const { data: estimate, error } = await supabase
          .from("estimates")
          .select("*")
          .eq("id", id)
          .maybeSingle();

        if (error) throw error;
        if (!estimate) return offlineDraft ? applyOfflineEstimateDraft(offlineDraft.baseEstimate, offlineDraft) : null;

        const { data: lineItems, error: lineError } = await supabase
          .from("estimate_line_items")
          .select("*")
          .eq("estimate_id", id)
          .order("position", { ascending: true });

        if (lineError) throw lineError;

        const result = {
          ...mapEstimateRow(estimate),
          line_items: (lineItems || []).map(mapLineItemRow),
        };
        const remoteUpdatedAt = Date.parse(estimate.updated_at || "");
        return offlineDraft && (!Number.isFinite(remoteUpdatedAt) || offlineDraft.savedAt > remoteUpdatedAt)
          ? applyOfflineEstimateDraft(result, offlineDraft)
          : result;
      } catch (error) {
        if (offlineDraft) return applyOfflineEstimateDraft(offlineDraft.baseEstimate, offlineDraft);
        throw error;
      }
    },
    enabled: !!id,
  });
}

const getLineItemSyncPayload = (item: LineItem): EstimateLineItemUpdate => ({
  position: item.position,
  item_type: item.item_type,
  item_code: item.item_code || null,
  description: item.description,
  comment: item.comment || null,
  unit: item.unit,
  quantity: item.quantity,
  unit_price: item.unit_price,
  labor_hours: item.labor_hours,
  labor_rate: item.labor_rate,
  cost_price: item.cost_price,
  markup_pct: item.markup_pct,
  discount_pct: item.discount_pct,
  tax_pct: item.tax_pct,
});

export async function syncOfflineEstimateDraft(estimateId: string) {
  if (typeof navigator !== "undefined" && !navigator.onLine) return false;
  const draft = readOfflineEstimateDraft(estimateId);
  if (!draft) return true;

  const { data: remoteEstimate, error: estimateError } = await supabase
    .from("estimates")
    .select("*")
    .eq("id", estimateId)
    .maybeSingle();
  if (estimateError) throw estimateError;
  if (!remoteEstimate) throw new Error("Смета не найдена на сервере");

  const formData = { ...(draft.formData || {}) } as Record<string, unknown>;
  if (!EDITABLE_STATUSES.includes(remoteEstimate.status as EstimateStatus)) {
    const paymentMethod = formData.payment_method;
    const paymentRecipient = formData.payment_recipient;
    Object.keys(formData).forEach((key) => delete formData[key]);
    if (paymentMethod !== undefined) formData.payment_method = paymentMethod;
    if (paymentRecipient !== undefined) formData.payment_recipient = paymentRecipient;
  }
  if (Object.keys(formData).length) {
    const { error } = await supabase.from("estimates").update(formData as EstimateUpdate).eq("id", estimateId);
    if (error) throw error;
  }

  if (hasOfflineLineChanges(draft)) {
    if (!EDITABLE_STATUSES.includes(remoteEstimate.status as EstimateStatus)) {
      throw new Error("Смета заблокирована. Локальные изменения строк сохранены на устройстве для проверки.");
    }
    const originalIds = new Set(draft.baseLineIds);
    const localIds = new Set(draft.lineItems.map((item) => item.id));
    const removedIds = [...originalIds].filter((lineId) => !localIds.has(lineId));
    for (const lineId of removedIds) {
      const { error } = await supabase.from("estimate_line_items").delete().eq("id", lineId).eq("estimate_id", estimateId);
      if (error) throw error;
    }
    for (const item of draft.lineItems) {
      const payload = getLineItemSyncPayload(item);
      if (originalIds.has(item.id)) {
        const { error } = await supabase.from("estimate_line_items").update(payload).eq("id", item.id).eq("estimate_id", estimateId);
        if (error) throw error;
      } else {
        const insertPayload = { ...payload, id: item.id, estimate_id: estimateId } as EstimateLineItemInsert;
        const { error } = await supabase.from("estimate_line_items").upsert(insertPayload, { onConflict: "id" });
        if (error) throw error;
      }
    }
  }
  clearOfflineEstimateDraft(estimateId);
  return true;
}

export function useLineItemPresets() {
  return useQuery({
    queryKey: ["line-item-presets"],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("catalog_items")
        .select("*")
        .eq("is_hidden", false)
        .order("name", { ascending: true });
      if (error) throw error;
      return (data || []).map((item) => mapCatalogRowToPreset(item as CatalogItemRow));
    },
  });
}

export function useHiddenLineItemPresets() {
  return useQuery({
    queryKey: ["line-item-presets", "hidden"],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("catalog_items")
        .select("*")
        .eq("is_hidden", true)
        .order("name", { ascending: true });
      if (error) throw error;
      return (data || []).map((item) => mapCatalogRowToPreset(item as CatalogItemRow));
    },
  });
}

export function useCreateCatalogItem() {
  const queryClient = useQueryClient();
  const { toast } = useToast();

  return useMutation({
    mutationFn: async (item: CatalogItemInput) => {
      if (!item.name.trim()) throw new Error("Название позиции обязательно");
      if (item.base_price < 0) throw new Error("Цена не может быть отрицательной");

      const payload: CatalogItemInsert = {
        name: item.name.trim(),
        description: item.description || null,
        unit: item.unit || "шт",
        base_price: item.base_price,
        market_min: item.market_min ?? null,
        market_max: item.market_max ?? null,
        category: item.category || "Прочее",
        tags: item.tags || [],
        synonyms: item.synonyms || [],
        complexity: item.complexity || "low",
        popularity_score: item.popularity_score || 0,
        is_hidden: false,
        calc_default: item.calc_default || null,
        special_type: item.special_type || null,
      };
      const { data, error } = await supabase.from("catalog_items").insert(payload).select().single();
      if (error) throw error;
      return String((data as CatalogItemRow).id);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["line-item-presets"] });
      queryClient.invalidateQueries({ queryKey: ["line-item-presets", "hidden"] });
      toast({ title: "Позиция каталога создана" });
    },
    onError: (error) => {
      toast({ title: "Ошибка", description: error.message, variant: "destructive" });
    },
  });
}

export function useUpdateCatalogItem() {
  const queryClient = useQueryClient();
  const { toast } = useToast();

  return useMutation({
    mutationFn: async ({ id, ...updates }: Partial<CatalogItemInput> & { id: string }) => {
      if (updates.name !== undefined && !updates.name.trim()) {
        throw new Error("Название позиции обязательно");
      }

      const payload: CatalogItemUpdate = {
        ...(updates.name !== undefined ? { name: updates.name.trim() } : {}),
        ...(updates.description !== undefined ? { description: updates.description || null } : {}),
        ...(updates.unit !== undefined ? { unit: updates.unit || "шт" } : {}),
        ...(updates.base_price !== undefined ? { base_price: updates.base_price } : {}),
        ...(updates.market_min !== undefined ? { market_min: updates.market_min } : {}),
        ...(updates.market_max !== undefined ? { market_max: updates.market_max } : {}),
        ...(updates.category !== undefined ? { category: updates.category || "Прочее" } : {}),
        ...(updates.tags !== undefined ? { tags: updates.tags } : {}),
        ...(updates.synonyms !== undefined ? { synonyms: updates.synonyms } : {}),
        ...(updates.complexity !== undefined ? { complexity: updates.complexity } : {}),
        ...(updates.popularity_score !== undefined ? { popularity_score: updates.popularity_score } : {}),
        ...(updates.calc_default !== undefined ? { calc_default: updates.calc_default || null } : {}),
        ...(updates.special_type !== undefined ? { special_type: updates.special_type || null } : {}),
      };
      const { error } = await supabase.from("catalog_items").update(payload).eq("id", id);
      if (error) throw error;
      return id;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["line-item-presets"] });
      queryClient.invalidateQueries({ queryKey: ["line-item-presets", "hidden"] });
      toast({ title: "Позиция каталога обновлена" });
    },
    onError: (error) => {
      toast({ title: "Ошибка", description: error.message, variant: "destructive" });
    },
  });
}

export function useHideCatalogItem() {
  const queryClient = useQueryClient();
  const { toast } = useToast();

  return useMutation({
    mutationFn: async ({ id, hidden }: { id: string; hidden: boolean }) => {
      const { error } = await supabase.from("catalog_items").update({ is_hidden: hidden }).eq("id", id);
      if (error) throw error;
      return id;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["line-item-presets"] });
      queryClient.invalidateQueries({ queryKey: ["line-item-presets", "hidden"] });
      toast({ title: "Статус позиции обновлен" });
    },
    onError: (error) => {
      toast({ title: "Ошибка", description: error.message, variant: "destructive" });
    },
  });
}

export function useDeleteCatalogItem() {
  const queryClient = useQueryClient();
  const { toast } = useToast();

  return useMutation({
    mutationFn: async (id: string) => {
      const { error } = await supabase.from("catalog_items").delete().eq("id", id);
      if (error) throw error;
      return id;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["line-item-presets"] });
      queryClient.invalidateQueries({ queryKey: ["line-item-presets", "hidden"] });
      toast({ title: "Позиция удалена из каталога" });
    },
    onError: (error) => {
      toast({ title: "Ошибка", description: error.message, variant: "destructive" });
    },
  });
}

/** Imports reviewed price rows into the shared catalog, skipping existing names. */
export function useImportCatalogItems() {
  const queryClient = useQueryClient();
  const { toast } = useToast();

  return useMutation({
    mutationFn: async (items: CatalogCsvItem[]) => {
      if (items.length > 500) throw new Error("За один раз можно импортировать не больше 500 позиций.");
      const { data: existing, error: existingError } = await supabase.from("catalog_items").select("name");
      if (existingError) throw existingError;
      const names = new Set((existing || []).map((item) => String(item.name).trim().toLocaleLowerCase("ru-RU")));
      const payloads: CatalogItemInsert[] = [];
      let skipped = 0;

      for (const item of items) {
        const normalizedName = item.name.trim().toLocaleLowerCase("ru-RU");
        if (!normalizedName || names.has(normalizedName)) {
          skipped++;
          continue;
        }
        names.add(normalizedName);
        payloads.push({
          name: item.name.trim(),
          description: item.description || null,
          category: item.category || "Прочее",
          unit: item.unit || "шт",
          base_price: item.base_price ?? 0,
          market_min: item.market_min ?? null,
          market_max: item.market_max ?? null,
          tags: item.tags || [],
          synonyms: item.synonyms || [],
          complexity: item.complexity || "low",
          popularity_score: item.popularity_score || 0,
          calc_default: item.calc_default || "piece",
          is_hidden: false,
        });
      }

      if (payloads.length) {
        const { error } = await supabase.from("catalog_items").insert(payloads);
        if (error) throw error;
      }
      return { imported: payloads.length, skipped };
    },
    onSuccess: ({ imported, skipped }) => {
      queryClient.invalidateQueries({ queryKey: ["line-item-presets"] });
      queryClient.invalidateQueries({ queryKey: ["line-item-presets", "hidden"] });
      toast({ title: "Импорт прайса завершён", description: `Добавлено: ${imported}; пропущено совпадений: ${skipped}` });
    },
    onError: (error) => {
      toast({ title: "Не удалось импортировать прайс", description: error.message, variant: "destructive" });
    },
  });
}

export function useBulkUpdateCatalogPrices() {
  const queryClient = useQueryClient();
  const { toast } = useToast();

  return useMutation({
    mutationFn: async (updates: Array<{ id: string; base_price: number }>) => {
      if (!updates.length) return 0;
      if (updates.length > 1000) throw new Error("За одну операцию можно изменить не больше 1000 цен.");
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) throw new Error("Сессия истекла. Войдите в систему снова.");
      const response = await fetch(getWorkerApiUrl("/api/catalog/bulk-prices"), {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.access_token}` },
        body: JSON.stringify({ updates }),
      });
      const result = await response.json().catch(() => null) as { data?: { updated?: number }; error?: string } | null;
      if (!response.ok) throw new Error(typeof result?.error === "string" ? result.error : `Не удалось обновить цены (HTTP ${response.status}).`);
      return Number(result?.data?.updated || 0);
    },
    onSuccess: (updated) => {
      queryClient.invalidateQueries({ queryKey: ["line-item-presets"] });
      queryClient.invalidateQueries({ queryKey: ["line-item-presets", "hidden"] });
      toast({ title: "Цены обновлены", description: `Изменено позиций: ${updated}` });
    },
    onError: (error) => {
      toast({ title: "Не удалось обновить цены", description: error.message, variant: "destructive" });
    },
  });
}

/** Imports the old browser-only catalogue once, preserving the server catalogue as the source of truth. */
export function useImportLegacyCatalog() {
  const queryClient = useQueryClient();
  const { toast } = useToast();

  return useMutation({
    mutationFn: async (items: LineItemPreset[]) => {
      if (items.length > 500) throw new Error("Локальный каталог содержит больше 500 позиций и требует отдельной миграции");

      const { data: existing, error: existingError } = await supabase.from("catalog_items").select("name");
      if (existingError) throw existingError;
      const names = new Set((existing || []).map((item) => String(item.name).trim().toLocaleLowerCase()));
      let imported = 0;

      for (const item of items) {
        const name = item.name?.trim();
        if (!name || names.has(name.toLocaleLowerCase())) continue;
        const payload: CatalogItemInsert = {
          name,
          description: item.description || null,
          unit: item.unit || "шт",
          base_price: Number(item.base_price ?? item.unit_price ?? 0),
          market_min: item.market_min ?? null,
          market_max: item.market_max ?? null,
          category: item.category || "Прочее",
          tags: item.tags || [],
          synonyms: item.synonyms || [],
          complexity: item.complexity || "low",
          popularity_score: item.popularity_score || 0,
          is_hidden: item.is_active === false,
          calc_default: item.calc_default || null,
          special_type: item.special_type || null,
        };
        const { error } = await supabase.from("catalog_items").insert(payload);
        if (error) throw error;
        names.add(name.toLocaleLowerCase());
        imported++;
      }
      return imported;
    },
    onSuccess: (imported) => {
      queryClient.invalidateQueries({ queryKey: ["line-item-presets"] });
      queryClient.invalidateQueries({ queryKey: ["line-item-presets", "hidden"] });
      toast({ title: "Импорт завершён", description: imported ? `Добавлено позиций: ${imported}` : "Новых позиций не найдено" });
    },
    onError: (error) => {
      toast({ title: "Не удалось импортировать каталог", description: error.message, variant: "destructive" });
    },
  });
}

export function useCreateEstimate() {
  const queryClient = useQueryClient();
  const { toast } = useToast();

  return useMutation({
    mutationFn: async (estimate: Partial<Estimate>) => {
      const {
        data: { user },
      } = await supabase.auth.getUser();

      const insertData: EstimateInsert = {
        client_name: estimate.client_name || "Новый клиент",
        client_email: estimate.client_email,
        client_phone: estimate.client_phone,
        client_address: estimate.client_address,
        title: estimate.title,
        currency: estimate.currency || "RUB_PMR",
        request_id: estimate.request_id,
        project_id: estimate.project_id,
        object_id: estimate.object_id || null,
        valid_until: estimate.valid_until || new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().split("T")[0],
        created_by: user?.id,
      };

      const { data, error } = await supabase.from("estimates").insert(insertData).select().single();
      if (error) throw error;
      return mapEstimateRow(data as EstimateRow);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["estimates"] });
      toast({ title: "Смета создана" });
    },
    onError: (error) => {
      toast({ title: "Ошибка при создании сметы", description: error.message, variant: "destructive" });
    },
  });
}

export function useUpdateEstimate() {
  const queryClient = useQueryClient();
  const { toast } = useToast();

  return useMutation({
    mutationFn: async ({ id, ...updates }: Partial<Estimate> & { id: string }) => {
      const payload: EstimateUpdate = updates as EstimateUpdate;
      const { data, error } = await supabase.from("estimates").update(payload).eq("id", id).select().single();
      if (error) throw error;
      return mapEstimateRow(data as EstimateRow);
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ["estimates"] });
      queryClient.setQueryData<EstimateCache>(["estimate", data.id], (old) => old
        ? { ...old, ...data, line_items: old.line_items }
        : data);
      queryClient.invalidateQueries({ queryKey: ["estimate", data.id] });
    },
    onError: (error) => {
      toast({ title: "Ошибка при обновлении сметы", description: error.message, variant: "destructive" });
    },
  });
}

export function useDeleteEstimate() {
  const queryClient = useQueryClient();
  const { toast } = useToast();

  return useMutation({
    mutationFn: async (id: string) => {
      const { error } = await supabase.from("estimates").delete().eq("id", id);
      if (error) throw error;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["estimates"] });
      toast({ title: "Смета удалена" });
    },
    onError: (error) => {
      toast({ title: "Ошибка при удалении сметы", description: error.message, variant: "destructive" });
    },
  });
}

export function useAddLineItem() {
  const queryClient = useQueryClient();
  const { toast } = useToast();

  return useMutation({
    mutationFn: async ({ estimateId, item }: { estimateId: string; item: LineItemInput }) => {
      const description = (item.description || "").trim();
      if (!description) throw new Error("Описание позиции обязательно");

      const quantity = item.quantity ?? 1;
      if (!Number.isFinite(quantity) || quantity <= 0) throw new Error("Количество должно быть больше 0");

      const isContract = (item.unit || "").toLowerCase() === "договорная";
      const rawUnitPrice = item.unit_price ?? 0;
      if (!Number.isFinite(rawUnitPrice) || rawUnitPrice < 0) {
        throw new Error("Недопустимая цена");
      }

      const { data: existing } = await supabase
        .from("estimate_line_items")
        .select("position")
        .eq("estimate_id", estimateId)
        .order("position", { ascending: false })
        .limit(1);

      const nextPosition = (existing?.[0]?.position ?? -1) + 1;

      const payload: EstimateLineItemInsert = {
        estimate_id: estimateId,
        position: nextPosition,
        item_type: item.item_type || "service",
        item_code: item.item_code,
        description,
        unit: item.unit || "шт",
        quantity,
        unit_price: isContract ? 0 : rawUnitPrice,
        labor_hours: item.labor_hours ?? 0,
        labor_rate: item.labor_rate ?? 0,
        cost_price: item.cost_price ?? 0,
        markup_pct: item.markup_pct ?? 0,
        discount_pct: item.discount_pct ?? 0,
        tax_pct: item.tax_pct ?? 0,
      };

      if (item.catalog_item_id) {
        payload.catalog_item_id = item.catalog_item_id;
      }

      if (item.comment?.trim()) {
        payload.comment = item.comment.trim();
      }

      const { data, error } = await supabase.from("estimate_line_items").insert(payload).select().single();

      if (error) throw error;
      return mapLineItemRow(data as EstimateLineItemRow);
    },
    onMutate: async ({ estimateId, item }) => {
      await queryClient.cancelQueries({ queryKey: ["estimate", estimateId] });
      const previous = queryClient.getQueryData<EstimateCache>(["estimate", estimateId]);
      const localId = typeof crypto !== "undefined" && "randomUUID" in crypto
        ? crypto.randomUUID()
        : "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (character) => {
          const random = Math.random() * 16 | 0;
          return (character === "x" ? random : (random & 0x3 | 0x8)).toString(16);
        });
      const description = (item.description || "Новая позиция").trim();
      const quantity = item.quantity ?? 1;
      const optimisticItem: LineItem = {
        id: localId,
        position: previous?.line_items?.length || 0,
        catalog_item_id: item.catalog_item_id || null,
        item_type: item.item_type || "service",
        item_code: item.item_code,
        description,
        comment: item.comment,
        unit: item.unit || "шт",
        quantity,
        unit_price: item.unit_price ?? 0,
        labor_hours: item.labor_hours ?? 0,
        labor_rate: item.labor_rate ?? 0,
        cost_price: item.cost_price ?? 0,
        markup_pct: item.markup_pct ?? 0,
        discount_pct: item.discount_pct ?? 0,
        tax_pct: item.tax_pct ?? 0,
        line_total: 0,
      };
      optimisticItem.line_total = calculateLineTotal(optimisticItem);
      queryClient.setQueryData<EstimateCache>(["estimate", estimateId], (old) => {
        if (!old) return old;
        const lineItems = [...(old.line_items || []), optimisticItem];
        return { ...old, line_items: lineItems, ...calculateEstimateTotals(old, lineItems) };
      });
      return { previous, estimateId, localId };
    },
    onSuccess: (_, { estimateId }) => {
      queryClient.invalidateQueries({ queryKey: ["estimate", estimateId] });
    },
    onError: (error, _variables, context) => {
      if (isNetworkUnavailable(error) && context) {
        const current = queryClient.getQueryData<EstimateCache>(["estimate", context.estimateId]);
        if (current) writeOfflineEstimateDraft({ estimate: context.previous || current, lineItems: current.line_items || [] });
        return;
      }
      if (context?.previous) queryClient.setQueryData(["estimate", context.estimateId], context.previous);
      toast({ title: "Ошибка", description: error.message, variant: "destructive" });
    },
  });
}

type EstimateCache = Estimate | null;

export function useUpdateLineItem() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({ id, estimateId, ...updates }: Partial<LineItem> & { id: string; estimateId: string }) => {
      const payload: EstimateLineItemUpdate = updates as EstimateLineItemUpdate;
      const { data, error } = await supabase.from("estimate_line_items").update(payload).eq("id", id).select().single();
      if (error) throw error;
      return { data: mapLineItemRow(data as EstimateLineItemRow), estimateId };
    },
    onMutate: async ({ id, estimateId, ...updates }) => {
      await queryClient.cancelQueries({ queryKey: ["estimate", estimateId] });
      const previous = queryClient.getQueryData<EstimateCache>(["estimate", estimateId]);

      queryClient.setQueryData<EstimateCache>(["estimate", estimateId], (old) => {
        if (!old?.line_items) return old;
        const updatedLineItems = old.line_items.map((li) =>
          li.id === id ? { ...li, ...updates, line_total: calculateLineTotal({ ...li, ...updates }) } : li,
        );
        const totals = calculateEstimateTotals(old, updatedLineItems as LineItem[]);
        return {
          ...old,
          ...totals,
          line_items: updatedLineItems,
        };
      });

      return { previous, estimateId };
    },
    onError: (error, _vars, ctx: QueryContext | undefined) => {
      if (ctx && isNetworkUnavailable(error)) {
        const current = queryClient.getQueryData<EstimateCache>(["estimate", ctx.estimateId]);
        if (current) writeOfflineEstimateDraft({ estimate: ctx.previous || current, lineItems: current.line_items || [] });
        return;
      }
      if (ctx?.previous) queryClient.setQueryData(["estimate", ctx.estimateId], ctx.previous);
    },
    onSettled: (_data, error, _vars, ctx: QueryContext | undefined) => {
      if (ctx?.estimateId && !isNetworkUnavailable(error)) queryClient.invalidateQueries({ queryKey: ["estimate", ctx.estimateId] });
    },
  });
}

export function useDeleteLineItem() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({ id, estimateId }: { id: string; estimateId: string }) => {
      const { error } = await supabase.from("estimate_line_items").delete().eq("id", id);
      if (error) throw error;
      return estimateId;
    },
    onMutate: async ({ id, estimateId }) => {
      await queryClient.cancelQueries({ queryKey: ["estimate", estimateId] });
      const previous = queryClient.getQueryData<EstimateCache>(["estimate", estimateId]);

      queryClient.setQueryData<EstimateCache>(["estimate", estimateId], (old) => {
        if (!old?.line_items) return old;
        const updatedLineItems = old.line_items.filter((li) => li.id !== id);
        const totals = calculateEstimateTotals(old, updatedLineItems as LineItem[]);
        return {
          ...old,
          ...totals,
          line_items: updatedLineItems,
        };
      });

      return { previous, estimateId };
    },
    onError: (error, _vars, ctx: QueryContext | undefined) => {
      if (ctx && isNetworkUnavailable(error)) {
        const current = queryClient.getQueryData<EstimateCache>(["estimate", ctx.estimateId]);
        if (current) writeOfflineEstimateDraft({ estimate: ctx.previous || current, lineItems: current.line_items || [] });
        return;
      }
      if (ctx?.previous) queryClient.setQueryData(["estimate", ctx.estimateId], ctx.previous);
    },
    onSettled: (_data, error, _vars, ctx: QueryContext | undefined) => {
      if (ctx?.estimateId && !isNetworkUnavailable(error)) queryClient.invalidateQueries({ queryKey: ["estimate", ctx.estimateId] });
    },
  });
}

export function useAddFromPreset() {
  const addLineItem = useAddLineItem();

  return useMutation({
    mutationFn: async ({ estimateId, preset, comment }: { estimateId: string; preset: LineItemPreset; comment?: string }) => {
      return addLineItem.mutateAsync({
        estimateId,
        item: {
          catalog_item_id: preset.id,
          item_type: preset.item_type,
          item_code: preset.item_code,
          description: preset.description,
          comment,
          unit: preset.unit,
          quantity: preset.quantity,
          unit_price: preset.unit_price,
          labor_hours: preset.labor_hours,
          labor_rate: preset.labor_rate,
          cost_price: preset.cost_price,
          markup_pct: preset.markup_pct,
        },
      });
    },
  });
}
