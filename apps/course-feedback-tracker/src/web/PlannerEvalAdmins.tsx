import { useCallback, useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { PlannerEvalAdmin } from "../server/planner-eval/access";
import { callFeedbackApi } from "./cloudbase";

type Candidate = { user_id: string; name: string };
type AdminList = { admins: PlannerEvalAdmin[]; candidates: Candidate[] };

export function PlannerEvalAdmins({ demo }: { demo: boolean }) {
  const [admins, setAdmins] = useState<PlannerEvalAdmin[]>([]);
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [selected, setSelected] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    setError(null);
    setLoading(true);
    try {
      if (demo) {
        setAdmins([
          { user_id: "fs_demo-owner", name: "徐翰超", active: true, can_manage: true, feedback_access: true },
          { user_id: "fs_demo-admin", name: "包天翊", active: true, can_manage: false, feedback_access: false },
        ]);
        setCandidates([{ user_id: "fs_demo-candidate", name: "演示成员" }]);
      } else {
        const result = await callFeedbackApi<AdminList>({ action: "planner-eval-admin-list" });
        setAdmins(result.admins);
        setCandidates(result.candidates);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "读取管理员失败，请重试");
    } finally {
      setLoading(false);
    }
  }, [demo]);
  useEffect(() => { void load(); }, [load]);

  async function update(userId: string, active: boolean) {
    setBusy(true);
    setError(null);
    try {
      if (demo) {
        setAdmins((prev) => prev.some((a) => a.user_id === userId)
          ? prev.map((a) => a.user_id === userId ? { ...a, active } : a)
          : [...prev, { user_id: userId, name: candidates.find((c) => c.user_id === userId)!.name, active, can_manage: false, feedback_access: false }]);
      } else {
        await callFeedbackApi({ action: "planner-eval-admin-set", adminUserId: userId, adminActive: active });
        await load();
      }
      setSelected("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "修改失败，请重试");
    } finally {
      setBusy(false);
    }
  }

  const available = candidates.filter((c) => !admins.some((a) => a.user_id === c.user_id));
  return <section className="space-y-4">
    <div><h2 className="text-lg font-semibold">管理员</h2><p className="mt-1 text-sm text-zinc-600">新增管理员仅能管理规划评价，不能查看授课反馈。</p></div>
    {error ? <div role="alert" className="flex items-center gap-3 text-sm text-orange-700">{error}<Button size="sm" variant="outline" onClick={() => void load()}>重试</Button></div> : null}
    <div className="flex flex-wrap items-center gap-2">
      <Select value={selected} onValueChange={setSelected} disabled={busy || loading || available.length === 0}>
        <SelectTrigger className="w-64" aria-label="选择管理员"><SelectValue placeholder={available.length ? "选择员工" : "暂无可添加的员工"} /></SelectTrigger>
        <SelectContent>{available.map((c) => <SelectItem key={c.user_id} value={c.user_id}>{c.name}</SelectItem>)}</SelectContent>
      </Select>
      <Button disabled={!selected || busy || loading} onClick={() => void update(selected, true)}>添加管理员</Button>
    </div>
    {loading ? <p role="status" className="py-8 text-sm text-muted-foreground">正在读取管理员…</p> : <div className="overflow-x-auto rounded-lg border">
      <Table><TableHeader><TableRow><TableHead>姓名</TableHead><TableHead>权限</TableHead><TableHead>状态</TableHead><TableHead className="text-right">操作</TableHead></TableRow></TableHeader>
        <TableBody>{admins.map((admin) => <TableRow key={admin.user_id}>
          <TableCell className="font-medium">{admin.name}</TableCell>
          <TableCell>{admin.can_manage ? "管理管理员" : "规划评价"}</TableCell>
          <TableCell><Badge variant="outline" className={admin.active ? "border-blue-300 text-blue-800" : "border-dashed text-zinc-600"}>{admin.active ? "已启用" : "已停用"}</Badge></TableCell>
          <TableCell className="text-right">{admin.can_manage ? <span className="text-xs text-muted-foreground">管理者</span> : <Button variant="outline" size="sm" disabled={busy} onClick={() => void update(admin.user_id, !admin.active)}>{admin.active ? "停用" : "启用"}</Button>}</TableCell>
        </TableRow>)}</TableBody>
      </Table>
    </div>}
  </section>;
}
