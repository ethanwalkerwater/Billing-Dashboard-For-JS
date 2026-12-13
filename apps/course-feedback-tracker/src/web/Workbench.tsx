import { Download, RefreshCw, Search } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { TASK_OWNERS, TASK_STATUS_LABELS, collectionMonthToCourseMonth, courseMonthToCollectionMonth, isFeedbackOpen, latestOpenCourseMonth, sendBlockedReason, shiftMonth } from "@/domain";
import { monthlyTaskKey, uniqueStudentMonths } from "@/domain/monthly-feedback";
import type { TaskStatus } from "@/domain";
import { cn } from "@/lib/utils";
import type { StoredFeedbackTask } from "@/server/tasks/types";
import { canViewDetail } from "@/shared/roles";
import { PageHeader, useRole } from "./AppNav";
import type { Page } from "./AppNav";
import { BulkBar } from "./BulkBar";
import { DuplicateNotice } from "./DuplicateNotice";
import { MultiSelectFilter } from "./MultiSelectFilter";
import { QrBatchDialog } from "./QrBatchDialog";
import { SyncDetails } from "./SyncDetails";
import { SyncStatus, feedbackIsStale, useSyncTimes } from "./SyncStatus";
import type { SyncSummary } from "./SyncDetails";
import { TaskSheet } from "./TaskSheet";
import { TaskTable } from "./TaskTable";
import { UnmatchedBanner } from "./UnmatchedBanner";
import { callFeedbackApi } from "./cloudbase";
import { buildTasksCsv } from "./export-tasks";
import { loadMonthlyLinks } from "./monthly-links";
import { downloadBlob, downloadQrZip } from "./qr";
import type { BatchProgress } from "./qr";
import { pinNewTasks } from "./task-list";
import { EMPTY_FILTERS, UNASSIGNED_OWNER, filterTasks, sortTasks, useTaskCounts, useWorkbenchData } from "./useWorkbenchData";
import type { SortKey } from "./useWorkbenchData";

const STATUS_ORDER: TaskStatus[] = ["unsent", "sent", "completed", "declined"];

/**
 * 默认看最新开放的一轮：每月 1–14 号是上个月课程，15 号起是本月课程（规则见 isFeedbackOpen）。
 * 内部仍用收集月份（课程月份 + 1）当这一轮的键，数据库、任务 ID 都不用改。
 */
function currentRound(): string {
  return courseMonthToCollectionMonth(latestOpenCourseMonth());
}

/** 本月课程这一轮（不管开没开放）：后台自动对账的范围。 */
function calendarRound(): string {
  const now = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit" }).format(new Date()).slice(0, 7);
  return shiftMonth(now, 1);
}

/** 「2026年10月课程」——下拉按课程月份选，不依赖浏览器语言。 */
function monthLabel(collectionMonth: string): string {
  const [year, month] = collectionMonthToCourseMonth(collectionMonth).split("-").map(Number);
  return `${year}年${month}月课程`;
}

function Stat({
  label,
  value,
  hint,
  selected,
  onClick,
}: {
  label: string;
  value: React.ReactNode;
  hint?: React.ReactNode;
  selected?: boolean;
  onClick?: () => void;
}) {
  return (
    <Card
      role={onClick ? "button" : undefined}
      tabIndex={onClick ? 0 : undefined}
      onClick={onClick}
      onKeyDown={(event) => {
        if (onClick && (event.key === "Enter" || event.key === " ")) onClick();
      }}
      className={cn("gap-1 py-4", onClick && "hover:bg-accent/40 cursor-pointer transition-colors", selected && "border-primary ring-1 ring-primary")}
    >
      <CardHeader className="px-4">
        <CardDescription>{label}</CardDescription>
        <CardTitle className="text-2xl tabular-nums">{value}</CardTitle>
        {hint ? <div className="text-muted-foreground text-xs">{hint}</div> : null}
      </CardHeader>
    </Card>
  );
}

