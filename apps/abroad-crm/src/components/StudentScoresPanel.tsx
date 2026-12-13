import { useEffect, useRef, useState } from "react";
import { Check, Edit2, Plus, Trash2, X } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { Score } from "@/types";
import { newId, toast } from "@/ui";

type Draft = { subject: string; estimated: string; actual: string };
const blank = (): Draft => ({ subject: "", estimated: "", actual: "" });

/** 原系统的成绩表：学科 / 预估分 / 实考成绩，行内添加和编辑 */
export function StudentScoresPanel({ scores, save, add, remove }: {
  /** 新增一条：返回这一次的结果，ok / dupe（第一次其实已入库）都清空并换新编号，fail 保留草稿和原编号 */
  add: (row: Record<string, unknown>, requestId: string) => Promise<"ok" | "dupe" | "fail">;
  scores: Score[];
  save: (row: Record<string, unknown>, id: string) => Promise<boolean>;
  remove: (id: string) => void;
}) {
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState<Draft>(blank);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editing, setEditing] = useState<Draft>(blank);
  const [busy, setBusy] = useState(false);
  const [addRequest, setAddRequest] = useState(newId); // 这条新成绩的编号：重试只入库一条
  // 正在编辑的这条被别人改了（或冲突后重新载入）：退出编辑，显示最新内容，请老师重新编辑，避免拿旧草稿覆盖
  const editingSnap = useRef("");
  const current = scores.find((x) => x.id === editingId);
  const currentKey = current ? JSON.stringify(current) : "";
  const latestKey = useRef(""); latestKey.current = currentKey; // 保存期间页面重新渲染后的最新值
  useEffect(() => {
    if (editingId && editingSnap.current && currentKey !== editingSnap.current) { setEditingId(null); toast("这条成绩刚被别人改过，已显示最新内容，请重新编辑"); }
  }, [currentKey, editingId]);

  const submit = async (d: Draft, id?: string) => {
    if (busy) return; // 请求进行中，回车和按钮都不再提交
    if (!d.subject.trim()) return toast("请填写学科名称");
    setBusy(true);
    const snap = editingSnap.current;
    if (id) editingSnap.current = ""; // 自己保存引起的刷新不算「被别人改过」
    const row = { subject: d.subject.trim(), estimated: d.estimated.trim() || null, actual: d.actual.trim() || null };
    const result = id ? ((await save(row, id)) ? "ok" : "fail") : await add(row, addRequest);
    const ok = result === "ok";
    setBusy(false);
    if (id) {
      if (ok) return setEditingId(null);
      // 失败：被别人改过（已重新载入、这条变了）就退出编辑看最新内容；别的失败（如网络）保留草稿可以重试
      if (latestKey.current !== snap) setEditingId(null); else editingSnap.current = snap;
      return;
    }
    // 成功，或「第一次其实已加上」：清空、换新编号；断网等失败保留草稿和原编号重试
    if (result !== "fail") { setDraft(blank()); setAdding(false); setAddRequest(newId()); }
  };
  const cell = (d: Draft, set: (d: Draft) => void, k: keyof Draft, placeholder?: string, autoFocus?: boolean) => (
    <td className="px-3 py-2"><Input autoFocus={autoFocus} readOnly={busy} value={d[k]} placeholder={placeholder} onChange={(e) => set({ ...d, [k]: e.target.value })} onKeyDown={(e) => { if (e.key === "Enter") void submit(d, d === editing ? editingId! : undefined); }} className="h-7 text-xs" /></td>
  );

  return (
    <div className="space-y-3 max-w-2xl">
      <div className="flex items-center justify-between gap-3">
        <p className="text-xs text-muted-foreground">记录学科对应的预估成绩与实际考试成绩，可随申请进展持续更新。</p>
        {!adding && <Button size="sm" variant="outline" className="h-6 shrink-0 gap-1 text-xs" onClick={() => setAdding(true)}><Plus className="h-3 w-3" />添加成绩</Button>}
      </div>
      <div className="overflow-hidden rounded-lg border">
        <table className="w-full">
          <thead>
            <tr className="border-b bg-muted/30">
              <th className="px-3 py-2 text-left text-[11px] font-medium text-muted-foreground">学科</th>
              <th className="px-3 py-2 text-left text-[11px] font-medium text-muted-foreground">预估分</th>
              <th className="px-3 py-2 text-left text-[11px] font-medium text-muted-foreground">实考成绩</th>
              <th className="w-20 px-3 py-2 text-right text-[11px] font-medium text-muted-foreground">操作</th>
            </tr>
          </thead>
          <tbody>
            {adding && (
              <tr className="border-b bg-primary/[0.03]">
                {cell(draft, setDraft, "subject", "如：雅思、GPA、数学", true)}
                {cell(draft, setDraft, "estimated", "如：7.0")}
                {cell(draft, setDraft, "actual", "如：7.5")}
                <td className="px-3 py-2"><div className="flex justify-end gap-1">
                  <button className="rounded p-1 text-primary hover:bg-primary/10" disabled={busy} onClick={() => void submit(draft)} aria-label="保存成绩"><Check className="h-3.5 w-3.5" /></button>
                  <button className="rounded p-1 text-muted-foreground hover:bg-accent" disabled={busy} onClick={() => { setAdding(false); setDraft(blank()); setAddRequest(newId()); }} aria-label="取消添加"><X className="h-3.5 w-3.5" /></button>
                </div></td>
              </tr>
            )}
            {scores.length ? scores.map((score) => editingId === score.id ? (
              <tr key={score.id} className="border-b last:border-b-0">
                {cell(editing, setEditing, "subject")}
                {cell(editing, setEditing, "estimated")}
                {cell(editing, setEditing, "actual")}
                <td className="px-3 py-2"><div className="flex justify-end gap-1">
                  <button className="rounded p-1 text-primary hover:bg-primary/10" disabled={busy} onClick={() => void submit(editing, score.id)} aria-label="保存成绩"><Check className="h-3.5 w-3.5" /></button>
                  <button className="rounded p-1 text-muted-foreground hover:bg-accent" disabled={busy} onClick={() => setEditingId(null)} aria-label="取消编辑"><X className="h-3.5 w-3.5" /></button>
                </div></td>
              </tr>
            ) : (
              <tr key={score.id} className="border-b last:border-b-0 hover:bg-accent/20">
                <td className="px-3 py-2 text-xs font-medium">{score.subject}</td>
                <td className="px-3 py-2 text-xs text-muted-foreground">{score.estimated || "—"}</td>
                <td className="px-3 py-2 text-xs text-muted-foreground">{score.actual || "—"}</td>
                <td className="px-3 py-2"><div className="flex justify-end gap-1">
                  <button className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground" onClick={() => { editingSnap.current = JSON.stringify(score); setEditingId(score.id); setEditing({ subject: score.subject, estimated: score.estimated ?? "", actual: score.actual ?? "" }); }} aria-label="编辑成绩"><Edit2 className="h-3 w-3" /></button>
                  <button className="rounded p-1 text-muted-foreground hover:bg-destructive/10 hover:text-destructive" onClick={() => remove(score.id)} aria-label="删除成绩"><Trash2 className="h-3 w-3" /></button>
                </div></td>
              </tr>
            )) : !adding ? (
              <tr><td colSpan={4} className="px-3 py-9 text-center text-xs text-muted-foreground">暂无成绩记录，点击「添加成绩」开始录入。</td></tr>
            ) : null}
          </tbody>
        </table>
      </div>
    </div>
  );
}
