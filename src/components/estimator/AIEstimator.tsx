import { useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { AlertTriangle, Bot, Check, CheckCheck, ClipboardCopy, Info, Loader2, PackageCheck, Plus, Save, Search, Trash2, Undo2, Camera, Mic, MicOff, X, ChevronLeft, ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { getWorkerApiUrl, supabase } from "@/integrations/supabase/client";
import { calculateAIDraftTotal, canSaveAIDraft } from "@/lib/aiEstimatorRules";
import AIEstimateFeedback from "@/components/estimator/AIEstimateFeedback";
import { useLineItemPresets } from "@/hooks/useEstimates";
import { useIsMobile, useKeyboardInset } from "@/hooks/use-mobile";
import type { LineItemPreset } from "@/types/estimator";

type InspectionPhoto = { id: string; name: string; dataUrl: string };
type SpeechResultEvent = { resultIndex: number; results: ArrayLike<ArrayLike<{ transcript: string }>> };
type SpeechRecognitionLike = {
  lang: string;
  interimResults: boolean;
  onresult: ((event: SpeechResultEvent) => void) | null;
  onerror: (() => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
};
type SpeechRecognitionConstructor = new () => SpeechRecognitionLike;

const compressInspectionPhoto = async (file: File): Promise<InspectionPhoto> => {
  const bitmap = await createImageBitmap(file);
  const canvas = document.createElement("canvas");
  try {
    const scale = Math.min(1, 1280 / Math.max(bitmap.width, bitmap.height));
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Не удалось обработать фото на устройстве.");
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  } finally {
    bitmap.close();
  }
  const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob((value) => value ? resolve(value) : reject(new Error("Не удалось сжать фото.")), "image/jpeg", 0.72));
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("Не удалось прочитать фото."));
    reader.readAsDataURL(blob);
  });
  const id = typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return { id, name: file.name, dataUrl };
};