export function Workbench({
  page,
  onPageChange,
  onSignOut,
}: {
  page: Page;
  onPageChange: (page: Page) => void;
  onSignOut: () => void | Promise<void>;
}) {
  const [collectionMonth, setCollectionMonth] = useState(currentRound);
  const [filters, setFilters] = useState(EMPTY_FILTERS);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [activeTask, setActiveTask] = useState<StoredFeedbackTask | null>(null);
  const [sortKey, setSortKey] = useState<SortKey>("teacher");
  const [sortAsc, setSortAsc] = useState(true);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [sync, setSync] = useState<SyncSummary | null>(null);
  const [batch, setBatch] = useState<BatchProgress | null>(null);
  /** 生成名单刚建出的任务：置顶 + 高亮，换月份清空 */
  const [newTaskIds, setNewTaskIds] = useState<Set<string>>(() => new Set());
  const batchAbort = useRef<AbortController | null>(null);

  const { role } = useRole();
  const data = useWorkbenchData(collectionMonth);
  const syncTimes = useSyncTimes();
  const visible = useMemo(
    () => pinNewTasks(sortTasks(filterTasks(data.tasks, filters), sortKey, sortAsc), newTaskIds),
    [data.tasks, filters, sortKey, sortAsc, newTaskIds],
  );
  // 统计永远基于全部任务：卡片是给教务看当前月份整体状况的指标，点击只筛下面的表格，数字不动。
  const { counts, total, studentDone, parentDone, completionRate } = useTaskCounts(data.tasks);
  const teachers = useMemo(
    () => [...new Set(data.tasks.map((task) => task.teacherCanonicalName))].sort((a, b) => a.localeCompare(b, "zh-CN")),
    [data.tasks],
  );
  const students = useMemo(
    () => [...new Set(data.tasks.map((task) => task.studentName))].sort((a, b) => a.localeCompare(b, "zh-CN")),
    [data.tasks],
  );
  // 包含已排除的老师 / 学生，即使这个月没课也能在这里移出名单。
  const allTeachers = useMemo(
    () =>
      [...new Set([...data.allTasks.map((task) => task.teacherCanonicalName), ...data.excludedTeachers])].sort((a, b) =>
        a.localeCompare(b, "zh-CN"),
      ),
    [data.allTasks, data.excludedTeachers],
  );
  const allStudents = useMemo(
    () =>
      [...new Set([...data.allTasks.map((task) => task.studentName), ...data.excludedStudents])].sort((a, b) =>
        a.localeCompare(b, "zh-CN"),
      ),
    [data.allTasks, data.excludedStudents],
  );
  const monthOptions = useMemo(() => {
    // 还没开放的本月不进下拉：15 号前看不到、选不了，没有选项就不会误发
    const latest = currentRound();
    return Array.from({ length: 12 }, (_, index) => shiftMonth(latest, -index));
  }, []);
  const viewingCourseMonth = collectionMonthToCourseMonth(collectionMonth);
  const selectedTasks = visible.filter((task) => selected.has(task.taskId));

  async function run(label: string, action: () => Promise<string>) {
    setBusy(label);
    try {
      setNotice(await action());
    } catch (cause) {
      setNotice(`${label}失败：${cause instanceof Error ? cause.message : String(cause)}`);
    } finally {
      setBusy(null);
    }
  }

  function toggleSort(key: SortKey) {
    if (key === sortKey) setSortAsc((value) => !value);
    else {
      setSortKey(key);
      setSortAsc(true);
    }
  }

  async function changeStatus(next: TaskStatus, tasks = selectedTasks) {
    await run(`标记${TASK_STATUS_LABELS[next]}`, async () => {
      // 只拦还没开放的月份；往月补记「已发」照旧可以
      const early = next === "sent" ? tasks.find((task) => !isFeedbackOpen(task.courseMonth)) : undefined;
      if (early) throw new Error(sendBlockedReason(early.courseMonth)!);
      const students = new Set(tasks.map(monthlyTaskKey));
      const ids = next === "sent"
        ? data.tasks.filter((task) => students.has(monthlyTaskKey(task)) && task.status === "unsent").map((task) => task.taskId)
        : tasks.map((task) => task.taskId);
      const result = await data.updateStatus(ids, next);
      setSelected(new Set());
      return `已把 ${result.updated} 份改为「${TASK_STATUS_LABELS[next]}」${result.skipped > 0 ? `，${result.skipped} 份已有答卷未改动` : ""}`;
    });
  }

  async function downloadCsvFromApi(action: string, label: string) {
    await run(label, async () => {
      const result = await callFeedbackApi<{ csv: string; fileName: string }>({ action, collectionMonth });
      downloadBlob(new Blob([result.csv], { type: "text/csv;charset=utf-8" }), result.fileName);
      return `已导出 ${result.fileName}`;
    });
  }

  async function downloadTasksCsv(tasks: StoredFeedbackTask[], fileName: string) {
    await run("导出任务清单", async () => {
      const sendable = tasks.filter((task) => !sendBlockedReason(task.courseMonth));
      let note = sendable.length < tasks.length ? "（这个月现在不能发码，链接列留空）" : "";
      const links = await loadMonthlyLinks(sendable).catch((cause) => {
        note = `（链接列留空：${cause instanceof Error ? cause.message : String(cause)}）`;
        return {};
      });
      downloadBlob(new Blob([buildTasksCsv(tasks, links)], { type: "text/csv;charset=utf-8" }), fileName);
      return `已导出 ${fileName}${note}`;
    });
  }

  /** 二维码批量生成：进度走弹窗，可中途取消，完成后弹窗明确提示下载好了。 */
  async function zipSelected() {
    const controller = new AbortController();
    batchAbort.current = controller;
    setBusy("下载二维码");
    try {
      const students = uniqueStudentMonths(selectedTasks);
      const links = await loadMonthlyLinks(students);
      await downloadQrZip(students, links, setBatch, controller.signal);
    } catch (cause) {
      setNotice(`下载二维码失败：${cause instanceof Error ? cause.message : String(cause)}`);
      setBatch(null);
    } finally {
      batchAbort.current = null;
      setBusy(null);
    }
  }

  async function refreshResponses() {
    await run("刷新反馈", async () => {
      const result = await callFeedbackApi<SyncSummary>({ action: "sync-responses", collectionMonth });
      setSync((current) => ({ ...current, ...result }));
      await Promise.all([data.reload(), syncTimes.reload()]);
      return `收到 ${result.monthTotal} 份 · 对上 ${result.matched} · 对不上 ${result.unlinked}${result.removed ? ` · 清理已删除 ${result.removed}` : ""}`;
    });
  }

  // 打开工作台 / 切换月份时，在后台悄悄同步一次答卷：只同步还在收集的两轮（更早的已经收齐，直接看库里的），
  // 10 分钟内同步过（刚刷新过、飞书事件推过）也跳过。不占按钮，表格先显示库里已有的数据，同步完再替换。
  const [autoSyncing, setAutoSyncing] = useState(false);
  useEffect(() => {
    const latest = calendarRound();
    if (collectionMonth !== latest && collectionMonth !== shiftMonth(latest, -1)) return;
    let active = true;
    void (async () => {
      if (!(await feedbackIsStale(collectionMonth)) || !active) return;
      setAutoSyncing(true);
      try {
        await callFeedbackApi<SyncSummary>({ action: "sync-responses", collectionMonth });
        if (active) await Promise.all([data.reload(), syncTimes.reload()]);
      } catch (cause) {
        if (active) setNotice(`自动同步答卷失败：${cause instanceof Error ? cause.message : String(cause)}，可以点「刷新反馈」重试`);
      } finally {
        if (active) setAutoSyncing(false);
      }
    })();
    return () => {
      active = false;
      setAutoSyncing(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [collectionMonth]);

  const toggleFilter = (status: TaskStatus | "all") =>
    setFilters((current) => ({ ...current, status: current.status === status ? "all" : status }));

  return (
    <div className="bg-muted/40 min-h-screen">
      <div className="mx-auto flex max-w-[1400px] flex-col gap-5 p-4 sm:p-6 lg:p-8">
        <PageHeader
          page={page}
          onPageChange={onPageChange}
          onSignOut={onSignOut}
          actions={
            <>
            <Select
              value={collectionMonth}
              onValueChange={(value) => {
                setCollectionMonth(value);
                setSelected(new Set());
                setSync(null);
                setNewTaskIds(new Set());
              }}
            >
              <SelectTrigger className="w-52" aria-label="收集月份">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {monthOptions.map((month) => (
                  <SelectItem key={month} value={month}>
                    {monthLabel(month)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button
              variant="outline"
              disabled={busy !== null}
              onClick={() =>
                void run("生成名单", async () => {
                  const before = new Set(data.allTasks.map((task) => task.taskId));
                  const result = await callFeedbackApi<SyncSummary>({ action: "sync-tasks", collectionMonth });
                  setSync(result);
                  const [rows] = await Promise.all([data.reload(), syncTimes.reload()]);
                  const fresh = new Set(rows.filter((task) => !before.has(task.taskId)).map((task) => task.taskId));
                  setNewTaskIds(fresh);
                  const pinned = fresh.size > 0 ? ` · ${fresh.size} 份新增已置顶高亮` : "";
                  return `名单已更新：新增 ${result.created} · 变更 ${result.updated} · 不变 ${result.unchanged}${result.removed ? ` · 移除 ${result.removed}` : ""}${result.studentsAddedToForm?.length ? ` · 问卷新增学生 ${result.studentsAddedToForm.length}` : ""}${pinned}`;
                })
              }
            >
              <RefreshCw className={cn(busy === "生成名单" && "animate-spin")} /> 生成名单
            </Button>
            <Button
              variant="outline"
              disabled={busy !== null}
              onClick={() => void refreshResponses()}
            >
              <RefreshCw className={cn(busy === "刷新反馈" && "animate-spin")} /> 刷新反馈
            </Button>
            </>
          }
          status={
            <SyncStatus
              times={syncTimes.times}
              feedbackMonth={collectionMonth}
              scheduleMonth={collectionMonthToCourseMonth(collectionMonth)}
              syncing={busy === "刷新反馈" || autoSyncing}
            />
          }
        />


        <UnmatchedBanner
          unlinked={data.unlinked}
          tasks={data.tasks}
          onAddAlias={async (alias) => {
            await data.addAlias(alias);
            setNotice(`已记住「${alias.alias}」＝「${alias.canonical}」，点「刷新反馈」即可自动对上`);
          }}
          onBind={async (input) => {
            await data.bindResponse(input);
            setNotice("已手动绑定，该任务已标记为已填写");
          }}
        />

        <DuplicateNotice duplicates={data.duplicates} />

        <section className="grid gap-4 sm:grid-cols-3 xl:grid-cols-6">
          <Stat label="应发" value={total} selected={filters.status === "all"} onClick={() => toggleFilter("all")} />
          {STATUS_ORDER.map((status) => (
            <Stat
              key={status}
              label={TASK_STATUS_LABELS[status]}
              value={counts[status]}
              hint={status === "completed" && total > 0 ? `完成率 ${completionRate}%` : undefined}
              selected={filters.status === status}
              onClick={() => toggleFilter(status)}
            />
          ))}
          <Stat
            label="收到反馈"
            value={data.summary?.total ?? "—"}
            hint={data.summary ? `学生 ${studentDone} · 家长 ${parentDone}${data.summary.unlinked ? ` · 对不上 ${data.summary.unlinked}` : ""}` : undefined}
          />
        </section>

        <section className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search className="text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2" />
              <Input
                value={filters.query}
                onChange={(event) => setFilters((current) => ({ ...current, query: event.target.value }))}
                placeholder="搜索学生、老师或课程"
                className="h-8 w-56 pl-8"
              />
            </div>
            <MultiSelectFilter
              label="老师"
              options={teachers}
              selected={filters.teachers}
              onChange={(next) => setFilters((current) => ({ ...current, teachers: next }))}
              className="w-36"
            />
            <MultiSelectFilter
              label="学生"
              options={students}
              selected={filters.students}
              onChange={(next) => setFilters((current) => ({ ...current, students: next }))}
              className="w-36"
            />
            <MultiSelectFilter
              label="负责人"
              options={[...TASK_OWNERS, UNASSIGNED_OWNER]}
              selected={filters.owners}
              onChange={(next) => setFilters((current) => ({ ...current, owners: next }))}
              className="w-36"
            />
            <Select value={filters.respondent} onValueChange={(value) => setFilters((current) => ({ ...current, respondent: value as typeof current.respondent }))}>
              <SelectTrigger size="sm" className="w-36">
                <SelectValue placeholder="谁评了" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">谁评了 · 全部</SelectItem>
                <SelectItem value="student-yes">学生已评</SelectItem>
                <SelectItem value="student-no">学生未评</SelectItem>
                <SelectItem value="parent-yes">家长已评</SelectItem>
                <SelectItem value="parent-no">家长未评</SelectItem>
                <SelectItem value="both">双方都评了</SelectItem>
              </SelectContent>
            </Select>
            <MultiSelectFilter
              label="老师"
              summary={data.excludedTeachers.length === 0 ? "不统计的老师" : `不统计 ${data.excludedTeachers.length} 位老师`}
              options={allTeachers}
              selected={data.excludedTeachers}
              onChange={(next) =>
                void run("设置不统计老师", async () => {
                  await data.setExcludedTeachers(next);
                  setSelected(new Set());
                  return next.length === 0 ? "所有老师都参与统计" : `已排除 ${next.length} 位老师，应发和完成率已不含他们`;
                })
              }
              className="w-44"
            />
            <MultiSelectFilter
              label="学生"
              summary={data.excludedStudents.length === 0 ? "不统计的学生" : `不统计 ${data.excludedStudents.length} 位学生`}
              options={allStudents}
              selected={data.excludedStudents}
              onChange={(next) =>
                void run("设置不统计学生", async () => {
                  await data.setExcludedStudents(next);
                  setSelected(new Set());
                  // 老师评分覆盖率也按这份名单算；未定稿月份立刻重算
                  await callFeedbackApi({ action: "recompute-scores", courseMonth: collectionMonthToCourseMonth(collectionMonth) });
                  return next.length === 0
                    ? "所有学生都参与统计，老师评分覆盖率已更新"
                    : `已排除 ${next.length} 位学生，应发、完成率和老师评分覆盖率已不含他们`;
                })
              }
              className="w-44"
            />
            {notice ? <span className="text-muted-foreground ml-2 text-xs">{notice}</span> : null}
            {data.error ? <span className="text-destructive ml-2 text-xs">{data.error}</span> : null}
            <span className="text-muted-foreground ml-auto text-xs">
              {visible.length === data.tasks.length ? `共 ${data.tasks.length} 份` : `筛出 ${visible.length} / ${data.tasks.length} 份`}
            </span>
          </div>

          <TaskTable
            tasks={visible}
            selected={selected}
            highlighted={newTaskIds}
            onToggle={(taskId) =>
              setSelected((current) => {
                const next = new Set(current);
                if (next.has(taskId)) next.delete(taskId);
                else next.add(taskId);
                return next;
              })
            }
            onToggleAll={() =>
              setSelected((current) => {
                const allSelected = visible.length > 0 && visible.every((task) => current.has(task.taskId));
                const next = new Set(current);
                for (const task of visible) {
                  if (allSelected) next.delete(task.taskId);
                  else next.add(task.taskId);
                }
                return next;
              })
            }
            onOpen={setActiveTask}
            onOwnerChange={(taskId, owner) =>
              void data.updateOwner([taskId], owner).catch((cause) => setNotice(cause instanceof Error ? cause.message : String(cause)))
            }
            onStatusChange={(taskId, status) => void changeStatus(status, data.tasks.filter((task) => task.taskId === taskId))}
            sortKey={sortKey}
            sortAsc={sortAsc}
            onSort={toggleSort}
            loading={data.loading}
          />

          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={busy !== null || visible.length === 0}
              onClick={() => void downloadTasksCsv(visible, `问卷任务-${collectionMonth}.csv`)}
            >
              <Download /> 导出名单
            </Button>
            <Button variant="outline" size="sm" disabled={busy !== null} onClick={() => void downloadCsvFromApi("export-schedule-csv", "导出课表")}>
              <Download /> 导出课表
            </Button>
            {canViewDetail(role) ? (
              <Button variant="outline" size="sm" disabled={busy !== null} onClick={() => void downloadCsvFromApi("export-feedback-csv", "导出反馈")}>
                <Download /> 导出反馈
              </Button>
            ) : null}

          </div>
        </section>

        {sync ? <SyncDetails summary={sync} /> : null}
      </div>

      <BulkBar
        monthLabel={`${Number(viewingCourseMonth.slice(5))}月`}
        selectedCount={selectedTasks.length}
        filteredCount={visible.length}
        totalCount={data.tasks.length}
        busy={busy !== null}
        onSelectAllFiltered={() => setSelected(new Set(visible.map((task) => task.taskId)))}
        onClear={() => setSelected(new Set())}
        onMarkSent={() => void changeStatus("sent")}
        onMarkDeclined={() => void changeStatus("declined")}
        onMarkUnsent={() => void changeStatus("unsent")}
        onSetOwner={(owner) =>
          void run("设负责人", async () => {
            const updated = await data.updateOwner(selected, owner);
            return `已把 ${updated} 行的负责人设为「${owner}」，下个月生成名单时默认沿用`;
          })
        }
        onDownloadZip={() => void zipSelected()}
        onExportCsv={() => void downloadTasksCsv(selectedTasks, `问卷任务-${collectionMonth}-已选${selectedTasks.length}.csv`)}
      />

      <QrBatchDialog progress={batch} onCancel={() => batchAbort.current?.abort()} onClose={() => setBatch(null)} />

      <TaskSheet task={activeTask} onClose={() => setActiveTask(null)} />
    </div>
  );
}
