import { ClipboardList, LogOut, QrCode, RefreshCw, Trophy, Users } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { PLANNER_EVAL_PRIMARY_TAGS, resolvePlannerEvalTag } from "@/domain/planner-eval-tags";
import { buildPlannerEvalFormUrl } from "@/domain/planner-form-url";
import { cn } from "@/lib/utils";
import { filterProgressTasks, progressSummary } from "../server/planner-eval/progress";
import { computePlannerEvalScores } from "../server/planner-eval/score";
import type {
  PlannerEvalFormSide,
  PlannerEvalMatchOutcome,
  PlannerEvalScores,
  PlannerEvalTask,
  PlannerTeacherScoreRow,
} from "../server/planner-eval/types";
import type { CompletionFilter, DeliveryFilter } from "../server/planner-eval/progress";
import { PlannerEvalAdmins } from "./PlannerEvalAdmins";
import { PlannerEvalQrDialog } from "./PlannerEvalQrDialog";
import { app, auth, callFeedbackApi, db } from "./cloudbase";
import {
  PLANNER_EVAL_DEMO_MONTH,
  plannerEvalDemoExceptions,
  plannerEvalDemoMatched,
  plannerEvalDemoScore,
  plannerEvalDemoTasks,
} from "./planner-eval-demo";
import { exceptionCodeLabel, formatScore3, plannerSlotClass, plannerSlotLabel } from "./planner-eval-status";

type SubPanel = "progress" | "rank" | "admins";
type RankView = "total" | "parent" | "student";
type RankSort = "total" | "service" | "plan" | "execute" | "overall";

type Access = "loading" | "denied" | "allowed";

