// 共用的小部件：提示条、弹窗、确认框、空状态、复制、直传。样式沿用原系统（shadcn + Linear 风格）。
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { AlertTriangle, RefreshCw } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Dialog as UiDialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { cn } from "@/cn";
import { rebaseEdit } from "@/lib";

// ---- 提示条（右上角，和原系统 sonner 的位置一样） ----
type Undo = { label: string; run: () => void };
let push: (text: string, action?: Undo) => void = () => undefined;
/** 提示条；带 action 时多一个按钮（如「撤销」），停留更久 */
export const toast = (text: string, action?: Undo) => push(text, action);
export function Toaster() {
  // 可以叠几条：连删两项时，第一条的「撤销」不会被第二条挤掉
  const [list, setList] = useState<{ text: string; action?: Undo; id: number }[]>([]);
  useEffect(() => {
    let seq = 0;
    push = (text, action) => {
      const id = ++seq;
      setList((v) => [...v.filter((x) => x.action).slice(-3), { text, action, id }]);
      setTimeout(() => setList((v) => v.filter((x) => x.id !== id)), action ? 6000 : 2600);
    };
  }, []);
  if (!list.length) return null; // 没有消息时不渲染
  return (
    <div className="toaster" role="status">
      {list.map((t) => (
        <div key={t.id} className="flex items-center gap-3 rounded-lg border bg-popover px-4 py-3 text-xs shadow-lg min-w-[220px] max-w-[360px]">
          <span className="flex-1 leading-relaxed">{t.text}</span>
          {t.action ? <button type="button" className="shrink-0 font-medium text-primary hover:underline" onClick={() => { t.action!.run(); setList((v) => v.filter((x) => x.id !== t.id)); }}>{t.action.label}</button> : null}
        </div>
      ))}
    </div>
  );
}

/** 执行一个操作：成功给提示，失败把错误告诉用户，返回 undefined */
export async function run<T>(fn: () => Promise<T>, ok?: string): Promise<T | undefined> {
  try {
    const result = await fn();
    if (ok) toast(ok);
    return result;
  } catch (error) {
    toast(error instanceof Error ? error.message : String(error));
    return undefined;
  }
}

// ---- 弹窗 ----
export function Dialog({ title, onClose, children, foot, wide }: { title: string; onClose: () => void; children: ReactNode; foot?: ReactNode; wide?: boolean }) {
  return (
    // 弹窗常放在可点击的学生行里：React 事件会穿过 portal 冒泡到行上，这里一律拦住（关闭、取消、点遮罩都不能触发跳转）
    <span className="contents" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
      <UiDialog open onOpenChange={(open) => { if (!open) onClose(); }}>
        <DialogContent className={wide ? "sm:max-w-2xl" : "sm:max-w-md"}>
          <DialogHeader><DialogTitle className="text-sm font-semibold">{title}</DialogTitle></DialogHeader>
          {children}
          {foot ? <DialogFooter className="pt-1 sm:items-center">{foot}</DialogFooter> : null}
        </DialogContent>
      </UiDialog>
    </span>
  );
}

