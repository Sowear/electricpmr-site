import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Bot, CheckCheck, Loader2, Plus, Trash2, Undo2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { getWorkerApiUrl, supabase } from "@/integrations/supabase/client";
import AIEstimateFeedback from "@/components/estimator/AIEstimateFeedback";

type ProposalLine = {
  catalog_item_id: string;
  description: string;
  unit: string;
  quantity: number | null;
  quantity_source?: "explicit" | "unknown" | "user";
  unit_price: number;
  reason: string;
  historyEvidence?: {
    historicalEstimateCount: number;
    reviewedEstimateCount: number;
    typicalQuantity: number;
    feedback: { removed: number; quantityCorrected: number } | null;
  } | null;
};
type SafetyAdvisory = { level: "urgent" | "caution"; signs: string[]; message: string } | null;

export default function AIEstimateChangeDialog({ estimateId, open, onOpenChange }: { estimateId: string; open: boolean; onOpenChange: (open: boolean) => void }) {
  const [instruction, setInstruction] = useState("");
  const [lines, setLines] = useState<ProposalLine[]>([]);
  const [completedLines, setCompletedLines] = useState<ProposalLine[]>([]);
  const [completedWork, setCompletedWork] = useState<string[]>([]);
  const [draftId, setDraftId] = useState("");
  const [candidateCatalogItemIds, setCandidateCatalogItemIds] = useState<string[]>([]);
  const [safety, setSafety] = useState<SafetyAdvisory>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const queryClient = useQueryClient();

  const propose = async () => {
    setBusy(true);
    setError("");
    setLines([]);
    setCompletedLines([]);
    setCompletedWork([]);
    setSafety(null);
    setDraftId("");
    setCandidateCatalogItemIds([]);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      const response = await fetch(getWorkerApiUrl("/api/ai-estimator/draft"), {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${session?.access_token || ""}` },
        body: JSON.stringify({ description: instruction, estimateId }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || "Не удалось подготовить изменения");
      setLines(Array.isArray(data.lines) ? data.lines : []);
      setCompletedWork(Array.isArray(data.completedWork) ? data.completedWork : []);
      setDraftId(typeof data.draftId === "string" ? data.draftId : "");
      setCandidateCatalogItemIds(Array.isArray(data.candidateCatalogItemIds) ? data.candidateCatalogItemIds : (Array.isArray(data.lines) ? data.lines.map((line: ProposalLine) => line.catalog_item_id) : []));
      setSafety(data.safety || null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Ошибка");
    } finally {
      setBusy(false);
    }
  };

  const apply = async () => {
    if (!lines.length || lines.some((line) => !line.quantity || line.quantity <= 0)) return;
    setBusy(true);
    setError("");
    try {
      const { data: { session } } = await supabase.auth.getSession();
      const response = await fetch(getWorkerApiUrl("/api/ai-estimator/add-lines"), {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${session?.access_token || ""}` },
        body: JSON.stringify({ estimateId, lines: lines.map(({ catalog_item_id, quantity }) => ({ catalog_item_id, quantity })) }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || "Не удалось применить изменения");
      await queryClient.invalidateQueries({ queryKey: ["estimate", estimateId] });
      onOpenChange(false);
      setInstruction("");
      setLines([]);
      setCompletedLines([]);
      setCompletedWork([]);
      setSafety(null);
      setDraftId("");
      setCandidateCatalogItemIds([]);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Не удалось применить изменения");
    } finally {
      setBusy(false);
    }
  };

  const markCompleted = (line: ProposalLine) => {
    setLines((current) => current.filter((item) => item.catalog_item_id !== line.catalog_item_id));
    setCompletedLines((current) => [...current, line]);
  };

  const restoreCompleted = (line: ProposalLine) => {
    setCompletedLines((current) => current.filter((item) => item.catalog_item_id !== line.catalog_item_id));
    setLines((current) => current.some((item) => item.catalog_item_id === line.catalog_item_id) ? current : [...current, line]);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Добавить работы через ИИ</DialogTitle>
          <DialogDescription>Опишите дополнительные работы. Цены будут взяты из действующего каталога; состав и объёмы подтвердите перед добавлением.</DialogDescription>
        </DialogHeader>
        <Textarea value={instruction} onChange={(event) => setInstruction(event.target.value)} placeholder="Например: добавить 4 двойные розетки и 2 светильника" rows={4} />
        <Button type="button" onClick={propose} disabled={!instruction.trim() || busy}>
          {busy ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Bot className="mr-2 h-4 w-4" />}
          {busy ? "Подбираю работы…" : "Предложить работы"}
        </Button>
        {safety && <div role="alert" className={`rounded-md border p-3 text-sm ${safety.level === "urgent" ? "border-destructive/40 bg-destructive/5 text-destructive" : "border-amber-500/40 bg-amber-500/5 text-amber-900"}`}>
          <p className="flex items-center gap-2 font-semibold"><AlertTriangle className="h-4 w-4 shrink-0" />{safety.level === "urgent" ? "Возможна аварийная ситуация" : "Нужен осмотр электрика"}</p>
          <p className="mt-1">{safety.message}</p>
          {!!safety.signs.length && <p className="mt-1 text-xs">Признаки: {safety.signs.join(", ")}.</p>}
        </div>}
        {!!completedWork.length && <div className="rounded-md border border-emerald-600/20 bg-emerald-600/5 p-3">
          <p className="text-sm font-semibold">По описанию уже выполнено</p>
          <ul className="mt-1 list-inside list-disc text-sm text-muted-foreground">{completedWork.map((work, index) => <li key={`${index}-${work}`}>{work}</li>)}</ul>
        </div>}
        {lines.map((line) => <div key={line.catalog_item_id} className="space-y-2 border-b pb-3">
          <div>
            <p className="text-sm font-medium">{line.description}</p>
            <p className="text-xs text-muted-foreground">{line.reason || "Позиция действующего каталога"}</p>
            {line.historyEvidence && line.historyEvidence.historicalEstimateCount > 0 && <p className="mt-1 text-xs text-muted-foreground">
              История: {line.historyEvidence.reviewedEstimateCount > 0 ? `${line.historyEvidence.reviewedEstimateCount} согласованных смет` : `${line.historyEvidence.historicalEstimateCount} смет`}; типичный объём {line.historyEvidence.typicalQuantity} {line.unit}. Только ориентир.
            </p>}
            {line.historyEvidence?.feedback && <p className="mt-1 text-xs text-muted-foreground">Специалисты исключали эту позицию {line.historyEvidence.feedback.removed} раз и корректировали её объём {line.historyEvidence.feedback.quantityCorrected} раз.</p>}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Input aria-label={`Объём: ${line.description}`} className="w-28" type="number" min="0.01" step="any" value={line.quantity ?? ""} placeholder="Объём" onChange={(event) => setLines((current) => current.map((item) => item.catalog_item_id === line.catalog_item_id ? { ...item, quantity: event.target.value ? Number(event.target.value) : null, quantity_source: event.target.value ? "user" : "unknown" } : item))} />
            <span className="text-sm text-muted-foreground">{line.unit_price.toLocaleString("ru-RU")} руб. / {line.unit}</span>
            <Button type="button" variant="outline" size="sm" className="min-h-11" disabled={busy} onClick={() => markCompleted(line)}><CheckCheck className="mr-2 h-4 w-4" />Уже выполнено</Button>
            <Button type="button" variant="ghost" size="icon" className="min-h-11 min-w-11" aria-label={`Удалить ${line.description}`} title="Убрать из предложения" disabled={busy} onClick={() => setLines((current) => current.filter((item) => item.catalog_item_id !== line.catalog_item_id))}><Trash2 className="h-4 w-4" /></Button>
          </div>
        </div>)}
        {!!completedLines.length && <div className="space-y-2 rounded-md border border-emerald-600/20 bg-emerald-600/5 p-3">
          <p className="text-sm font-semibold">Не добавлять: уже выполнено</p>
          {completedLines.map((line) => <div key={line.catalog_item_id} className="flex flex-wrap items-center justify-between gap-2 text-sm">
            <span>{line.description}</span>
            <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => restoreCompleted(line)}><Undo2 className="mr-2 h-4 w-4" />Вернуть</Button>
          </div>)}
        </div>}
        {draftId && <AIEstimateFeedback
          key={draftId}
          draftId={draftId}
          candidateCatalogItemIds={candidateCatalogItemIds}
          currentLines={lines.map((line) => ({ catalog_item_id: line.catalog_item_id, quantityCorrected: line.quantity_source === "user" }))}
          completedCatalogItemIds={completedLines.map((line) => line.catalog_item_id)}
        />}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <DialogFooter>
          <Button type="button" onClick={apply} disabled={!lines.length || busy || lines.some((line) => !line.quantity || line.quantity <= 0)}>
            {busy ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Plus className="mr-2 h-4 w-4" />}
            Добавить выбранные работы
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