type DraftLine = {
  catalog_item_id: string;
  description: string;
  unit: string;
  quantity: number | null;
  quantity_source: "explicit" | "unknown" | "user" | "history";
  quantity_evidence?: string;
  reason: string;
  unit_price: number;
  historyEvidence?: {
    historicalLineCount: number;
    historicalEstimateCount: number;
    reviewedEstimateCount: number;
    typicalQuantity: number;
    quantityEvidenceSource: string;
    feedback: { helpful: number; needsImprovement: number; kept: number; removed: number; completed: number; quantityCorrected: number } | null;
  } | null;
};
type DraftHistoryContext = {
  estimatesAnalyzed: number;
  workLinesAnalyzed: number;
  comparableCatalogItems: number;
  feedbackCount: number;
};
type RecommendedUpsell = {
  catalog_item_id: string;
  description: string;
  unit: string;
  unit_price: number;
  reason: string;
};
type MaterialEstimate = {
  name: string;
  quantity: number | null;
  unit: string;
  quantity_basis: string;
  reason: string;
};
type TechnicalWarning = { title: string; message: string; evidence: string };
type SimilarEstimate = {
  id: string;
  title: string;
  created_at: string;
  total: number;
  similarity: number;
  additional_work: string[];
  lines: Array<{ catalog_item_id: string; description: string; unit: string; quantity: number; unit_price: number; historical: true }>;
};
type Draft = {
  draftId?: string;
  candidateCatalogItemIds?: string[];
  inputDescription?: string;
  location: string;
  objectType: string;
  summary: string;
  completedWork: string[];
  questions: string[];
  lines: DraftLine[];
  completedLines: DraftLine[];
  safety?: { level: "urgent" | "caution"; signs: string[]; message: string } | null;
  recommended_upsells?: RecommendedUpsell[];
  materials_estimate?: MaterialEstimate[];
  technical_warnings?: TechnicalWarning[];
  similar_estimates?: SimilarEstimate[];
  currency: string;
  historyContext?: DraftHistoryContext;
  modelUsed?: string;
  modelAttempts?: number;
};
const AIEstimator = () => {
  const navigate = useNavigate();
  const isMobile = useIsMobile(1280);
  const keyboardInset = useKeyboardInset(isMobile);
  const [description, setDescription] = useState("");
  const [clientName, setClientName] = useState("");
  const [answers, setAnswers] = useState("");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState("");
  const [saveError, setSaveError] = useState("");
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [catalogSearch, setCatalogSearch] = useState("");
  const [copyError, setCopyError] = useState("");
  const [photos, setPhotos] = useState<InspectionPhoto[]>([]);
  const [photoError, setPhotoError] = useState("");
  const [mobileStep, setMobileStep] = useState<"description" | "inspection" | "estimate">("description");
  const [isListening, setIsListening] = useState(false);
  const [voiceMessage, setVoiceMessage] = useState("");
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const photoInputRef = useRef<HTMLInputElement | null>(null);
  const saveRequestKey = useRef<string | null>(null);
  const { data: catalogPresets = [] } = useLineItemPresets();

  const total = useMemo(() => calculateAIDraftTotal(draft?.lines || []), [draft]);

  const analyze = async (includeAnswers = false) => {
    setError("");
    setSaveError("");
    setDraft(null);
    saveRequestKey.current = null;
    setIsAnalyzing(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) throw new Error("Сессия не найдена. Войдите в систему повторно.");
      const response = await fetch(getWorkerApiUrl("/api/ai-estimator/draft"), {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.access_token}` },
        body: JSON.stringify({
          description,
          answers: includeAnswers ? answers : "",
          photos: photos.map((photo) => {
            const [header, data] = photo.dataUrl.split(",");
            return { mimeType: header.match(/data:([^;]+)/)?.[1] || "image/jpeg", data };
          }),
        }),
      });
      const result = await response.json().catch(() => null);
      if (!response.ok) throw new Error(typeof result?.error === "string" ? result.error : `Не удалось подготовить черновик (HTTP ${response.status})`);
      if (!result || typeof result !== "object" || !Array.isArray(result.lines)) throw new Error("ИИ вернул неполный черновик. Повторите анализ.");
      setDraft({ ...(result as Draft), inputDescription: description.trim(), completedLines: [] });
      setAnswers("");
      setMobileStep("inspection");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Не удалось подготовить черновик");
    } finally {
      setIsAnalyzing(false);
    }
  };

  const addInspectionPhotos = async (files: FileList | null) => {
    if (!files?.length) return;
    setPhotoError("");
    const roomLeft = Math.max(0, 3 - photos.length);
    const selected = Array.from(files).slice(0, roomLeft);
    if (selected.length < files.length) setPhotoError("Можно приложить не больше трёх фото к одному осмотру.");
    const added: InspectionPhoto[] = [];
    for (const file of selected) {
      try {
        const photo = await compressInspectionPhoto(file);
        const encodedBytes = Math.floor((photo.dataUrl.split(",")[1]?.length || 0) * 0.75);
        if (encodedBytes > 900_000) {
          setPhotoError("Фото получилось слишком большим. Попробуйте снять его при меньшем разрешении.");
          continue;
        }
        added.push(photo);
      } catch (cause) {
        setPhotoError(cause instanceof Error ? cause.message : "Не удалось обработать фото.");
      }
    }
    setPhotos((current) => [...current, ...added].slice(0, 3));
    if (photoInputRef.current) photoInputRef.current.value = "";
  };

  const toggleVoiceInput = () => {
    if (isListening) {
      recognitionRef.current?.stop();
      setIsListening(false);
      return;
    }
    const speechWindow = window as Window & {
      SpeechRecognition?: SpeechRecognitionConstructor;
      webkitSpeechRecognition?: SpeechRecognitionConstructor;
    };
    const Recognition = speechWindow.SpeechRecognition || speechWindow.webkitSpeechRecognition;
    if (!Recognition) {
      setVoiceMessage("Голосовой ввод недоступен в этом браузере. Используйте клавиатуру или системную диктовку.");
      return;
    }
    setVoiceMessage("");
    const recognition = new Recognition();
    recognition.lang = "ru-RU";
    recognition.interimResults = false;
    recognition.onresult = (event) => {
      const words = Array.from({ length: event.results.length - event.resultIndex }, (_, index) => event.results[event.resultIndex + index]?.[0]?.transcript || "").filter(Boolean).join(" ");
      if (words) setDescription((current) => current ? `${current.trim()} ${words}` : words);
      saveRequestKey.current = null;
    };
    recognition.onerror = () => setVoiceMessage("Не удалось распознать речь. Проверьте разрешение на микрофон и повторите.");
    recognition.onend = () => setIsListening(false);
    recognitionRef.current = recognition;
    setIsListening(true);
    try {
      recognition.start();
    } catch {
      setIsListening(false);
      setVoiceMessage("Не удалось запустить микрофон. Попробуйте ещё раз.");
    }
  };

  const save = async () => {
    if (!draft || draft.inputDescription !== description.trim() || !canSaveAIDraft(draft.lines)) return;
    setSaveError("");
    setIsSaving(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) throw new Error("Сессия не найдена. Войдите в систему повторно.");
      const idempotencyKey = saveRequestKey.current || (saveRequestKey.current = crypto.randomUUID());
      const response = await fetch(getWorkerApiUrl("/api/ai-estimator/save"), {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.access_token}` },
        body: JSON.stringify({
          clientName: clientName.trim(),
          idempotencyKey,
          title: [draft.objectType, draft.location].filter(Boolean).join(" — ") || "Смета по описанию объекта",
          description: description.trim(),
          inspection: {
            location: draft.location,
            objectType: draft.objectType,
            summary: draft.summary,
            completedWork: [...draft.completedWork, ...draft.completedLines.map((line) => `Отмечено специалистом как уже выполненное: ${line.description}`)],
            questions: draft.questions,
            materialsEstimate: draft.materials_estimate || [],
            technicalWarnings: draft.technical_warnings || [],
          },
          lines: draft.lines.map(({ catalog_item_id, quantity }) => ({ catalog_item_id, quantity })),
        }),
      });
      const result = await response.json().catch(() => null);
      if (!response.ok) throw new Error(typeof result?.error === "string" ? result.error : `Не удалось сохранить смету (HTTP ${response.status})`);
      if (!result || typeof result.id !== "string") throw new Error("Смета не сохранена: сервер не вернул её номер.");
      saveRequestKey.current = null;
      navigate(`/estimator/${result.id}`);
    } catch (cause) {
      setSaveError(cause instanceof Error ? cause.message : "Не удалось сохранить смету");
    } finally {
      setIsSaving(false);
    }
  };

  const removeLine = (index: number) => {
    saveRequestKey.current = null;
    setDraft((current) => current ? ({ ...current, lines: current.lines.filter((_, lineIndex) => lineIndex !== index) }) : current);
  };

  const markLineCompleted = (index: number) => {
    saveRequestKey.current = null;
    setDraft((current) => {
      if (!current) return current;
      const line = current.lines[index];
      if (!line) return current;
      return {
        ...current,
        lines: current.lines.filter((_, lineIndex) => lineIndex !== index),
        completedLines: [...current.completedLines, line],
      };
    });
  };

  const restoreCompletedLine = (catalogItemId: string) => {
    saveRequestKey.current = null;
    setDraft((current) => {
      if (!current || current.lines.some((line) => line.catalog_item_id === catalogItemId)) return current;
      const line = current.completedLines.find((item) => item.catalog_item_id === catalogItemId);
      if (!line) return current;
      return {
        ...current,
        lines: [...current.lines, line],
        completedLines: current.completedLines.filter((item) => item.catalog_item_id !== catalogItemId),
      };
    });
  };

  const updateLineQuantity = (index: number, value: string) => {
    saveRequestKey.current = null;
    setDraft((current) => current ? ({
      ...current,
      lines: current.lines.map((line, lineIndex) => lineIndex === index
        ? { ...line, quantity: value ? Number(value) : null, quantity_source: value ? "user" : "unknown", quantity_evidence: "" }
        : line),
    }) : current);
  };

  const confirmHistoricalQuantity = (index: number) => {
    saveRequestKey.current = null;
    setDraft((current) => current ? ({
      ...current,
      lines: current.lines.map((line, lineIndex) => lineIndex === index
        ? { ...line, quantity_source: "user" }
        : line),
    }) : current);
  };

  const addCatalogLine = (preset: LineItemPreset) => {
    setDraft((current) => {
      if (!current || current.lines.some((line) => line.catalog_item_id === preset.id)) return current;
      return {
        ...current,
        candidateCatalogItemIds: [...new Set([...(current.candidateCatalogItemIds || []), preset.id])],
        lines: [...current.lines, {
          catalog_item_id: preset.id,
          description: preset.name,
          unit: preset.unit || "шт",
          quantity: null,
          quantity_source: "unknown",
          quantity_evidence: "",
          reason: "Добавлено специалистом из действующего каталога.",
          unit_price: Number(preset.base_price ?? preset.unit_price ?? 0),
        }],
      };
    });
    saveRequestKey.current = null;
    setCatalogSearch("");
  };

  const addRecommendedUpsell = (recommendation: RecommendedUpsell) => {
    setDraft((current) => {
      if (!current || current.lines.some((line) => line.catalog_item_id === recommendation.catalog_item_id)) return current;
      return {
        ...current,
        candidateCatalogItemIds: [...new Set([...(current.candidateCatalogItemIds || []), recommendation.catalog_item_id])],
        lines: [...current.lines, {
          catalog_item_id: recommendation.catalog_item_id,
          description: recommendation.description,
          unit: recommendation.unit,
          quantity: null,
          quantity_source: "unknown",
          quantity_evidence: "",
          reason: recommendation.reason,
          unit_price: recommendation.unit_price,
        }],
        recommended_upsells: (current.recommended_upsells || []).filter((item) => item.catalog_item_id !== recommendation.catalog_item_id),
      };
    });
    saveRequestKey.current = null;
  };

  const loadSimilarEstimate = (similar: SimilarEstimate) => {
    setDraft((current) => {
      if (!current) return current;
      const existing = new Set(current.lines.map((line) => line.catalog_item_id));
      const imported = similar.lines.filter((line) => {
        if (existing.has(line.catalog_item_id)) return false;
        existing.add(line.catalog_item_id);
        return true;
      }).map((line) => ({
        catalog_item_id: line.catalog_item_id,
        description: line.description,
        unit: line.unit,
        quantity: line.quantity,
        quantity_source: "history" as const,
        quantity_evidence: "",
        reason: `Исторический объём из похожей сметы «${similar.title}». Проверьте и введите актуальный объём.`,
        unit_price: line.unit_price,
      }));
      if (!imported.length) return current;
      return {
        ...current,
        candidateCatalogItemIds: [...new Set([...(current.candidateCatalogItemIds || []), ...imported.map((line) => line.catalog_item_id)])],
        lines: [...current.lines, ...imported],
      };
    });
    saveRequestKey.current = null;
  };

  const appendAnswer = (answer: string) => setAnswers((current) => current ? `${current.trim()}\n${answer}` : answer);

  const copyMaterials = async () => {
    const materials = draft?.materials_estimate || [];
    if (!materials.length) return;
    const text = ["Черновой список материалов", ...materials.map((item) => `• ${item.name} — ${item.quantity === null ? "уточнить количество" : `≈ ${item.quantity.toLocaleString("ru-RU")} ${item.unit}`}\n  ${item.quantity_basis}${item.reason ? `\n  ${item.reason}` : ""}`)].join("\n");
    try {
      await navigator.clipboard.writeText(text);
      setCopyError("Список скопирован. Проверьте спецификацию и объёмы перед закупкой.");
    } catch {
      setCopyError("Браузер не разрешил копирование. Выделите список и скопируйте вручную.");
    }
  };

  const draftNeedsRefresh = !!draft && draft.inputDescription !== description.trim();
  const matchingPresets = catalogSearch.trim()
    ? catalogPresets.filter((preset) => `${preset.name} ${preset.description} ${preset.category || ""}`.toLocaleLowerCase("ru-RU").includes(catalogSearch.trim().toLocaleLowerCase("ru-RU"))).slice(0, 5)
    : [];

  return (
    <div className="container-main max-w-6xl space-y-6 pb-28 pt-5 lg:py-8">
      <div>
        <h1 className="text-2xl font-bold">ИИ-помощник электрика</h1>
        <p className="mt-1 text-muted-foreground">Опишите объект. Помощник сверит его с каталогом и прошлыми сметами, отметит риски и поможет собрать черновик.</p>
      </div>
      <nav className="sticky top-0 z-30 grid grid-cols-3 gap-1 rounded-lg border bg-background/95 p-1 shadow-sm backdrop-blur xl:hidden" aria-label="Шаги осмотра">
        {[
          { key: "description" as const, label: "Описание" },
          { key: "inspection" as const, label: "Осмотр" },
          { key: "estimate" as const, label: "Смета" },
        ].map((step) => (
          <button key={step.key} type="button" className={`min-h-11 rounded-md px-2 text-xs font-medium sm:text-sm ${mobileStep === step.key ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-muted"}`} aria-current={mobileStep === step.key ? "step" : undefined} disabled={!draft && step.key !== "description"} onClick={() => setMobileStep(step.key)}>{step.label}</button>
        ))}
      </nav>
      <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1.1fr)_minmax(340px,0.9fr)]">
        <Card className={`border-stone-200/80 shadow-sm dark:border-border ${isMobile && mobileStep !== "description" ? "hidden" : ""}`}>
          <CardHeader><CardTitle className="flex items-center gap-2"><Bot className="h-5 w-5" /> Описание объекта</CardTitle></CardHeader>
          <CardContent className="space-y-4">
            <div className="space-y-2">
              <p className="text-xs font-medium text-muted-foreground">Быстрые заготовки</p>
              <div className="flex flex-wrap gap-2">
                {[
                  ["Квартира", "Квартира в Тирасполе. Опишите помещения и предстоящие работы. Уже сделано: "],
                  ["Перенос щита", "Перенос электрического щита. Укажите место, длину трассы, существующие линии и что уже выполнено: "],
                  ["Штробление", "Нужна прокладка кабеля со штроблением. Укажите трассу, материал стен и фактическую длину: "],
                  ["Чистовой монтаж", "Чистовой монтаж розеток и выключателей. Укажите количество, тип механизмов и что уже установлено: "],
                ].map(([label, template]) => <Button key={label} type="button" size="sm" variant="outline" className="min-h-10 rounded-full px-3 text-xs" onClick={() => { setDescription((current) => current ? `${current.trim()}\n${template}` : template); saveRequestKey.current = null; }}><Plus className="mr-1 h-3 w-3" />{label}</Button>)}
              </div>
            </div>
            <div className="space-y-1.5">
              <label htmlFor="ai-object-description" className="text-sm font-medium">Что обнаружили и какие работы нужны</label>
              <Textarea id="ai-object-description" value={description} onChange={(event) => { setDescription(event.target.value); saveRequestKey.current = null; }} rows={isMobile ? 5 : 7} maxLength={8000} placeholder="Например: квартира в Слободзее, кухня и коридор. Протянуть кабель, установить розетки и выключатели. Подрозетники уже установлены; материалы предоставляет заказчик…" />
              <p className="text-xs text-muted-foreground">Разделяйте уже сделанное и предстоящие работы. Добавьте размеры, количество линий, материал стен и условия по материалам, если они известны.</p>
            </div>
            <div className="space-y-2 rounded-lg border bg-muted/20 p-3">
              <div className="flex flex-wrap gap-2">
                <Button type="button" variant="outline" className="min-h-11" onClick={toggleVoiceInput}>
                  {isListening ? <MicOff className="h-4 w-4" /> : <Mic className="h-4 w-4" />}
                  {isListening ? "Остановить диктовку" : "Надиктовать описание"}
                </Button>
                <input ref={photoInputRef} type="file" accept="image/*" capture="environment" multiple className="sr-only" onChange={(event) => void addInspectionPhotos(event.target.files)} aria-label="Добавить фото объекта" />
                <Button type="button" variant="outline" className="min-h-11" onClick={() => photoInputRef.current?.click()} disabled={photos.length >= 3}>
                  <Camera className="h-4 w-4" /> Фото объекта {photos.length ? `(${photos.length}/3)` : ""}
                </Button>
              </div>
              {voiceMessage && <p role="status" className="text-xs text-muted-foreground">{voiceMessage}</p>}
              {photoError && <p role="alert" className="text-xs text-destructive">{photoError}</p>}
              {!!photos.length && <div className="grid grid-cols-3 gap-2">
                {photos.map((photo) => <figure key={photo.id} className="relative overflow-hidden rounded-lg border bg-background">
                  <img src={photo.dataUrl} alt={`Фото осмотра: ${photo.name}`} className="aspect-square w-full object-cover" />
                  <button type="button" className="absolute right-1 top-1 flex h-9 w-9 items-center justify-center rounded-full bg-background/90 shadow" onClick={() => setPhotos((current) => current.filter((item) => item.id !== photo.id))} aria-label={`Удалить фото ${photo.name}`}><X className="h-4 w-4" /></button>
                  <figcaption className="truncate px-2 py-1 text-[10px] text-muted-foreground">{photo.name}</figcaption>
                </figure>)}
              </div>}
              <p className="text-xs text-muted-foreground">Голос преобразуется в текст. Фото отправляются в ИИ для анализа, сжимаются на устройстве и не сохраняются в смете.</p>
            </div>
            <div className="space-y-1.5">
              <label htmlFor="ai-client-name" className="text-sm font-medium">Имя клиента или адрес объекта <span className="font-normal text-muted-foreground">(необязательно)</span></label>
              <Input id="ai-client-name" value={clientName} onChange={(event) => { setClientName(event.target.value); saveRequestKey.current = null; }} placeholder="Например, Андрей Анатольевич" />
            </div>
            <Button className="min-h-11 bg-amber-500 font-medium text-stone-950 hover:bg-amber-600" onClick={() => void analyze()} disabled={!description.trim() || isAnalyzing}>
              {isAnalyzing ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Bot className="mr-2 h-4 w-4" />}
              {isAnalyzing ? "Анализирую…" : "Подготовить черновик"}
            </Button>
            {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
            <p className="rounded-lg border border-stone-200 bg-stone-50/70 p-3 text-xs text-muted-foreground dark:border-border dark:bg-muted/30">ИИ использует действующий каталог и обезличенную историю смет. Рекомендации, расчёт материалов и объёмы остаются черновыми — сверьте их с объектом перед сохранением и закупкой.</p>
          </CardContent>
        </Card>
        <Card className={`border-stone-200/80 shadow-sm dark:border-border ${isMobile && mobileStep !== "inspection" ? "hidden" : ""}`}>
          <CardHeader className="pb-3"><div className="flex items-start justify-between gap-3"><CardTitle>Осмотр и недостающие данные</CardTitle>{draft?.historyContext && <button type="button" className="rounded-full p-1 text-muted-foreground outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring" title={`Сверено с ${draft.historyContext.estimatesAnalyzed} сметами и ${draft.historyContext.workLinesAnalyzed} строками. Учтено отзывов специалистов: ${draft.historyContext.feedbackCount}. Попыток ИИ: ${draft.modelAttempts || 1}.`} aria-label="Подробности анализа"><Info className="h-4 w-4" /></button>}</div></CardHeader>
          <CardContent className="space-y-4">
            {!draft && <p className="text-sm text-muted-foreground">Результат анализа появится здесь.</p>}
            {draft && <>
              {draft.safety && <div role="alert" className={`rounded-md border p-3 text-sm ${draft.safety.level === "urgent" ? "border-destructive/40 bg-destructive/5 text-destructive" : "border-amber-500/40 bg-amber-500/5 text-amber-900"}`}>
                <p className="flex items-center gap-2 font-semibold"><AlertTriangle className="h-4 w-4 shrink-0" />{draft.safety.level === "urgent" ? "Возможна аварийная ситуация" : "Нужен осмотр электрика"}</p>
                <p className="mt-1">{draft.safety.message}</p>
                {!!draft.safety.signs.length && <p className="mt-1 text-xs">Признаки: {draft.safety.signs.join(", ")}.</p>}
              </div>}
              <p className="text-sm leading-relaxed">{draft.summary || "Предварительный перечень по описанию объекта."}</p>
              {(draft.location || draft.objectType || draft.lines.length > 0) && <div className="flex flex-wrap gap-2">
                {draft.objectType && <span className="inline-flex items-center rounded-full border bg-muted/40 px-2.5 py-1 text-xs font-medium">{draft.objectType}</span>}
                {draft.location && <span className="inline-flex items-center rounded-full border bg-muted/40 px-2.5 py-1 text-xs">{draft.location}</span>}
                {draft.lines.length > 0 && <span className="inline-flex items-center rounded-full border bg-muted/40 px-2.5 py-1 text-xs tabular-nums">{draft.lines.length} работ</span>}
              </div>}
              {!!draft.completedWork.length && <div className="rounded-xl border border-emerald-200/70 bg-emerald-50/70 p-3.5 dark:border-emerald-900/60 dark:bg-emerald-950/20"><h3 className="mb-2 flex items-center gap-2 text-sm font-semibold text-emerald-900 dark:text-emerald-200"><Check className="h-4 w-4" />Уже выполнено</h3><ul className="space-y-1 text-sm text-emerald-950/80 dark:text-emerald-100/80">{draft.completedWork.map((work, i) => <li key={`${i}-${work}`} className="flex gap-2"><Check className="mt-0.5 h-4 w-4 shrink-0 text-emerald-700 dark:text-emerald-300" />{work}</li>)}</ul></div>}
              {!!draft.completedLines.length && <div className="space-y-2 rounded-md border border-emerald-600/20 bg-emerald-600/5 p-3">
                <h3 className="text-sm font-semibold">Вы отметили как уже выполненное</h3>
                {draft.completedLines.map((line) => <div key={line.catalog_item_id} className="flex flex-wrap items-center justify-between gap-2 text-sm">
                  <span>{line.description}</span>
                  <Button type="button" variant="outline" size="sm" onClick={() => restoreCompletedLine(line.catalog_item_id)}><Undo2 className="mr-2 h-4 w-4" />Вернуть в смету</Button>
                </div>)}
              </div>}
              {!!draft.questions.length && <div className="rounded-xl border border-amber-200/70 bg-amber-50/70 p-3.5 dark:border-amber-900/60 dark:bg-amber-950/20"><h3 className="mb-2 flex items-center gap-2 text-sm font-semibold text-amber-950 dark:text-amber-200"><Info className="h-4 w-4" />Нужно уточнить</h3><ul className="space-y-1.5 text-sm text-amber-950/80 dark:text-amber-100/80">{draft.questions.map((question, i) => <li key={`${i}-${question}`}>• {question}</li>)}</ul></div>}
              {!!draft.technical_warnings?.length && <div className="space-y-2 rounded-xl border border-amber-300 bg-amber-50 p-3.5 text-amber-950 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-100" role="status"><h3 className="flex items-center gap-2 text-sm font-semibold"><AlertTriangle className="h-4 w-4" />Техническая проверка</h3>{draft.technical_warnings.map((warning, index) => <div key={`${index}-${warning.title}`} className="text-sm"><p className="font-medium">{warning.title}</p><p className="mt-1">{warning.message}</p><p className="mt-1 text-xs opacity-80">Основание: «{warning.evidence}»</p></div>)}</div>}
              {!!draft.questions.length && <div className="space-y-2">
                <label htmlFor="ai-inspection-answers" className="text-sm font-medium">Ваши уточнения</label>
                <Textarea id="ai-inspection-answers" value={answers} onChange={(event) => setAnswers(event.target.value)} rows={3} maxLength={4000} placeholder="Ответьте на вопросы: количество, длина, материал, что предстоит выполнить…" />
                <div className="flex flex-wrap gap-2">{["Опрессовка выполняется", "Соединения сварные", "Щит меняем", "Автоматы оставляем"].map((answer) => <Button key={answer} size="sm" variant="outline" className="h-8 rounded-full text-xs" onClick={() => appendAnswer(answer)}><Plus className="mr-1 h-3 w-3" />{answer}</Button>)}</div>
                <Button variant="outline" onClick={() => analyze(true)} disabled={!answers.trim() || isAnalyzing}>
                  {isAnalyzing && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                  Пересчитать по ответам
                </Button>
              </div>}
            </>}
            {draft && <Button type="button" variant="outline" className="min-h-11 w-full" onClick={() => setMobileStep("estimate")}>
              Проверить позиции сметы <ChevronRight className="ml-1 h-4 w-4" />
            </Button>}
          </CardContent>
        </Card>
      </div>
      {draft && <Card className={isMobile && mobileStep !== "estimate" ? "hidden" : ""}>
        <CardHeader className="flex flex-row items-center justify-between gap-3">
          <CardTitle>Предварительная смета</CardTitle>
          {isMobile && <Button type="button" variant="outline" className="min-h-11 shrink-0" onClick={() => setMobileStep("inspection")}><ChevronLeft className="mr-1 h-4 w-4" /> Осмотр</Button>}
        </CardHeader>
        <CardContent className="space-y-3">
          {draftNeedsRefresh && <p role="alert" className="rounded-md border border-amber-500/40 bg-amber-500/5 p-3 text-sm text-amber-900">Описание объекта изменилось после анализа. Повторите анализ, чтобы не сохранить устаревшие предложения.</p>}
          {draft.lines.length === 0 && <p className="text-sm text-muted-foreground">{draft.completedLines.length || (draft.candidateCatalogItemIds?.length || 0) > 0
            ? "Все предложенные работы отмечены выполненными или исключены. Верните нужную работу в смету, если хотите добавить её."
            : "В каталоге не нашлось предстоящих работ по этому описанию. Если работа нужна, добавьте её в активный каталог или уточните формулировку."}</p>}
          {!!draft.lines.length && <div className="overflow-hidden rounded-xl border border-stone-200/80 dark:border-border">
            <div className="hidden grid-cols-[minmax(0,1fr)_135px_150px_84px] gap-3 bg-stone-50 px-4 py-2 text-xs font-medium text-muted-foreground dark:bg-muted/30 md:grid"><span>Работа</span><span>Количество</span><span className="text-right">Цена / сумма</span><span /></div>
            <div className="divide-y divide-stone-200/70 dark:divide-border">{draft.lines.map((line, index) => <div key={line.catalog_item_id} className="grid items-center gap-3 p-3 sm:p-4 md:grid-cols-[minmax(0,1fr)_135px_150px_84px]">
              <div className="min-w-0"><p className="font-semibold">{line.description}</p><p className="mt-0.5 text-xs text-muted-foreground">{line.reason || "Позиция действующего каталога"}</p>
                {line.quantity_evidence && <p className="mt-1 text-xs text-emerald-700 dark:text-emerald-300">Объём подтверждён описанием: «{line.quantity_evidence}»</p>}
                {line.quantity_source === "history" && <p className="mt-1 text-xs font-medium text-amber-800 dark:text-amber-300">Количество взято из прошлой сметы. Измените или подтвердите его перед сохранением.</p>}
                {line.historyEvidence && line.historyEvidence.historicalEstimateCount > 0 && <p className="mt-1 text-xs text-muted-foreground">История: {line.historyEvidence.reviewedEstimateCount > 0 ? `${line.historyEvidence.reviewedEstimateCount} согласованных смет` : `${line.historyEvidence.historicalEstimateCount} смет`}; типичный объём {line.historyEvidence.typicalQuantity} {line.unit}. Справочный показатель.</p>}
              </div>
              <div className="flex flex-wrap items-center gap-2"><label className="flex items-center gap-2"><Input className={`h-10 w-24 tabular-nums ${line.quantity === null || line.quantity_source === "history" ? "border-amber-400 bg-amber-50/50 focus-visible:ring-amber-400 dark:bg-amber-950/20" : ""}`} aria-label={`Количество: ${line.description}`} type="number" min="0.01" step="any" placeholder="0" value={line.quantity ?? ""} onChange={(event) => updateLineQuantity(index, event.target.value)} /><span className="text-xs text-muted-foreground">{line.unit}</span></label>{line.quantity_source === "history" && <Button type="button" size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => confirmHistoricalQuantity(index)}>Подтвердить</Button>}</div>
              <div className="text-right text-sm tabular-nums"><div>{line.unit_price.toLocaleString("ru-RU")} руб. / {line.unit}</div><div className="font-semibold">{line.quantity ? `${(line.quantity * line.unit_price).toLocaleString("ru-RU")} руб.` : "объём не задан"}</div></div>
              <div className="flex justify-end gap-1"><Button type="button" variant="ghost" size="icon" className="h-10 w-10 text-muted-foreground hover:text-emerald-700" aria-label={`Уже выполнено: ${line.description}`} title="Отметить как уже выполненное" onClick={() => markLineCompleted(index)}><CheckCheck className="h-4 w-4" /></Button><Button type="button" variant="ghost" size="icon" className="h-10 w-10 text-muted-foreground hover:text-destructive" aria-label={`Удалить ${line.description}`} title="Убрать из предложения" onClick={() => removeLine(index)}><Trash2 className="h-4 w-4" /></Button></div>
            </div>)}</div>
          </div>}

          <div className="space-y-2 rounded-lg border bg-background p-3">
            <label htmlFor="ai-add-catalog-line" className="flex items-center gap-2 text-sm font-medium"><Search className="h-4 w-4" />Добавить позицию из прайса</label>
            <Input id="ai-add-catalog-line" value={catalogSearch} onChange={(event) => setCatalogSearch(event.target.value)} placeholder="Начните вводить название работы…" />
            {!!matchingPresets.length && <div className="divide-y rounded-md border">{matchingPresets.map((preset) => <button key={preset.id} type="button" className="flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-sm hover:bg-muted/60 focus-visible:bg-muted/60 disabled:opacity-50" onClick={() => addCatalogLine(preset)} disabled={draft.lines.some((line) => line.catalog_item_id === preset.id)}><span><span className="block font-medium">{preset.name}</span><span className="text-xs text-muted-foreground">{preset.unit} · {Number(preset.base_price ?? preset.unit_price).toLocaleString("ru-RU")} руб.</span></span><Plus className="h-4 w-4 shrink-0" /></button>)}</div>}
            {catalogSearch && !matchingPresets.length && <p className="text-xs text-muted-foreground">В активном прайсе нет совпадений.</p>}
          </div>

          {!!draft.recommended_upsells?.length && <div className="space-y-3 rounded-xl border border-amber-200/70 bg-amber-50/40 p-3.5 dark:border-amber-900/60 dark:bg-amber-950/10"><div><h3 className="font-semibold">Часто добавляют к этим работам</h3><p className="mt-0.5 text-xs text-muted-foreground">Проверьте, нужны ли эти этапы. Они не попадут в смету без вашего действия.</p></div><div className="grid gap-2 sm:grid-cols-2">{draft.recommended_upsells.map((recommendation) => <div key={recommendation.catalog_item_id} className="flex items-start justify-between gap-3 rounded-lg border bg-card p-3"><div className="min-w-0"><p className="text-sm font-medium">{recommendation.description}</p><p className="mt-1 text-xs text-muted-foreground">{recommendation.reason}</p><p className="mt-1 text-xs tabular-nums text-muted-foreground">{recommendation.unit_price.toLocaleString("ru-RU")} руб. / {recommendation.unit}</p></div><Button type="button" size="sm" className="shrink-0 bg-amber-500 text-stone-950 hover:bg-amber-600" onClick={() => addRecommendedUpsell(recommendation)}><Plus className="mr-1 h-3.5 w-3.5" />Добавить</Button></div>)}</div></div>}

          {!!draft.materials_estimate?.length && <details className="group rounded-xl border border-stone-200/80 bg-card p-3.5 dark:border-border" open><summary className="flex cursor-pointer list-none items-center justify-between gap-3"><span className="flex items-center gap-2 font-semibold"><PackageCheck className="h-4 w-4" />Черновой список материалов <span className="text-xs font-normal text-muted-foreground">({draft.materials_estimate.length})</span></span><span className="text-xs text-primary group-open:hidden">Показать</span><span className="hidden text-xs text-primary group-open:inline">Свернуть</span></summary><div className="mt-3 space-y-2">{draft.materials_estimate.map((material, index) => <div key={`${material.name}-${index}`} className="flex flex-wrap items-start justify-between gap-2 border-t py-2 text-sm"><div><p className="font-medium">{material.name}</p><p className="text-xs text-muted-foreground">{material.quantity_basis}</p>{material.reason && <p className="mt-0.5 text-xs text-muted-foreground">{material.reason}</p>}</div><span className="shrink-0 font-semibold tabular-nums">{material.quantity === null ? "уточнить" : `≈ ${material.quantity.toLocaleString("ru-RU")} ${material.unit}`}</span></div>)}<div className="flex flex-wrap items-center justify-between gap-2 pt-1"><p className="text-xs text-muted-foreground">Ориентир для закупки, не спецификация. Проверьте материал и фактический расход.</p><Button type="button" size="sm" variant="outline" onClick={() => void copyMaterials()}><ClipboardCopy className="mr-2 h-4 w-4" />Скопировать список для магазина</Button></div>{copyError && <p role="status" className="text-xs text-muted-foreground">{copyError}</p>}</div></details>}

          {!!draft.similar_estimates?.length && <section className="space-y-3 rounded-xl border p-3.5"><div><h3 className="font-semibold">Похожие согласованные сметы</h3><p className="mt-0.5 text-xs text-muted-foreground">Исторические количества требуют проверки и не подтверждают объём нового объекта.</p></div>{draft.similar_estimates.map((similar) => <div key={similar.id} className="flex flex-col gap-3 rounded-lg border bg-muted/10 p-3 sm:flex-row sm:items-center sm:justify-between"><div className="min-w-0"><p className="font-medium">{similar.title}</p><p className="mt-0.5 text-xs text-muted-foreground">{similar.created_at ? new Date(similar.created_at).toLocaleDateString("ru-RU", { month: "long", year: "numeric" }) : "Дата не указана"} · сходство {similar.similarity}% · сумма {similar.total.toLocaleString("ru-RU")} руб.</p>{similar.additional_work.length > 0 && <p className="mt-1 text-xs text-muted-foreground">Дополнительно: {similar.additional_work.join(", ")}</p>}</div><Button type="button" size="sm" variant="outline" className="shrink-0" onClick={() => loadSimilarEstimate(similar)} disabled={similar.lines.every((line) => draft.lines.some((current) => current.catalog_item_id === line.catalog_item_id))}><Plus className="mr-2 h-4 w-4" />Загрузить шаблон</Button></div>)}</section>}

          <div className={`flex flex-wrap items-center justify-between gap-3 rounded-xl bg-stone-100/80 p-4 dark:bg-muted/40 ${isMobile ? "hidden" : ""}`}>
            <p className="font-semibold tabular-nums">Итого по заполненным объёмам: <span className="text-xl">{total.toLocaleString("ru-RU")} руб.</span></p>
            <Button className="bg-amber-500 font-medium text-stone-950 hover:bg-amber-600" onClick={save} disabled={!canSaveAIDraft(draft.lines) || draftNeedsRefresh || isSaving}>
              {isSaving ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Save className="mr-2 h-4 w-4" />}
              Сохранить как смету
            </Button>
          </div>
          {saveError && <p role="alert" className="text-sm text-destructive">{saveError}</p>}
          {!canSaveAIDraft(draft.lines) && <p className="text-xs text-muted-foreground">Заполните неизвестные объёмы. Строки из прошлых смет нужно вручную подтвердить или скорректировать.</p>}
          {draft.draftId && <AIEstimateFeedback
            key={draft.draftId}
            draftId={draft.draftId}
            candidateCatalogItemIds={draft.candidateCatalogItemIds || draft.lines.map((line) => line.catalog_item_id)}
            currentLines={draft.lines.map((line) => ({ catalog_item_id: line.catalog_item_id, quantityCorrected: line.quantity_source === "user" }))}
            completedCatalogItemIds={draft.completedLines.map((line) => line.catalog_item_id)}
          />}
        </CardContent>
      </Card>}
      {draft && isMobile && mobileStep === "estimate" && (
        <div className="fixed inset-x-0 z-40 border-t bg-background/95 px-3 pt-2 shadow-[0_-4px_22px_-14px_rgba(0,0,0,0.35)] backdrop-blur" style={{ bottom: `calc(${keyboardInset}px + env(safe-area-inset-bottom))`, paddingBottom: "calc(0.5rem + env(safe-area-inset-bottom))" }}>
          <div className="mx-auto flex max-w-5xl items-center gap-3">
            <div className="min-w-0 flex-1"><p className="text-[11px] text-muted-foreground">Итого по заполненным объёмам</p><p className="truncate text-base font-semibold tabular-nums">{total.toLocaleString("ru-RU")} руб.</p></div>
            <Button className="min-h-11 shrink-0 bg-amber-500 text-stone-950 hover:bg-amber-600" onClick={() => void save()} disabled={!canSaveAIDraft(draft.lines) || draftNeedsRefresh || isSaving}>
              {isSaving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
              Сохранить
            </Button>
          </div>
        </div>
      )}
    </div>
  );
};

export default AIEstimator;
