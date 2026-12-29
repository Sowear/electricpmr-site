import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import {
  Plus, Search, FileText, Send, Eye, Trash2, MoreHorizontal, Bot, Copy, Phone, ChevronLeft, ChevronRight, Loader2,
} from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { useEstimates, useCreateEstimate, useDeleteEstimate, type EstimateListFilter } from "@/hooks/useEstimates";
import { useDuplicateEstimate } from "@/hooks/useProjects";
import { ESTIMATE_STATUSES, CURRENCIES, type Estimate } from "@/types/estimator";
import { useUserRole } from "@/hooks/useUserRole";
import { useDebounce } from "@/hooks/useDebounce";
import { useIsMobile } from "@/hooks/use-mobile";
import { format } from "date-fns";
import { ru } from "date-fns/locale";
import SendEstimateDialog from "./SendEstimateDialog";

const PAGE_SIZE = 25;
const STATUS_FILTERS: Array<{ value: EstimateListFilter; label: string }> = [
  { value: "all", label: "Все" },
  { value: "draft", label: "Черновики" },
  { value: "sent", label: "Согласование" },
  { value: "approved", label: "Согласовано" },
  { value: "in_progress", label: "В работе" },
  { value: "completed", label: "Архив" },
];

const EstimatesList = () => {
  const navigate = useNavigate();
  const [searchQuery, setSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<EstimateListFilter>("all");
  const [page, setPage] = useState(0);
  const [estimateToSend, setEstimateToSend] = useState<Estimate | null>(null);
  const debouncedSearch = useDebounce(searchQuery, 250);
  const { data, isLoading, isFetching, isError, refetch } = useEstimates({
    search: debouncedSearch,
    status: statusFilter,
    page,
    pageSize: PAGE_SIZE,
  });
  const createEstimate = useCreateEstimate();
  const deleteEstimate = useDeleteEstimate();
  const duplicateEstimate = useDuplicateEstimate();
  const { canManageEstimates, canViewPrices, isTechnician } = useUserRole();
  const isMobile = useIsMobile(1280);
  const estimates = data?.items || [];
  const totalPages = Math.max(1, Math.ceil((data?.total || 0) / PAGE_SIZE));

  useEffect(() => setPage(0), [debouncedSearch, statusFilter]);

  const handleCreateNew = async () => {
    const result = await createEstimate.mutateAsync({});
    if (result) navigate(`/estimator/${result.id}`);
  };

  const handleDuplicate = async (estimate: Estimate) => {
    const result = await duplicateEstimate.mutateAsync(estimate.id);
    const newId = typeof result === "string" ? result : (result as { id?: string } | null)?.id;
    if (!newId) return;
    navigate(estimate.project_id ? `/projects/${estimate.project_id}/estimates/${newId}` : `/estimator/${newId}`);
  };

  const getStatusBadge = (status: string) => {
    const statusInfo = ESTIMATE_STATUSES.find((item) => item.value === status);
    return statusInfo ? <Badge className={statusInfo.color}>{statusInfo.label}</Badge> : null;
  };

  const getCurrencySymbol = (code: string) => CURRENCIES.find((currency) => currency.code === code)?.symbol || code;

  const renderActions = (estimate: Estimate) => (
    <DropdownMenu>
      <DropdownMenuTrigger asChild onClick={(event) => event.stopPropagation()}>
        <Button variant="ghost" size="icon" className="min-h-11 min-w-11" aria-label={`Действия для сметы ${estimate.estimate_number}`}>
          <MoreHorizontal className="h-4 w-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" onClick={(event) => event.stopPropagation()}>
        <DropdownMenuItem className="min-h-11" onClick={() => navigate(`/estimator/${estimate.id}`)}>
          <Eye className="mr-2 h-4 w-4" /> Открыть
        </DropdownMenuItem>
        {estimate.client_phone && (
          <DropdownMenuItem className="min-h-11" asChild>
            <a href={`tel:${estimate.client_phone}`}><Phone className="mr-2 h-4 w-4" /> Позвонить клиенту</a>
          </DropdownMenuItem>
        )}
        {canManageEstimates && (
          <>
            <DropdownMenuItem className="min-h-11" onClick={() => setEstimateToSend(estimate)}>
              <Send className="mr-2 h-4 w-4" /> Отправить
            </DropdownMenuItem>
            <DropdownMenuItem className="min-h-11" onClick={() => void handleDuplicate(estimate)} disabled={duplicateEstimate.isPending}>
              <Copy className="mr-2 h-4 w-4" /> Создать версию
            </DropdownMenuItem>
            <DropdownMenuItem
              className="min-h-11 text-destructive focus:text-destructive"
              onClick={() => {
                if (confirm("Удалить смету?")) deleteEstimate.mutate(estimate.id);
              }}
            >
              <Trash2 className="mr-2 h-4 w-4" /> Удалить
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );

  if (isLoading) {
    return <div className="flex h-64 items-center justify-center"><Loader2 className="h-8 w-8 animate-spin text-primary" /></div>;
  }

  return (
    <div className="space-y-5 pb-5">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold">Сметы</h1>
          <p className="text-muted-foreground">{isTechnician ? "Просмотр назначенных смет" : "Управление сметами и расчётами"}</p>
        </div>
        {canManageEstimates && (
          <div className="grid grid-cols-1 gap-2 sm:flex">
            <Button variant="outline" className="min-h-11" onClick={() => navigate("/estimator/assistant")}>
              <Bot className="h-4 w-4" /> ИИ-помощник
            </Button>
            <Button className="min-h-11" onClick={handleCreateNew} disabled={createEstimate.isPending}>
              {createEstimate.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
              Новая смета
            </Button>
          </div>
        )}
      </div>

      <div className="space-y-3">
        <div className="relative w-full sm:max-w-xl">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            placeholder="Номер, клиент, email, телефон или название"
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            className="h-11 pl-10"
            aria-label="Поиск смет"
          />
        </div>
        <div className="-mx-3 flex gap-2 overflow-x-auto px-3 pb-1 sm:mx-0 sm:flex-wrap sm:overflow-visible sm:px-0" aria-label="Фильтр по статусу">
          {STATUS_FILTERS.map((filter) => (
            <Button
              key={filter.value}
              type="button"
              size="sm"
              variant={statusFilter === filter.value ? "default" : "outline"}
              className="min-h-10 shrink-0 rounded-full px-4"
              onClick={() => setStatusFilter(filter.value)}
            >
              {filter.label}
            </Button>
          ))}
        </div>
      </div>

      {isError ? (
        <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-5 text-center">
          <p className="mb-3 text-sm text-destructive">Не удалось загрузить сметы. Проверьте соединение и повторите.</p>
          <Button variant="outline" className="min-h-11" onClick={() => void refetch()}>Повторить</Button>
        </div>
      ) : estimates.length > 0 ? (
        isMobile ? (
          <div className="space-y-2">
            {estimates.map((estimate) => (
              <article
                key={estimate.id}
                className="flex items-start gap-2 rounded-lg border bg-card p-3 active:bg-muted/50"
              >
                <button type="button" className="min-w-0 flex-1 text-left" onClick={() => navigate(`/estimator/${estimate.id}`)}>
                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <span className="flex min-w-0 items-center gap-2 font-mono text-sm font-medium">
                      <FileText className="h-4 w-4 shrink-0 text-muted-foreground" />
                      <span className="truncate">{estimate.estimate_number}</span>
                    </span>
                    {getStatusBadge(estimate.status)}
                  </div>
                  <p className="truncate text-sm font-semibold">{estimate.client_name}</p>
                  {estimate.title && <p className="mt-0.5 truncate text-xs text-muted-foreground">{estimate.title}</p>}
                  <div className="mt-2 flex items-center justify-between gap-3">
                    <span className="text-xs text-muted-foreground">{format(new Date(estimate.created_at), "d MMM yyyy", { locale: ru })}</span>
                    {canViewPrices && <span className="shrink-0 font-semibold tabular-nums">{Number(estimate.total || 0).toLocaleString("ru-RU")} {getCurrencySymbol(estimate.currency)}</span>}
                  </div>
                </button>
                {renderActions(estimate)}
              </article>
            ))}
          </div>
        ) : (
          <div className="overflow-x-auto rounded-lg border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Номер</TableHead><TableHead>Клиент</TableHead>
                  {canViewPrices && <TableHead>Сумма</TableHead>}
                  <TableHead>Статус</TableHead><TableHead>Дата</TableHead><TableHead className="w-14" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {estimates.map((estimate) => (
                  <TableRow key={estimate.id} className="cursor-pointer hover:bg-muted/50" onClick={() => navigate(`/estimator/${estimate.id}`)}>
                    <TableCell className="font-mono text-sm">{estimate.estimate_number}</TableCell>
                    <TableCell>
                      <p className="font-medium">{estimate.client_name}</p>
                      {estimate.client_phone && <a className="text-sm text-muted-foreground hover:text-primary" href={`tel:${estimate.client_phone}`} onClick={(event) => event.stopPropagation()}>{estimate.client_phone}</a>}
                    </TableCell>
                    {canViewPrices && <TableCell className="font-semibold tabular-nums">{Number(estimate.total || 0).toLocaleString("ru-RU")} {getCurrencySymbol(estimate.currency)}</TableCell>}
                    <TableCell>{getStatusBadge(estimate.status)}</TableCell>
                    <TableCell className="text-sm text-muted-foreground">{format(new Date(estimate.created_at), "d MMM yyyy", { locale: ru })}</TableCell>
                    <TableCell>{renderActions(estimate)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )
      ) : (
        <div className="rounded-lg border bg-muted/20 py-12 text-center">
          <FileText className="mx-auto mb-4 h-12 w-12 text-muted-foreground" />
          <h3 className="mb-2 text-lg font-medium">{searchQuery || statusFilter !== "all" ? "Сметы не найдены" : "Нет смет"}</h3>
          <p className="mb-4 text-muted-foreground">{canManageEstimates ? "Создайте смету или измените условия поиска" : "Нет назначенных смет"}</p>
          {canManageEstimates && <Button className="min-h-11" onClick={handleCreateNew}><Plus className="h-4 w-4" /> Создать смету</Button>}
        </div>
      )}

      {data && data.total > PAGE_SIZE && (
        <div className="flex items-center justify-between gap-3 border-t pt-3">
          <p className="text-sm text-muted-foreground">{data.total.toLocaleString("ru-RU")} смет{isFetching ? " · обновление…" : ""}</p>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="icon" className="min-h-11 min-w-11" aria-label="Предыдущая страница" disabled={page === 0 || isFetching} onClick={() => setPage((value) => Math.max(0, value - 1))}><ChevronLeft className="h-4 w-4" /></Button>
            <span className="min-w-16 text-center text-sm tabular-nums">{page + 1} / {totalPages}</span>
            <Button variant="outline" size="icon" className="min-h-11 min-w-11" aria-label="Следующая страница" disabled={page + 1 >= totalPages || isFetching} onClick={() => setPage((value) => Math.min(totalPages - 1, value + 1))}><ChevronRight className="h-4 w-4" /></Button>
          </div>
        </div>
      )}

      <SendEstimateDialog
        open={!!estimateToSend}
        onOpenChange={(open) => { if (!open) setEstimateToSend(null); }}
        estimateId={estimateToSend?.id || ""}
        clientEmail={estimateToSend?.client_email || ""}
      />
    </div>
  );
};

export default EstimatesList;
