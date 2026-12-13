// 管理员页：成员开通、飞书周报预览与手动发送。样式沿用原系统。
import { useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";
import { Clock, Send } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { callApi } from "@/cloudbase";
import type { buildDigest } from "@/lib";
import type { Member } from "@/types";
import { Confirm, LoadError, Notice, run } from "@/ui";

function Page({ title, sub, action, children }: { title: string; sub?: string; action?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex flex-col h-full">
      <div className="flex items-center justify-between px-6 h-12 border-b bg-background shrink-0">
        <div className="flex items-center gap-3"><h1 className="text-sm font-semibold">{title}</h1>{sub ? <span className="text-xs text-muted-foreground">{sub}</span> : null}</div>
        {action}
      </div>
      <div className="flex-1 overflow-y-auto px-6 py-4">{children}</div>
    </div>
  );
}

export function Members({ me }: { me: Member }) {
  const [list, setList] = useState<Member[] | null>(null);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    try { setList((await callApi<{ members: Member[] }>({ action: "members" })).members); setError(""); } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const set = async (m: Member, patch: Partial<Member>) => { if (await run(() => callApi({ action: "set-member", userId: m.user_id, ...patch }), "已更新")) await load(); };
  return (
    <Page title="成员" sub={list ? `${list.length} 人` : undefined}>
      {error ? <LoadError error={error} retry={() => void load()} /> : !list ? <Skeleton className="h-40 w-full max-w-2xl" /> : (
        <div className="space-y-2 max-w-2xl">
          <p className="text-xs text-muted-foreground">同事用飞书登录一次就会出现在这里，开通后才能使用。管理员另外能看收款和佣金、删学生、开通成员、发周报。</p>
          <div className="border rounded-lg overflow-hidden">
            {list.map((m) => (
              <div key={m.user_id} className="flex items-center gap-3 px-3 py-2 border-b last:border-b-0">
                <div className="h-6 w-6 rounded-full bg-primary/10 flex items-center justify-center text-[11px] font-bold text-primary shrink-0">{m.name.charAt(0)}</div>
                <span className="text-xs font-medium flex-1">{m.name}{m.user_id === me.user_id ? <span className="ml-1 text-[11px] text-muted-foreground">（你）</span> : null}</span>
                {m.user_id === me.user_id ? <span className="text-[11px] text-muted-foreground">{m.role === "admin" ? "管理员" : "普通用户"}</span>
                  : !m.role ? (
                    <span className="flex items-center gap-2">
                      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-orange-100 text-orange-600 text-[10px] font-medium"><Clock className="h-2.5 w-2.5" />待开通</span>
                      <Button size="sm" className="h-6 text-[11px] px-2" onClick={() => void set(m, { role: "staff", active: true })}>开通为普通用户</Button>
                      <Button size="sm" variant="outline" className="h-6 text-[11px] px-2" onClick={() => void set(m, { role: "admin", active: true })}>开通为管理员</Button>
                    </span>
                  ) : (
                    <span className="flex items-center gap-2">
                      {m.active ? (
                        <Select value={m.role} onValueChange={(v) => void set(m, { role: v as Member["role"] })}>
                          <SelectTrigger className="h-6 w-28 text-[11px]" aria-label="身份"><SelectValue /></SelectTrigger>
                          <SelectContent><SelectItem value="staff" className="text-xs">普通用户</SelectItem><SelectItem value="admin" className="text-xs">管理员</SelectItem></SelectContent>
                        </Select>
                      ) : <span className="text-[11px] text-muted-foreground">已停用</span>}
                      <Button size="sm" variant="ghost" className="h-6 text-[11px] px-2" onClick={() => void set(m, { active: !m.active })}>{m.active ? "停用" : "恢复"}</Button>
                    </span>
                  )}
              </div>
            ))}
          </div>
        </div>
      )}
    </Page>
  );
}

type DigestData = ReturnType<typeof buildDigest> & { lines: string[]; closing: string };

export function Digest() {
  const [d, setD] = useState<{ digest: DigestData; missing: string[] } | null>(null);
  const [error, setError] = useState("");
  const [asking, setAsking] = useState(false);
  const load = useCallback(async () => {
    try { setD(await callApi<{ digest: DigestData; missing: string[] }>({ action: "digest-preview" })); setError(""); } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const g = d?.digest;
  return (
    <Page title="飞书周报" sub="每周二 10:00 自动发到飞书群，并 @黄钢"
      action={<Button variant="outline" size="sm" className="h-7 text-xs gap-1.5" disabled={!d || d.missing.length > 0} onClick={() => setAsking(true)}><Send className="h-3.5 w-3.5" />现在发一次</Button>}>
      {error ? <LoadError error={error} retry={() => void load()} /> : !g ? <Skeleton className="h-64 w-full max-w-xl" /> : (
        <div className="space-y-3 max-w-xl">
          {d!.missing.length ? <Notice>还不能发送：没配置{d!.missing.join("和")}（步骤见 README「飞书周报」）</Notice> : null}
          <p className="text-xs text-muted-foreground">下面是现在发出去会是什么样（从上一期截止统计到此刻）。</p>
          <div className="border rounded-lg bg-card p-4 space-y-3 text-xs">
            <p className="text-sm font-semibold">留学学员周报</p>
            <p className="text-muted-foreground">{g.lines[0]}</p>
            <div>
              <p className="font-semibold mb-1">本周有更新（{g.updated.length} 人）</p>
              {g.updated.length ? g.updated.map((u, k) => <p key={k} className="leading-relaxed">· {u.name}：<span className="text-muted-foreground">{u.text}</span></p>) : <p className="text-muted-foreground">本周还没有学员更新</p>}
            </div>
            <div>
              <p className="font-semibold mb-1">本周没有更新（{g.idle.length} 人）</p>
              {g.idle.length ? g.idle.map((u, k) => <p key={k} className="leading-relaxed">· {u.name}<span className="text-muted-foreground">（上次更新 {u.last}）</span></p>) : <p className="text-muted-foreground">都有更新</p>}
            </div>
            <p><span className="text-primary font-medium">@黄钢</span> {g.closing}</p>
            <p className="text-primary">打开留学 CRM</p>
          </div>
        </div>
      )}
      {asking ? <Confirm title="现在发到飞书群？" danger="发送" onClose={() => setAsking(false)} onOk={() => run(() => callApi({ action: "digest-send" }), "已发送")}
        text={<p>会立即在「申请群」里发一条周报并 @黄钢。内容按点「发送」那一刻的最新进展生成，和上面的预览可能略有不同。</p>} /> : null}
    </Page>
  );
}