export function Confirm({ title, text, danger = "确认删除", onOk, onClose }: { title: string; text: ReactNode; danger?: string; onOk: () => Promise<unknown> | void; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  return (
    <Dialog title={title} onClose={onClose} foot={<>
      <Button variant="outline" size="sm" className="h-7 text-xs" onClick={onClose}>取消</Button>
      <Button variant="destructive" size="sm" className="h-7 text-xs" disabled={busy} onClick={async () => { setBusy(true); await onOk(); setBusy(false); onClose(); }}>{busy ? "处理中…" : danger}</Button>
    </>}>
      <div className="space-y-2 text-xs text-muted-foreground leading-relaxed">{text}</div>
    </Dialog>
  );
}

export function Field({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  return <div className={cn("space-y-1", className)}><Label className="text-xs">{label}</Label>{children}</div>;
}

/** 读取失败：说清楚并给「重新加载」 */
export function LoadError({ error, retry }: { error: string; retry: () => void }) {
  return (
    <div className="flex flex-col items-center justify-center py-20 gap-3 text-muted-foreground">
      <div className="h-10 w-10 rounded-lg bg-muted flex items-center justify-center"><RefreshCw className="h-5 w-5 opacity-50" /></div>
      <div className="text-center">
        <p className="text-sm font-medium text-foreground">数据暂时无法加载</p>
        <p className="mt-1 text-xs">{error}</p>
      </div>
      <Button variant="outline" size="sm" className="h-7 text-xs gap-1.5" onClick={retry}><RefreshCw className="h-3 w-3" />重新加载</Button>
    </div>
  );
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return <div className="flex flex-col items-center justify-center py-12 gap-3 text-muted-foreground"><p className="text-xs">{title}</p>{children}</div>;
}

/** 状态提示块（文字 + 图标，不只靠颜色） */
export function Notice({ children, tone = "warn" }: { children: ReactNode; tone?: "warn" | "info" }) {
  return (
    <div className={cn("flex items-center gap-2 rounded-md border px-3 py-2 text-xs", tone === "warn" ? "bg-orange-50 border-orange-200 text-orange-700" : "bg-muted/40 text-muted-foreground")}>
      <AlertTriangle className="h-3.5 w-3.5 shrink-0" />{children}
    </div>
  );
}

export async function copy(text: string, ok = "链接已复制") {
  try { await navigator.clipboard.writeText(text); toast(ok); } catch { window.prompt("复制这个链接", text); }
}

/** 签名后浏览器直接 PUT 到 Storage（不经过云函数，绕开 100KB 请求体上限） */
export async function putFiles(files: File[], uploads: { path: string; url: string }[]) {
  // 一个失败不影响其他：传上去的照常登记，没传上去的报给用户
  const results = await Promise.allSettled(uploads.map(async ({ url }, i) => {
    const response = await fetch(url, { method: "PUT", headers: { "content-type": files[i].type || "application/octet-stream" }, body: files[i] });
    if (!response.ok) throw new Error(String(response.status));
  }));
  return {
    ok: uploads.filter((_, i) => results[i].status === "fulfilled").map(({ path }) => ({ path })),
    failed: files.filter((_, i) => results[i].status === "rejected").map((f) => f.name),
  };
}

export const fileSize = (n: number | null | undefined) => (!n ? "" : n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

export function downloadText(name: string, text: string, type = "text/csv;charset=utf-8") {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = Object.assign(document.createElement("a"), { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** 一次性编号；老版本微信内置浏览器没有 crypto.randomUUID，用 getRandomValues 拼一个 v4 */
export function newId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export { isDupe, needsReload } from "@/lib";

/** 只取改过的字段，并带上这些字段打开时的原值（云函数拿原值做乐观锁，期间被别人改过就不覆盖） */
const normField = (v: unknown) => (v == null || v === "" ? null : typeof v === "object" ? JSON.stringify(v) : String(v));
export function diffRow(next: Record<string, unknown>, prev: Record<string, unknown>) {
  const norm = normField;
  const keys = Object.keys(next).filter((k) => norm(next[k]) !== norm(prev[k]));
  return { row: Object.fromEntries(keys.map((k) => [k, next[k]])), orig: Object.fromEntries(keys.map((k) => [k, prev[k] ?? null])), changed: keys.length > 0 };
}

/** 编辑草稿：记下开始编辑时的底稿；外面的数据变了（别人刚改过、冲突后重新载入）就以最新值为底，只保留我改过的字段。
 *  保存时拿草稿和 base 比，只提交我改的字段、带的原值也是最新的 */
export function useDraft(latest: Record<string, string>) {
  const base = useRef(latest); // 保存时用的原值
  const seen = useRef(latest); // 上一次看到的库内值
  const latestRef = useRef(latest); latestRef.current = latest;
  const [draft, setDraftState] = useState(latest);
  const draftRef = useRef(latest);
  const setDraft = (d: Record<string, string>) => { draftRef.current = d; setDraftState(d); };
  const key = JSON.stringify(latest);
  useEffect(() => {
    if (key === JSON.stringify(seen.current)) return;
    // 逐字段只按「草稿 vs 原值」判断一次（见 rebaseEdit）：没改或改回来的字段跟最新值，改了的字段草稿和原值都不动
    const next = rebaseEdit(draftRef.current, base.current, latest);
    base.current = next.base;
    setDraft(next.draft);
    seen.current = latest;
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  const reset = () => { base.current = latest; seen.current = latest; setDraft(latest); };
  /** 保存被拦（别人改了我也改的字段）后：列出这些字段的库内新值，把它们的原值换成新值，再点保存就是明确用我的值覆盖 */
  const conflicts = () => {
    const n = (v: unknown) => (v == null || v === "" ? "" : String(v));
    const keys = Object.keys(draftRef.current).filter((k) => n(draftRef.current[k]) !== n(base.current[k]) && n(latestRef.current[k]) !== n(base.current[k]));
    base.current = { ...base.current, ...Object.fromEntries(keys.map((k) => [k, latestRef.current[k]])) };
    return keys.map((k) => ({ key: k, now: latestRef.current[k] ?? "" }));
  };
  /** 保存成功后调用：这次保存的值就是下一次编辑的原值（不然留在同一页再改，会拿旧原值去核对） */
  const markSaved = (saved: Record<string, string> = draftRef.current) => { base.current = saved; }; // 传点保存那一刻的快照
  return { draft, setDraft, base: base.current, getBase: () => base.current, reset, conflicts, markSaved };
}

/** 签好的下载链接在新标签页打开（先开空白页，避免被浏览器当成弹窗拦掉） */
export async function openSigned(sign: () => Promise<{ url: string }>) {
  const tab = window.open("", "_blank");
  const r = await run(sign);
  if (r && tab) tab.location.href = r.url; else tab?.close();
}
