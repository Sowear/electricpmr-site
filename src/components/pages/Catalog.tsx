import { useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ArrowLeft, Download, ExternalLink, Globe2, Loader2, RefreshCw, Upload } from "lucide-react";
import PresetSearch from "@/components/estimator/PresetSearch";
import PresetManager from "@/components/estimator/PresetManager";
import { useLineItemPresets, useHiddenLineItemPresets, useDeleteCatalogItem, useImportLegacyCatalog, useImportCatalogItems, useBulkUpdateCatalogPrices } from "@/hooks/useEstimates";
import { useQueryClient } from "@tanstack/react-query";
import { LineItemPreset } from "@/types/estimator";
import { createCatalogCsv, parseCatalogCsv } from "@/lib/catalogCsv";
import { useUserRole } from "@/hooks/useUserRole";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { getWorkerApiUrl, supabase } from "@/integrations/supabase/client";

type MarketCheckData = {
  catalog_id: string;
  title: string;
  unit: string;
  min_price: number | null;
  max_price: number | null;
  avg_price: number | null;
  currency: "RUB_PMR" | "MDL" | "UAH" | "USD" | "EUR" | "unknown";
  sources: Array<{ title: string; url: string }>;
  foreign_currency_offers: Array<{ title: string; url: string; price: number; currency: "MDL" | "UAH" | "USD" | "EUR"; unit: string }>;
  comment: string;
  checked_at: string;
  cached_at?: string;
};

type BulkMarketResult = { preset: LineItemPreset; data?: MarketCheckData; error?: string };