function monthOptions(): string[] {
  const out: string[] = [];
  const now = new Date();
  for (let i = 0; i < 6; i++) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    out.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`);
  }
  return out;
}

function parentFormBase(): string {
  return import.meta.env.VITE_PLANNER_EVAL_PARENT_FORM_URL || "https://ccntnl19k0y3.feishu.cn/share/base/form/shrcnwPKQqbK2I8ZzdoqgBTlo9d";
}
function studentFormBase(): string {
  return import.meta.env.VITE_PLANNER_EVAL_STUDENT_FORM_URL || "https://ccntnl19k0y3.feishu.cn/share/base/form/shrcnhWjJOercmnu7ovTn8zBSwe";
}

export function PlannerEval({ onSignOut }: { onSignOut: () => void | Promise<void> }) {
  const search = typeof window !== "undefined" ? new URLSearchParams(window.location.search) : new URLSearchParams();
  const forceDenied = search.get("denied") === "1";
  const uiShot = import.meta.env.DEV && search.get("ui") === "planner-eval";
  const [access, setAccess] = useState<Access>(forceDenied ? "denied" : "loading");
  const [evalMonth, setEvalMonth] = useState(PLANNER_EVAL_DEMO_MONTH);
  const [panel, setPanel] = useState<SubPanel>("progress");
  const [tasks, setTasks] = useState<PlannerEvalTask[]>([]);
  const [teachers, setTeachers] = useState<PlannerTeacherScoreRow[]>([]);
  const [exceptions, setExceptions] = useState<
    Array<{
      responseRecordId: string;
      formSide: PlannerEvalFormSide;
      plannerNameRaw: string;
      studentNameRaw: string;
      exceptionCode: string;
      comment: string;
    }>
  >([]);
  const [canManageAdmins, setCanManageAdmins] = useState(false);
  const [demoMode, setDemoMode] = useState(false);
  const [tableReady, setTableReady] = useState(false);
  const [lastSync, setLastSync] = useState<string | null>(null);
  const [busy, setBusy] = useState<"generate" | "sync" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<CompletionFilter>("all");
  const [delivery, setDelivery] = useState<DeliveryFilter>("all");
  const [qrTask, setQrTask] = useState<PlannerEvalTask | null>(null);
  const [qrSide, setQrSide] = useState<PlannerEvalFormSide>("parent");
  const [copyNotice, setCopyNotice] = useState<string | null>(null);
  const [rankView, setRankView] = useState<RankView>("total");
  const [rankSort, setRankSort] = useState<RankSort>("total");
  const [drawerTeacher, setDrawerTeacher] = useState<string | null>(null);
  const [matched, setMatched] = useState<PlannerEvalMatchOutcome[]>([]);
  const [tagBusy, setTagBusy] = useState<string | null>(null);

  const clearLiveData = useCallback(() => {
    setDemoMode(false);
    setTableReady(false);
    setTasks([]);
    setTeachers([]);
    setExceptions([]);
    setMatched([]);
    setLastSync(null);
  }, []);

  /** 仅 DEV + ?ui=planner-eval；生产路径绝不能调用。 */
  const loadDemo = useCallback(() => {
    setDemoMode(true);
    setCanManageAdmins(true);
    setTableReady(false);
    setTasks(plannerEvalDemoTasks);
    setMatched(plannerEvalDemoMatched);
    setExceptions(plannerEvalDemoExceptions);
    const scored = plannerEvalDemoScore();
    setTeachers(scored.teachers);
    setLastSync("2026-11-10 09:30");
    setError(null);
  }, []);

  const checkAccessAndLoad = useCallback(async () => {
    if (forceDenied) {
      setAccess("denied");
      return;
    }
    setAccess("loading");
    setError(null);
    try {
      // 演示种子只允许 DEV 显式开关，生产构建即使误带 query 也不走
      if (uiShot) {
        loadDemo();
        setAccess("allowed");
        return;
      }
      const user = await auth.getCurrentUser();
      const uid = (user as { uid?: string } | null)?.uid;
      if (!uid) {
        setAccess("denied");
        return;
      }
      const permission = await callFeedbackApi<{ canManage: boolean }>({ action: "planner-eval-access" });
      setCanManageAdmins(permission.canManage);
      setAccess("allowed");
      const taskResult = await db.from("planner_eval_tasks").select("*").eq("eval_month", evalMonth);
      if (taskResult.error) {
        // B01：表未建 / 读失败 → 空态 + 明确错误，绝不 loadDemo
        clearLiveData();
        setError("规划评价数据表还没就绪，暂时看不到名单。请先完成建表后再打开。");
        return;
      }
      setDemoMode(false);
      setTableReady(true);
      const rows = (taskResult.data ?? []) as unknown as Record<string, unknown>[];
      const mapped: PlannerEvalTask[] = rows.map((row) => ({
        taskId: String(row.task_id),
        evalMonth: String(row.eval_month),
        studentId: String(row.student_id),
        studentName: String(row.student_name),
        plannerUserId: String(row.planner_user_id),
        plannerName: String(row.planner_name),
        plannerRoleSnapshot: row.planner_role_snapshot == null ? null : String(row.planner_role_snapshot),
        parentStatus: row.parent_status as PlannerEvalTask["parentStatus"],
        studentStatus: row.student_status as PlannerEvalTask["studentStatus"],
        parentResponseId: row.parent_response_id == null ? null : String(row.parent_response_id),
        studentResponseId: row.student_response_id == null ? null : String(row.student_response_id),
        frozen: Boolean(row.frozen),
      }));
      setTasks(mapped);
      const scoreResult = await db.from("planner_eval_score_results").select("teachers,computed_at").eq("eval_month", evalMonth);
      const scoreRow = (scoreResult.data?.[0] ?? undefined) as unknown as
        | { teachers?: PlannerTeacherScoreRow[]; computed_at?: string }
        | undefined;
      if (scoreRow?.teachers) {
        setTeachers(scoreRow.teachers);
        setLastSync(scoreRow.computed_at ? scoreRow.computed_at.replace("T", " ").slice(0, 16) : null);
      } else {
        setTeachers(computePlannerEvalScores({ tasks: mapped, matchedOutcomes: [] }).teachers);
      }
      const exc = await db
        .from("planner_eval_responses")
        .select("response_record_id,form_side,planner_name_raw,student_name_raw,exception_code,comment")
        .eq("eval_month", evalMonth)
        .in("sync_status", ["exception", "unlinked"]);
      setExceptions(
        ((exc.data ?? []) as unknown as Record<string, unknown>[]).map((r) => ({
          responseRecordId: String(r.response_record_id),
          formSide: r.form_side as PlannerEvalFormSide,
          plannerNameRaw: String(r.planner_name_raw ?? ""),
          studentNameRaw: String(r.student_name_raw ?? ""),
          exceptionCode: String(r.exception_code ?? ""),
          comment: String(r.comment ?? ""),
        })),
      );
      const matchedRows = await db
        .from("planner_eval_responses")
        .select("*")
        .eq("eval_month", evalMonth)
        .eq("sync_status", "matched");
      setMatched(
        ((matchedRows.data ?? []) as unknown as Record<string, unknown>[]).map((r) => ({
          responseRecordId: String(r.response_record_id),
          formSide: r.form_side as PlannerEvalFormSide,
          evalMonth: String(r.eval_month),
          taskId: r.task_id == null ? null : String(r.task_id),
          syncStatus: "matched" as const,
          exceptionCode: null,
          plannerNameRaw: String(r.planner_name_raw ?? ""),
          studentNameRaw: String(r.student_name_raw ?? ""),
          scores: (r.scores as PlannerEvalScores | null) ?? null,
          comment: String(r.comment ?? ""),
          submittedAt: String(r.submitted_at ?? ""),
          tagPrimary: r.tag_primary == null || r.tag_primary === "" ? null : String(r.tag_primary),
          tagSecondary: r.tag_secondary == null || r.tag_secondary === "" ? null : String(r.tag_secondary),
        })),
      );
    } catch (cause) {
      clearLiveData();
      setError(cause instanceof Error ? cause.message : String(cause));
      setAccess("denied");
    }
  }, [clearLiveData, evalMonth, forceDenied, loadDemo, uiShot]);

  useEffect(() => {
    void checkAccessAndLoad();
  }, [checkAccessAndLoad]);

  useEffect(() => {
    if (!import.meta.env.DEV) return;
    (window as unknown as { __tcb?: unknown }).__tcb = app;
  }, []);

  const summary = useMemo(() => progressSummary(tasks), [tasks]);
  const progressRows = useMemo(() => filterProgressTasks(tasks, filter, delivery), [tasks, filter, delivery]);

  const ranked = useMemo(() => {
    const viewScored =
      rankView === "total"
        ? teachers
        : computePlannerEvalScores({ tasks, matchedOutcomes: matched, view: rankView }).teachers;
    const scored = viewScored.filter((t) => !t.noScore);
    const none = viewScored.filter((t) => t.noScore);
    const key = rankSort;
    scored.sort((a, b) => {
      const av = a.scores[key] ?? -Infinity;
      const bv = b.scores[key] ?? -Infinity;
      if (Math.abs(bv - av) > 1e-12) return bv - av;
      const o = (b.scores.overall ?? 0) - (a.scores.overall ?? 0);
      if (Math.abs(o) > 1e-12) return o;
      const s = (b.scores.service ?? 0) - (a.scores.service ?? 0);
      if (Math.abs(s) > 1e-12) return s;
      if (b.n !== a.n) return b.n - a.n;
      return a.plannerName.localeCompare(b.plannerName, "zh");
    });
    return [...scored.map((t, i) => ({ ...t, rank: i + 1 })), ...none];
  }, [teachers, tasks, matched, rankView, rankSort]);

  const drawer = ranked.find((t) => t.plannerName === drawerTeacher) ?? null;
  const drawerTasks = tasks.filter((t) => t.plannerName === drawerTeacher);

  async function runAction(kind: "generate" | "sync") {
    if (demoMode || !tableReady) {
      setError(demoMode ? "演示模式不能写入，仅供本地看界面。" : "数据表未就绪，无法生成或同步。");
      return;
    }
    setBusy(kind);
    setError(null);
    try {
      await callFeedbackApi({
        action: kind === "generate" ? "planner-eval-generate" : "planner-eval-sync",
        evalMonth,
      });
      await checkAccessAndLoad();
      setLastSync(new Date().toISOString().replace("T", " ").slice(0, 16));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  }

  async function markSent(taskId: string, formSide: PlannerEvalFormSide) {
    if (demoMode || !tableReady) {
      setError(demoMode ? "演示模式不能标记已发。" : "数据表未就绪，无法标记已发。");
      return;
    }
    await callFeedbackApi({ action: "planner-eval-mark-sent", taskId, formSide });
    await checkAccessAndLoad();
  }

  async function changeTag(responseRecordId: string, tagPrimary: string) {
    if (demoMode) {
      setMatched((prev) =>
        prev.map((m) => (m.responseRecordId === responseRecordId ? { ...m, tagPrimary } : m)),
      );
      return;
    }
    if (!tableReady) {
      setError("数据表未就绪，无法改标签。");
      return;
    }
    setTagBusy(responseRecordId);
    setError(null);
    try {
      await callFeedbackApi({ action: "planner-eval-set-tag", responseRecordId, tagPrimary });
      setMatched((prev) =>
        prev.map((m) => (m.responseRecordId === responseRecordId ? { ...m, tagPrimary } : m)),
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setTagBusy(null);
    }
  }

  async function copyLink(task: PlannerEvalTask, side: PlannerEvalFormSide) {
    const url = buildPlannerEvalFormUrl({
      baseUrl: side === "parent" ? parentFormBase() : studentFormBase(),
      plannerName: task.plannerName,
      studentName: task.studentName,
      evalMonth: task.evalMonth,
      side,
    });
    try {
      await navigator.clipboard.writeText(url);
      setCopyNotice(`${task.studentName}的${side === "parent" ? "家长" : "学生"}问卷链接已复制`);
    } catch {
      setError("复制失败，请打开二维码后使用「打开问卷」。");
    }
  }

  if (access === "loading") {
    return <p className="text-muted-foreground p-20 text-center text-sm">正在检查权限…</p>;
  }

  if (access === "denied") {
    return (
      <div className="mx-auto flex min-h-screen flex-col gap-6 p-6 md:p-8">
        <h1 className="text-2xl font-semibold">规划服务评价</h1>
        <Button className="self-start" variant="outline" onClick={() => void onSignOut()}>退出登录</Button>
        <Card className="max-w-xl py-8">
          <CardHeader>
            <CardTitle><h2>没有权限</h2></CardTitle>
            <CardDescription>需要规划评价管理员权限，请联系徐翰超开通。</CardDescription>
          </CardHeader>
        </Card>
      </div>
    );
  }

  return (
    <div className="min-h-screen md:pl-64">
      <aside className="flex flex-col border-b bg-zinc-50 md:fixed md:inset-y-0 md:left-0 md:w-64 md:border-r md:border-b-0">
        <div className="flex items-center gap-3 border-b px-5 py-4">
          <span className="flex size-8 items-center justify-center rounded-md bg-zinc-900 text-sm font-semibold text-white">菁</span>
          <div><p className="text-sm font-semibold">菁仕教育</p><p className="mt-0.5 text-xs text-zinc-600">规划服务评价</p></div>
        </div>
        <nav aria-label="规划评价导航" className="flex gap-1 p-3 md:flex-col">
          <Button className="justify-start" size="sm" variant={panel === "progress" ? "secondary" : "ghost"} aria-current={panel === "progress" ? "page" : undefined} onClick={() => setPanel("progress")}><ClipboardList />评价进度</Button>
          <Button className="justify-start" size="sm" variant={panel === "rank" ? "secondary" : "ghost"} aria-current={panel === "rank" ? "page" : undefined} onClick={() => setPanel("rank")}><Trophy />反馈评分</Button>
          {canManageAdmins ? <Button className="justify-start" size="sm" variant={panel === "admins" ? "secondary" : "ghost"} aria-current={panel === "admins" ? "page" : undefined} onClick={() => setPanel("admins")}><Users />管理员</Button> : null}
        </nav>
      </aside>
      <main className="flex min-w-0 flex-col gap-6 p-4 md:p-6">
      <header className="flex flex-col gap-3 border-b pb-5">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <h1 className="text-2xl font-semibold tracking-tight">规划服务评价</h1>
          <div className="flex flex-wrap items-center gap-2">
            <Select value={evalMonth} onValueChange={setEvalMonth}>
              <SelectTrigger className="w-[140px]" aria-label="评价月份">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {monthOptions().map((m) => (
                  <SelectItem key={m} value={m}>
                    {m}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button variant="outline" asChild>
              <a href="https://app.jsjy.asia/st_plan/" target="_blank" rel="noreferrer">维护学生名单</a>
            </Button>
            <Button
              variant="outline"
              disabled={busy != null || demoMode || !tableReady}
              onClick={() => void runAction("generate")}
            >
              生成名单
            </Button>
            <Button disabled={busy != null || demoMode || !tableReady} onClick={() => void runAction("sync")}>
              <RefreshCw className={cn("size-4", busy === "sync" && "animate-spin")} />
              {busy === "sync" ? "同步中" : error && tableReady ? "重试同步" : "同步答卷"}
            </Button>
            <Button variant="ghost" size="icon" aria-label="退出登录" onClick={() => void onSignOut()}><LogOut /></Button>
          </div>
        </div>
        <p className="text-sm text-muted-foreground">
          上次同步 {lastSync ?? "—"}
          {demoMode ? <span className="ml-2 text-amber-700">· 本地演示（仅 DEV）</span> : null}
        </p>
      </header>

      {error ? <p role="alert" className="text-sm text-orange-700">{error}</p> : null}
      {copyNotice ? <p role="status" className="text-sm text-blue-800">{copyNotice}</p> : null}



      {panel === "admins" && canManageAdmins ? <PlannerEvalAdmins demo={demoMode} /> : panel === "progress" ? (
        <div className="flex flex-col gap-4">
          {exceptions.length > 0 ? (
            <Card className="border-amber-300 bg-amber-50/60 py-4">
              <CardHeader className="px-4 py-0">
                <CardTitle className="text-base">异常区</CardTitle>
                <CardDescription>姓名未精确匹配，未进正式分；可手工配对。</CardDescription>
              </CardHeader>
              <ul className="space-y-2 px-4 pt-3 text-sm">
                {exceptions.map((ex) => (
                  <li key={ex.responseRecordId} className="flex flex-wrap items-center gap-2">
                    <Badge variant="outline">{ex.formSide === "parent" ? "家长" : "学生"}</Badge>
                    <span>
                      {ex.plannerNameRaw} · {ex.studentNameRaw}
                    </span>
                    <span className="text-muted-foreground">{exceptionCodeLabel(ex.exceptionCode)}</span>
                  </li>
                ))}
              </ul>
            </Card>
          ) : null}

          <div className="grid gap-3 sm:grid-cols-4">
            {[
              ["应评对数", summary.eligiblePairs],
              ["家长已评", summary.parentCompleted],
              ["学生已评", summary.studentCompleted],
              ["双方都评", summary.bothCompleted],
            ].map(([label, value]) => (
              <Card key={label as string} className="gap-1 py-4">
                <CardHeader className="px-4">
                  <CardDescription>{label}</CardDescription>
                  <CardTitle className="text-2xl tabular-nums">{value}</CardTitle>
                </CardHeader>
              </Card>
            ))}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap gap-1" role="group" aria-label="填写进度">
              {([
                ["all", "全部"], ["neither", "双方未评"], ["parent-missing", "家长未评"],
                ["student-missing", "学生未评"], ["both", "双方已评"],
              ] as const).map(([id, label]) => (
                <Button key={id} size="sm" aria-pressed={filter === id} variant={filter === id ? "default" : "ghost"} onClick={() => setFilter(id)}>
                  {label}<span className="ml-1 tabular-nums opacity-70">{filterProgressTasks(tasks, id, delivery).length}</span>
                </Button>
              ))}
            </div>
            <Select value={delivery} onValueChange={(v) => setDelivery(v as DeliveryFilter)}>
              <SelectTrigger className="w-40" aria-label="发放状态"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">全部发放状态</SelectItem>
                <SelectItem value="unsent">有未发送</SelectItem>
                <SelectItem value="sent">有已发未填</SelectItem>
                <SelectItem value="declined">有拒绝填写</SelectItem>
              </SelectContent>
            </Select>
          </div>

          {progressRows.length === 0 ? (
            <p className="text-muted-foreground py-16 text-center text-sm">
              {error && !demoMode ? error : tasks.length ? "没有符合筛选条件的记录" : "这个月没有可评价的规划关系"}
            </p>
          ) : (
            <div className="overflow-x-auto rounded-lg border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>老师</TableHead>
                    <TableHead>学生</TableHead>
                    <TableHead>家长状态</TableHead>
                    <TableHead>学生状态</TableHead>
                    <TableHead>问卷与发放</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {progressRows.map((t) => (
                    <TableRow key={t.taskId}>
                      <TableCell className="font-medium">
                        {t.plannerName}
                        {t.plannerRoleSnapshot === "admin" ? (
                          <Badge className="ml-2" variant="secondary">
                            管理员挂名
                          </Badge>
                        ) : null}
                      </TableCell>
                      <TableCell>{t.studentName}</TableCell>
                      <TableCell>
                        <span className={cn("inline-flex rounded-md border px-2 py-0.5 text-xs", plannerSlotClass(t.parentStatus))}>
                          {plannerSlotLabel(t.parentStatus)}
                        </span>
                      </TableCell>
                      <TableCell>
                        <span className={cn("inline-flex rounded-md border px-2 py-0.5 text-xs", plannerSlotClass(t.studentStatus))}>
                          {plannerSlotLabel(t.studentStatus)}
                        </span>
                      </TableCell>
                      <TableCell className="space-x-1 whitespace-nowrap">
                        <Button size="sm" variant="outline" onClick={() => { setQrTask(t); setQrSide("parent"); }}>
                          <QrCode className="size-4" />二维码
                        </Button>
                        <Button size="sm" variant="ghost" onClick={() => void copyLink(t, "parent")}>
                          家长链接
                        </Button>
                        <Button size="sm" variant="ghost" onClick={() => void copyLink(t, "student")}>
                          学生链接
                        </Button>
                        {t.parentStatus === "unsent" ? (
                          <Button size="sm" variant="outline" onClick={() => void markSent(t.taskId, "parent")}>
                            家长已发
                          </Button>
                        ) : null}
                        {t.studentStatus === "unsent" ? (
                          <Button size="sm" variant="outline" onClick={() => void markSent(t.taskId, "student")}>
                            学生已发
                          </Button>
                        ) : null}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap gap-2">
            {(
              [
                ["total", "总"],
                ["parent", "仅家长"],
                ["student", "仅学生"],
              ] as const
            ).map(([id, label]) => (
              <Button key={id} size="sm" variant={rankView === id ? "default" : "outline"} onClick={() => setRankView(id)}>
                {label}
              </Button>
            ))}
          </div>
          <div className="overflow-x-auto rounded-lg border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>排名</TableHead>
                  <TableHead>老师</TableHead>
                  {(
                    [
                      ["total", "总分"],
                      ["service", "服务"],
                      ["plan", "计划"],
                      ["execute", "执行"],
                      ["overall", "总体"],
                    ] as const
                  ).map(([key, label]) => (
                    <TableHead
                      key={key}
                      className={cn("cursor-pointer select-none", rankSort === key && "bg-blue-50 text-blue-700")}
                      onClick={() => setRankSort(key)}
                    >
                      {label}
                      {rankSort === key ? " ↓" : ""}
                    </TableHead>
                  ))}
                  <TableHead>已评对数</TableHead>
                  <TableHead>标记</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {ranked.map((t) => (
                  <TableRow key={t.plannerUserId} className="cursor-pointer" onClick={() => setDrawerTeacher(t.plannerName)}>
                    <TableCell className="tabular-nums">{t.rank ?? "—"}</TableCell>
                    <TableCell className="font-medium"><button className="rounded text-left underline-offset-4 hover:underline focus-visible:outline-2" onClick={() => setDrawerTeacher(t.plannerName)}>{t.plannerName}</button></TableCell>
                    {(["total", "service", "plan", "execute", "overall"] as const).map((key) => (
                      <TableCell
                        key={key}
                        className={cn("tabular-nums", rankSort === key && "font-semibold text-blue-700")}
                      >
                        {formatScore3(t.scores[key])}
                      </TableCell>
                    ))}
                    <TableCell className="tabular-nums">{t.n}</TableCell>
                    <TableCell>
                      {t.noScore ? <Badge variant="outline">无评分</Badge> : null}
                      {t.sampleSparse ? <Badge variant="secondary">样本偏少</Badge> : null}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </div>
      )}

      <PlannerEvalQrDialog task={qrTask} side={qrSide} onSideChange={setQrSide} onClose={() => setQrTask(null)}
        parentBase={parentFormBase()} studentBase={studentFormBase()} />
      <Sheet open={drawerTeacher != null} onOpenChange={(open) => !open && setDrawerTeacher(null)}>
        <SheetContent className="w-full gap-0 overflow-hidden sm:max-w-[640px]">
          {drawer ? (
            <>
              <SheetHeader className="shrink-0 border-b px-6 py-5 pr-12">
                <div className="flex flex-wrap items-center gap-3">
                  <SheetTitle className="text-xl">{drawer.plannerName}</SheetTitle>
                  <Badge variant="outline">{drawer.rank != null ? `第 ${drawer.rank} 名` : "无评分"}</Badge>
                  {drawer.sampleSparse ? <Badge variant="secondary">样本偏少</Badge> : null}
                </div>
                <SheetDescription>{evalMonth} · {{ total: "双方合并", parent: "仅家长", student: "仅学生" }[rankView]} · 已评 {drawer.n} 对</SheetDescription>
              </SheetHeader>
              <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
                <section aria-label="评分概览" className="mb-6 border-b pb-5">
                  <div className="mb-5 flex items-baseline gap-3">
                    <span className="text-sm text-zinc-600">总分</span>
                    <strong className="text-3xl font-semibold tabular-nums">{formatScore3(drawer.scores.total)}</strong>
                    <span className="text-sm text-muted-foreground">/ 5</span>
                  </div>
                  <dl className="grid grid-cols-4 gap-3">
                    {(["service", "plan", "execute", "overall"] as const).map((key) => (
                      <div key={key}>
                        <dt className="text-xs text-zinc-600">{{ service: "服务", plan: "计划", execute: "执行", overall: "总体" }[key]}</dt>
                        <dd className="mt-1 text-base font-semibold tabular-nums">{formatScore3(drawer.scores[key])}</dd>
                      </div>
                    ))}
                  </dl>
                </section>
                <h3 className="mb-3 text-sm font-semibold">学生反馈 <span className="ml-1 font-normal text-muted-foreground">{drawerTasks.length}</span></h3>
                <div className="space-y-4">
                  {drawerTasks.map((t) => (
                    <section key={t.taskId} className="rounded-xl border p-4 text-sm">
                      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                        <h4 className="font-semibold break-words">{t.studentName}</h4>
                        {t.frozen ? <Badge variant="outline">快照冻结</Badge> : null}
                      </div>
                      <div className="divide-y">
                        {(["parent", "student"] as const).map((side) => {
                          const response = matched.find((m) => m.taskId === t.taskId && m.formSide === side);
                          const status = side === "parent" ? t.parentStatus : t.studentStatus;
                          const label = side === "parent" ? "家长" : "学生";
                          return <div key={side} className="py-3 first:pt-0 last:pb-0">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex items-center gap-2">
                                <span className="font-medium">{label}</span>
                                <span className={cn("rounded-md border px-2 py-0.5 text-xs", plannerSlotClass(status))}>{plannerSlotLabel(status)}</span>
                              </div>
                              {response ? <Select value={resolvePlannerEvalTag(response.tagPrimary, response.comment)} disabled={tagBusy === response.responseRecordId}
                                onValueChange={(v) => void changeTag(response.responseRecordId, v)}>
                                <SelectTrigger className="h-8 w-32 text-xs" aria-label={`${label}答卷标签`}><SelectValue /></SelectTrigger>
                                <SelectContent>{PLANNER_EVAL_PRIMARY_TAGS.map((tag) => <SelectItem key={tag} value={tag}>{tag}</SelectItem>)}</SelectContent>
                              </Select> : null}
                            </div>
                            {response ? <>
                              <dl className="my-3 grid grid-cols-4 gap-2 rounded-lg bg-zinc-50 p-3">
                                {(["service", "plan", "execute", "overall"] as const).map((key) => <div key={key}>
                                  <dt className="text-xs text-zinc-600">{{ service: "服务", plan: "计划", execute: "执行", overall: "总体" }[key]}</dt>
                                  <dd className="mt-1 font-medium tabular-nums">{response.scores?.[key] ?? "—"}</dd>
                                </div>)}
                              </dl>
                              <p className="whitespace-pre-wrap break-words leading-6 text-zinc-700">{response.comment || "未填写文字反馈"}</p>
                            </> : <p className="mt-2 text-xs text-muted-foreground">暂无答卷</p>}
                          </div>;
                        })}
                      </div>
                    </section>
                  ))}
                </div>
              </div>
            </>
          ) : null}
        </SheetContent>
      </Sheet>
      </main>
    </div>
  );
}
