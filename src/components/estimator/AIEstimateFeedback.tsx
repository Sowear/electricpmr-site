import { useState } from "react";
import { Loader2, ThumbsDown, ThumbsUp } from "lucide-react";
import { Button } from "@/components/ui/button";
import { getWorkerApiUrl, supabase } from "@/integrations/supabase/client";

type FeedbackIssue = "missing_work" | "extra_work" | "wrong_quantity" | "unsafe" | "other";
type FeedbackLine = { catalog_item_id: string; quantityCorrected?: boolean };

const issueLabels: Record<FeedbackIssue, string> = {
  missing_work: "Не хватает нужной работы",
  extra_work: "Предложена лишняя работа",
  wrong_quantity: "Неверный или неподтверждённый объём",
  unsafe: "Замечание по безопасности",
  other: "Другая ошибка",
};

export default function AIEstimateFeedback({
  draftId,
  candidateCatalogItemIds,
  currentLines,
  completedCatalogItemIds = [],
}: {
  draftId: string;
  candidateCatalogItemIds: string[];
  currentLines: FeedbackLine[];
  completedCatalogItemIds?: string[];
}) {
  const [rating, setRating] = useState<"helpful" | "needs_improvement" | null>(null);
  const [issues, setIssues] = useState<FeedbackIssue[]>([]);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState("");

  const send = async (value: "helpful" | "needs_improvement") => {
    if (busy || sent) return;
    if (value === "needs_improvement" && !issues.length) {
      setError("Выберите, что именно стоит исправить.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) throw new Error("Сессия не найдена. Войдите в систему повторно.");
      const lineById = new Map(currentLines.map((line) => [line.catalog_item_id, line]));
      const completedIds = new Set(completedCatalogItemIds);
      const response = await fetch(getWorkerApiUrl("/api/ai-estimator/feedback"), {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.access_token}` },
        body: JSON.stringify({
          draftId,
          rating: value,
          issues: value === "needs_improvement" ? issues : [],
          lines: candidateCatalogItemIds.map((catalog_item_id) => {
            const line = lineById.get(catalog_item_id);
            return {
              catalog_item_id,
              decision: completedIds.has(catalog_item_id) ? "completed" : line ? "kept" : "removed",
              quantityCorrected: line?.quantityCorrected === true,
            };
          }),
        }),
      });
      const result = await response.json().catch(() => null);
      if (!response.ok) throw new Error(typeof result?.error === "string" ? result.error : "Не удалось сохранить отзыв.");
      setRating(value);
      setSent(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Не удалось сохранить отзыв.");
    } finally {
      setBusy(false);
    }
  };

  const toggleIssue = (issue: FeedbackIssue) => {
    setError("");
    setIssues((current) => current.includes(issue) ? current.filter((item) => item !== issue) : [...current, issue]);
  };

  return <div className="space-y-3 rounded-md border p-3" aria-live="polite">
    <div>
      <p className="text-sm font-medium">Оцените точность предложения</p>
      <p className="text-xs text-muted-foreground">Обезличенные отзывы и исправления помогут точнее ранжировать работы в следующих сметах.</p>
    </div>
    {sent ? <p className="text-sm text-emerald-700">Спасибо. Отзыв сохранён для улучшения будущих предложений.</p> : <>
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" size="sm" className="min-h-11" disabled={busy} onClick={() => send("helpful")}>
          {busy && rating !== "needs_improvement" ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <ThumbsUp className="mr-2 h-4 w-4" />}Полезно
        </Button>
        <Button type="button" variant="outline" size="sm" className="min-h-11" disabled={busy} onClick={() => { setRating("needs_improvement"); setError(""); }}>
          <ThumbsDown className="mr-2 h-4 w-4" />Есть ошибки
        </Button>
      </div>
      {rating === "needs_improvement" && <div className="space-y-2">
        <fieldset className="grid gap-2 sm:grid-cols-2">
          <legend className="sr-only">Что нужно исправить</legend>
          {(Object.entries(issueLabels) as [FeedbackIssue, string][]).map(([issue, label]) => <label key={issue} className="flex min-h-11 items-center gap-2 text-sm">
            <input type="checkbox" checked={issues.includes(issue)} onChange={() => toggleIssue(issue)} />{label}
          </label>)}
        </fieldset>
        <Button type="button" size="sm" className="min-h-11" onClick={() => send("needs_improvement")} disabled={busy || !issues.length}>
          {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}Отправить отзыв
        </Button>
      </div>}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    </>}
  </div>;
}