export default function Catalog() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { isAdmin, canManageEstimates, isLoading: roleLoading } = useUserRole();
  const [presetManagerOpen, setPresetManagerOpen] = useState(false);
  const [presetToEdit, setPresetToEdit] = useState<LineItemPreset | null>(null);
  const [increasePercent, setIncreasePercent] = useState("0");
  const [roundingStep, setRoundingStep] = useState("10");
  const [catalogError, setCatalogError] = useState("");
  const [marketPreset, setMarketPreset] = useState<LineItemPreset | null>(null);
  const [marketData, setMarketData] = useState<MarketCheckData | null>(null);
  const [marketLoading, setMarketLoading] = useState(false);
  const [marketError, setMarketError] = useState("");
  const [selectedMarketIds, setSelectedMarketIds] = useState<string[]>([]);
  const [bulkMarketOpen, setBulkMarketOpen] = useState(false);
  const [bulkMarketChecking, setBulkMarketChecking] = useState(false);
  const [bulkMarketProgress, setBulkMarketProgress] = useState(0);
  const [bulkMarketTotal, setBulkMarketTotal] = useState(0);
  const [bulkMarketCurrent, setBulkMarketCurrent] = useState("");
  const [bulkMarketResults, setBulkMarketResults] = useState<BulkMarketResult[]>([]);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [legacyCatalog] = useState<LineItemPreset[]>(() => {
    try {
      if (typeof window === "undefined") return [];
      const stored = window.localStorage.getItem("estimate_catalog_items");
      const parsed: unknown = stored ? JSON.parse(stored) : [];
      return Array.isArray(parsed) ? parsed as LineItemPreset[] : [];
    } catch {
      return [];
    }
  });

  const {
    data: presets,
    isLoading: presetsLoading,
    isError: presetsError,
    error: presetsErrorObject,
  } = useLineItemPresets();
  const { data: hiddenPresets, isLoading: hiddenPresetsLoading, isError: hiddenPresetsError } = useHiddenLineItemPresets();

  const deleteCatalogItem = useDeleteCatalogItem();
  const importLegacyCatalog = useImportLegacyCatalog();
  const importCatalogItems = useImportCatalogItems();
  const bulkUpdatePrices = useBulkUpdateCatalogPrices();
  const allPresets = [...(presets || []), ...(hiddenPresets || [])];

  const handleDeletePreset = (id: string) => {
    if (confirm("Вы уверены, что хотите удалить эту позицию навсегда?")) {
      deleteCatalogItem.mutate(id);
    }
  };

  const handleRefreshCatalog = () => {
    queryClient.invalidateQueries({ queryKey: ["line-item-presets"] });
    queryClient.invalidateQueries({ queryKey: ["line-item-presets", "hidden"] });
  };

  const handleImportLegacyCatalog = () => {
    if (legacyCatalog.length && confirm(`Импортировать ${legacyCatalog.length} позиций из старого локального каталога? Совпадающие названия будут пропущены.`)) {
      importLegacyCatalog.mutate(legacyCatalog);
    }
  };

  const downloadCsv = (items: LineItemPreset[], filename: string) => {
    const blob = new Blob([createCatalogCsv(items)], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    link.click();
    URL.revokeObjectURL(url);
  };

  const handleCsvImport = async (file?: File) => {
    setCatalogError("");
    if (!file) return;
    try {
      const rows = parseCatalogCsv(await file.text());
      if (!confirm(`В файле ${rows.length} строк. Новые названия будут добавлены, существующие совпадения пропущены. Продолжить импорт?`)) return;
      importCatalogItems.mutate(rows);
    } catch (error) {
      setCatalogError(error instanceof Error ? error.message : "Не удалось прочитать CSV-файл.");
    } finally {
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  const handleBulkPriceChange = () => {
    const percent = Number(increasePercent.replace(",", "."));
    const step = Number(roundingStep.replace(",", "."));
    if (!Number.isFinite(percent) || percent < -100 || percent > 500) {
      setCatalogError("Введите изменение цены от −100% до +500%.");
      return;
    }
    if (!Number.isFinite(step) || step <= 0 || step > 100_000) {
      setCatalogError("Шаг округления должен быть больше нуля и не больше 100 000.");
      return;
    }
    if (!allPresets.length) {
      setCatalogError("В каталоге пока нет позиций для изменения.");
      return;
    }
    const updates = allPresets.map((item) => ({
      id: item.id,
      base_price: Math.max(0, Math.round(((item.base_price ?? item.unit_price) * (1 + percent / 100)) / step) * step),
    }));
    if (confirm(`Изменить базовую цену ${updates.length} позиций, включая скрытые, на ${percent >= 0 ? "+" : ""}${percent}%? Результат будет округлён до шага ${step}.`)) {
      setCatalogError("");
      bulkUpdatePrices.mutate(updates);
    }
  };

  const requestMarketCheck = async (preset: LineItemPreset, forceRefresh = false) => {
    const { data: { session } } = await supabase.auth.getSession();
    if (!session?.access_token) throw new Error("Сессия истекла. Войдите в аккаунт администратора.");
    const response = await fetch(getWorkerApiUrl("/api/catalog/market-check"), {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.access_token}` },
      body: JSON.stringify({ catalog_id: preset.id, title: preset.name, unit: preset.unit, force_refresh: forceRefresh }),
    });
    const payload = await response.json().catch(() => null) as { data?: MarketCheckData; error?: string } | null;
    if (!response.ok) throw new Error(typeof payload?.error === "string" ? payload.error : `Не удалось сверить цены (HTTP ${response.status}).`);
    if (!payload?.data || !Array.isArray(payload.data.sources) || !Array.isArray(payload.data.foreign_currency_offers)) {
      throw new Error("Worker вернул неполный анализ рынка.");
    }
    return payload.data;
  };

  const handleMarketCheck = async (preset: LineItemPreset, forceRefresh = false) => {
    setMarketPreset(preset);
    setMarketData(null);
    setMarketError("");
    setMarketLoading(true);
    try {
      setMarketData(await requestMarketCheck(preset, forceRefresh));
    } catch (error) {
      setMarketError(error instanceof Error ? error.message : "Не удалось сверить цены с рынком.");
    } finally {
      setMarketLoading(false);
    }
  };

  const toggleMarketSelection = (preset: LineItemPreset) => {
    setCatalogError("");
    if (selectedMarketIds.includes(preset.id)) {
      setSelectedMarketIds((current) => current.filter((id) => id !== preset.id));
      return;
    }
    if (selectedMarketIds.length >= 10) {
      setCatalogError("Для массовой проверки можно выбрать не больше 10 позиций.");
      return;
    }
    setSelectedMarketIds((current) => [...current, preset.id]);
  };

  const handleBulkMarketCheck = async () => {
    const selectedPresets = selectedMarketIds
      .map((id) => presets?.find((preset) => preset.id === id))
      .filter((preset): preset is LineItemPreset => Boolean(preset));
    if (!selectedPresets.length) return;
    setBulkMarketResults([]);
    setBulkMarketProgress(0);
    setBulkMarketTotal(selectedPresets.length);
    setBulkMarketCurrent("");
    setBulkMarketOpen(true);
    setBulkMarketChecking(true);
    const results: BulkMarketResult[] = [];
    for (const [index, preset] of selectedPresets.entries()) {
      setBulkMarketCurrent(preset.name);
      try {
        results.push({ preset, data: await requestMarketCheck(preset) });
      } catch (error) {
        results.push({ preset, error: error instanceof Error ? error.message : "Не удалось проверить эту позицию." });
      }
      setBulkMarketResults([...results]);
      setBulkMarketProgress(index + 1);
    }
    setBulkMarketCurrent("");
    setBulkMarketChecking(false);
  };

  const applyMarketPrice = () => {
    if (!marketPreset || !marketData || marketData.currency !== "RUB_PMR" || marketData.avg_price === null) return;
    setPresetToEdit({ ...marketPreset, base_price: marketData.avg_price, unit_price: marketData.avg_price });
    setMarketPreset(null);
    setPresetManagerOpen(true);
  };

  const formatPrice = (price: number | null, currency: MarketCheckData["currency"]) => {
    if (price === null) return "Нет сопоставимых данных";
    const unitLabel = currency === "RUB_PMR" ? "руб. ПМР" : currency === "unknown" ? "валюта не определена" : currency;
    return `${price.toLocaleString("ru-RU")} ${unitLabel}`;
  };

  if (roleLoading) {
    return <div className="flex min-h-screen items-center justify-center"><Loader2 className="h-8 w-8 animate-spin" /></div>;
  }

  if (!canManageEstimates) {
    return <div className="container mx-auto max-w-xl px-4 py-16 text-center"><h1 className="text-xl font-semibold">Нет доступа к каталогу</h1><p className="mt-2 text-muted-foreground">Войдите в рабочий аккаунт с правами менеджера или администратора.</p><Button className="mt-5" onClick={() => navigate("/auth")}>Войти</Button></div>;
  }

  return (
    <div className="min-h-screen bg-background flex flex-col">

      <header className="border-b bg-card">
        <div className="container mx-auto px-4 py-4 flex items-center justify-between">
          <div className="flex items-center gap-4">
            <Button variant="ghost" size="icon" onClick={() => navigate("/projects")}>
              <ArrowLeft className="h-5 w-5" />
            </Button>
            <h1 className="text-xl font-semibold">Управление каталогом</h1>
          </div>
          <div className="flex flex-wrap justify-end gap-2">
          {isAdmin && (
            <>
              <Button variant="outline" size="sm" onClick={() => downloadCsv(allPresets, "electricpmr-price-catalog.csv")} disabled={hiddenPresetsLoading || hiddenPresetsError || presetsError}>
                <Download className="h-4 w-4 mr-2" />Экспорт CSV
              </Button>
              <Button variant="outline" size="sm" onClick={() => downloadCsv([], "electricpmr-price-template.csv")}>
                <Download className="h-4 w-4 mr-2" />Шаблон
              </Button>
              <Button variant="outline" size="sm" onClick={() => fileInputRef.current?.click()} disabled={importCatalogItems.isPending}>
                {importCatalogItems.isPending ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Upload className="h-4 w-4 mr-2" />}
                Импорт CSV
              </Button>
              <input ref={fileInputRef} type="file" accept=".csv,text/csv" className="hidden" onChange={(event) => void handleCsvImport(event.target.files?.[0])} />
            </>
          )}
          {legacyCatalog.length > 0 && (
            <Button variant="outline" size="sm" onClick={handleImportLegacyCatalog} disabled={importLegacyCatalog.isPending}>
              <Upload className="h-4 w-4 mr-2" />
              Импортировать старый каталог
            </Button>
          )}
          <Button variant="outline" size="sm" onClick={handleRefreshCatalog} className="text-muted-foreground hover:text-foreground">
            <RefreshCw className="h-4 w-4 mr-2" />
            Обновить
          </Button>
          </div>
        </div>
      </header>

      <main className="flex-1 container mx-auto px-4 py-6 flex flex-col min-h-0">
        {isAdmin && (
          <section className="mb-4 rounded-lg border bg-card p-4 space-y-3">
            <div>
              <h2 className="font-semibold">Единая база цен</h2>
              <p className="text-sm text-muted-foreground">Цена редактируется в карточке позиции. Массовое изменение обновляет базовую цену и не меняет прошлые сметы.</p>
            </div>
            <div className="flex flex-wrap items-end gap-3">
              <label className="grid gap-1 text-sm">Изменение цены, %
                <Input className="w-36" type="number" min="-100" max="500" step="0.1" value={increasePercent} onChange={(event) => setIncreasePercent(event.target.value)} />
              </label>
              <label className="grid gap-1 text-sm">Округлять до шага
                <Input className="w-36" type="number" min="0.01" step="any" value={roundingStep} onChange={(event) => setRoundingStep(event.target.value)} />
              </label>
              <Button variant="outline" onClick={handleBulkPriceChange} disabled={bulkUpdatePrices.isPending || presetsLoading || hiddenPresetsLoading || hiddenPresetsError || presetsError}>
                {bulkUpdatePrices.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                Применить ко всему каталогу ({allPresets.length})
              </Button>
              <Button onClick={() => void handleBulkMarketCheck()} disabled={bulkMarketChecking || marketLoading || selectedMarketIds.length === 0 || presetsLoading || presetsError}>
                {bulkMarketChecking ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Globe2 className="mr-2 h-4 w-4" />}
                {bulkMarketChecking ? `Сверка ${bulkMarketProgress}/${bulkMarketTotal}` : `Сверить выбранные с рынком (${selectedMarketIds.length}/10)`}
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">CSV работает в Excel и LibreOffice. Столбцы tags и synonyms разделяйте символом |. Импорт добавляет новые позиции, совпавшие названия пропускает.</p>
            {(hiddenPresetsError || presetsError) && <p role="alert" className="text-sm text-destructive">Не удалось загрузить все позиции. Обновите каталог перед экспортом или массовым изменением цен.</p>}
            {catalogError && <p role="alert" className="text-sm text-destructive">{catalogError}</p>}
          </section>
        )}
        <div className="bg-card border rounded-lg shadow-sm flex-1 flex flex-col overflow-hidden">
          <div className="p-6 flex-1 flex flex-col min-h-0">
            <PresetSearch
              presets={presets || []}
              isLoading={presetsLoading}
              isError={presetsError}
              errorMessage={presetsErrorObject instanceof Error ? presetsErrorObject.message : undefined}
              onSelect={() => {}}
              onAddNew={() => setPresetManagerOpen(true)}
              onEditPreset={(preset) => {
                setPresetToEdit(preset);
                setPresetManagerOpen(true);
              }}
              onDeletePreset={handleDeletePreset}
              onMarketCheck={isAdmin ? handleMarketCheck : undefined}
              isMarketCheckingId={marketLoading ? marketPreset?.id : bulkMarketChecking ? "__bulk-market-check__" : null}
              selectedMarketIds={selectedMarketIds}
              onToggleMarketCheck={isAdmin ? toggleMarketSelection : undefined}
              marketSelectionDisabled={marketLoading || bulkMarketChecking || selectedMarketIds.length >= 10}
            />
          </div>
        </div>
      </main>

      <PresetManager 
        open={presetManagerOpen} 
        onOpenChange={setPresetManagerOpen} 
        presetToEdit={presetToEdit}
        onCloseEdit={() => setPresetToEdit(null)}
      />

      <Dialog open={!!marketPreset} onOpenChange={(open) => { if (!open) { setMarketPreset(null); setMarketData(null); setMarketError(""); } }}>
        <DialogContent className="sm:max-w-xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2"><Globe2 className="h-5 w-5" />Сверка с рынком</DialogTitle>
            <DialogDescription>{marketPreset?.name} · {marketPreset?.unit}</DialogDescription>
          </DialogHeader>
          {marketLoading && <div className="flex items-center gap-3 py-8 text-muted-foreground"><Loader2 className="h-5 w-5 animate-spin" />Ищу цены по ПМР и анализирую найденные источники…</div>}
          {marketError && <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">{marketError}</p>}
          {marketData && <div className="space-y-4">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="rounded-md border p-3"><p className="text-xs text-muted-foreground">Наша текущая цена</p><p className="mt-1 font-semibold">{formatPrice(marketPreset?.base_price ?? marketPreset?.unit_price ?? 0, "RUB_PMR")} / {marketData.unit}</p></div>
              <div className="rounded-md border p-3"><p className="text-xs text-muted-foreground">Оценка по найденным источникам</p><p className="mt-1 font-semibold">{marketData.min_price !== null && marketData.max_price !== null ? `${formatPrice(marketData.min_price, marketData.currency)} – ${formatPrice(marketData.max_price, marketData.currency)}` : "Нет сопоставимого диапазона"}</p><p className="mt-1 text-sm text-muted-foreground">Средняя: {formatPrice(marketData.avg_price, marketData.currency)}</p></div>
            </div>
            <p className="text-sm text-muted-foreground">{marketData.comment}</p>
            <p className="text-xs text-muted-foreground">Источники могут содержать устаревшие или несопоставимые предложения. Проверьте состав услуги, единицу и валюту перед изменением прайса. Данные от {new Date(marketData.cached_at || marketData.checked_at).toLocaleDateString("ru-RU")}.</p>
            {marketData.sources.length > 0 ? <div className="space-y-2"><h3 className="text-sm font-medium">Источники</h3><ul className="space-y-1.5">{marketData.sources.map((source) => <li key={source.url}><a className="inline-flex items-center gap-1 text-sm text-primary underline-offset-4 hover:underline" href={source.url} target="_blank" rel="noopener noreferrer"><ExternalLink className="h-3.5 w-3.5 shrink-0" />{source.title}</a></li>)}</ul></div> : <p className="text-sm text-amber-700">ИИ не смог подтвердить конкретные источники с сопоставимой ценой.</p>}
            {!!marketData.foreign_currency_offers.length && <div className="space-y-2 rounded-md border border-amber-500/30 bg-amber-500/5 p-3"><h3 className="text-sm font-medium">Предложения в другой валюте (не включены в диапазон ПМР)</h3><ul className="space-y-1.5">{marketData.foreign_currency_offers.map((offer) => <li key={`${offer.url}-${offer.price}`} className="text-sm"><a className="inline-flex items-center gap-1 text-primary underline-offset-4 hover:underline" href={offer.url} target="_blank" rel="noopener noreferrer"><ExternalLink className="h-3.5 w-3.5 shrink-0" />{offer.title}</a><span className="ml-2 text-muted-foreground">{offer.price.toLocaleString("ru-RU")} {offer.currency} / {offer.unit}</span></li>)}</ul></div>}
          </div>}
          <DialogFooter>
            {marketData && <Button onClick={applyMarketPrice} disabled={marketData.currency !== "RUB_PMR" || marketData.avg_price === null} title={marketData.currency !== "RUB_PMR" ? "В найденной валюте нельзя безопасно подставить цену в прайс ПМР" : undefined}>Обновить нашу цену в форме</Button>}
            {marketData && <Button variant="outline" onClick={() => marketPreset && void handleMarketCheck(marketPreset, true)} disabled={marketLoading}>{marketLoading && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}Обновить сейчас</Button>}
            <Button variant="outline" onClick={() => { setMarketPreset(null); setMarketData(null); setMarketError(""); }}>Закрыть</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={bulkMarketOpen} onOpenChange={setBulkMarketOpen}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>Сверка выбранных позиций</DialogTitle>
            <DialogDescription>Позиции проверяются по очереди; свежие результаты берутся из кэша до 14 дней.</DialogDescription>
          </DialogHeader>
          {bulkMarketChecking && <div className="space-y-2"><p className="text-sm">Проверено {bulkMarketProgress} из {bulkMarketTotal}{bulkMarketCurrent ? ` · Сейчас: ${bulkMarketCurrent}` : ""}</p><div role="progressbar" aria-valuemin={0} aria-valuemax={bulkMarketTotal} aria-valuenow={bulkMarketProgress} className="h-2 overflow-hidden rounded-full bg-muted"><div className="h-full bg-primary transition-all" style={{ width: `${bulkMarketTotal ? (bulkMarketProgress / bulkMarketTotal) * 100 : 0}%` }} /></div></div>}
          <div className="max-h-[55vh] space-y-3 overflow-y-auto pr-1">
            {bulkMarketResults.map(({ preset, data, error }) => <div key={preset.id} className="rounded-md border p-3">
              <p className="font-medium">{preset.name} <span className="font-normal text-muted-foreground">· {preset.unit}</span></p>
              {error && <p className="mt-1 text-sm text-destructive">{error}</p>}
              {data && <>
                <p className="mt-1 text-sm">{data.min_price !== null && data.max_price !== null ? `${formatPrice(data.min_price, data.currency)} – ${formatPrice(data.max_price, data.currency)}` : "Нет подтверждённых цен в рублях ПМР"}{data.avg_price !== null ? ` · средняя ${formatPrice(data.avg_price, data.currency)}` : ""}</p>
                <p className="mt-1 text-xs text-muted-foreground">Данные от {new Date(data.cached_at || data.checked_at).toLocaleDateString("ru-RU")}</p>
                {data.foreign_currency_offers.length > 0 && <p className="mt-1 text-xs text-amber-700">Другие валюты: {data.foreign_currency_offers.map((offer) => `${offer.price.toLocaleString("ru-RU")} ${offer.currency}/${offer.unit}`).join("; ")}</p>}
                {data.sources.slice(0, 2).map((source) => <a key={source.url} className="mt-1 block truncate text-xs text-primary underline-offset-4 hover:underline" href={source.url} target="_blank" rel="noopener noreferrer">{source.title}</a>)}
              </>}
            </div>)}
          </div>
          <DialogFooter><Button variant="outline" onClick={() => setBulkMarketOpen(false)}>{bulkMarketChecking ? "Скрыть окно" : "Закрыть"}</Button></DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
