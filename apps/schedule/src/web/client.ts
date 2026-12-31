import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { Conflict } from "@/domain/conflict";
import type { Entry, Person, Plan } from "@/domain/types";

/** 所有请求走同一个口。演示模式下换成浏览器里的整套服务端 */
export interface Answer { status: number; body: unknown }
export type Transport = (method: string, path: string, body?: unknown) => Promise<Answer>;
let transport: Transport = async () => { throw new Error("没有初始化"); };
export const setTransport = (t: Transport) => { transport = t; };

export class ApiError extends Error {
  constructor(readonly status: number, message: string, readonly extra: { conflicts?: Conflict[]; confirm?: boolean; stale?: boolean }) { super(message); }
}
export async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  let r: Answer;
  try { r = await transport(method, path, body); } catch { throw new ApiError(0, "网络断了，请检查后再试", {}); }
  if (r.status >= 400) { const { error, ...extra } = r.body as { error: string }; throw new ApiError(r.status, error, extra); }
  return r.body as T;
}
export const requestId = () => crypto.randomUUID();

export interface Me { role: "staff" | "teacher" | "family"; name: string; people: { id: string; name: string }[]; phase: number; now: number }
export interface AccountRow { id: string; role: Me["role"]; name: string; people: string[]; ver: number; pending: boolean }
export interface PlanRow extends Plan { conflicts: Record<string, Conflict[]> }
export interface TeacherLesson { id: string; kind: Entry["kind"]; title: string; startsAt: number; endsAt: number; place: string; cancelled: boolean; teachers: string[]; info?: string; students?: { name: string; cancelled: boolean }[]; tz?: number | null; child?: string }
export interface PeopleData { people: Person[]; accounts: AccountRow[] }

/** 页面级缓存：切页回来先给旧的，再悄悄更新。改动后按前缀作废 */
const cache = new Map<string, unknown>();

// 方案只观察课表、编辑器已经读取的月份，切换建议不触发请求。
export function useCached<T>(path: string | null) {
  return useSyncExternalStore(useCallback((notify: () => void) => {
    const listener = (key: string) => { if (path && key === "!" + path) notify(); };
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }, [path]), () => path ? cache.get(path) as T | undefined : undefined);
}
/** 换人登录前清掉，免得看到上一个人的数据 */
export const forget = () => cache.clear();
const listeners = new Set<(prefix: string) => void>();
export function invalidate(prefix: string) { listeners.forEach((f) => f(prefix)); }
export function patchCache<T>(path: string, fn: (v: T) => T) { if (cache.has(path)) { cache.set(path, fn(cache.get(path) as T)); listeners.forEach((f) => f(`!${path}`)); } }

export function useGet<T>(path: string | null): { data: T | undefined; error: string; reload: () => Promise<void> } {
  const [, tick] = useState(0);
  const [error, setError] = useState("");
  const current = useRef(path);
  current.current = path;
  const reload = useCallback(async () => {
    if (!path) return;
    try {
      const old = cache.get(path) as { stamp?: string } | undefined;
      const got = await call<T & { same?: boolean }>("GET", old?.stamp ? `${path}&have=${old.stamp}` : path);
      if (!got.same) {
        cache.set(path, got);
        listeners.forEach(f => f("!" + path));
      }
      if (current.current === path) setError(""); } catch (e) { if (current.current === path) setError((e as Error).message); }
    if (current.current === path) tick((n) => n + 1);
  }, [path]);
  useEffect(() => { void reload(); }, [reload]);
  useEffect(() => {
    const f = (p: string) => { if (!path) return; if (p === `!${path}`) tick((n) => n + 1); else if (!p.startsWith("!") && path.startsWith(p)) void reload(); };
    listeners.add(f);
    return () => { listeners.delete(f); };
  }, [path, reload]);
  return { data: path ? (cache.get(path) as T | undefined) : undefined, error, reload };
}
