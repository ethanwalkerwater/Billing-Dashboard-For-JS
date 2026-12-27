import { useLayoutEffect, useRef } from "react";

/** 动效开关：默认跟系统，用户可以在账号菜单里打开或关掉 */
const KEY = "schedule-motion";
export const motionOn = () => {
  const v = localStorage.getItem(KEY);
  return v ? v === "on" : !matchMedia("(prefers-reduced-motion: reduce)").matches;
};
export function applyMotion(v?: boolean) {
  if (v !== undefined) localStorage.setItem(KEY, v ? "on" : "off");
  document.documentElement.dataset.motion = motionOn() ? "on" : "off";
}
export const EASE = "cubic-bezier(.2,.8,.2,1)";

/**
 * 日程换位置时滑过去，而不是闪一下。元素带 data-flip="编号"；新出现的从略小处长出来，按时间先后错开。
 * key 变了（换周、换视图）整体重来，不做位移。
 */
export function useFlip(root: React.RefObject<HTMLElement | null>, key: string, fresh?: ReadonlySet<string>) {
  const was = useRef<{ key: string; at: Map<string, DOMRect> }>({ key: "", at: new Map() });
  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    const at = new Map<string, DOMRect>();
    const base = el.getBoundingClientRect();
    const animate = document.documentElement.dataset.motion === "on" && was.current.key === key;
    let i = 0;
    for (const n of el.querySelectorAll<HTMLElement>("[data-flip]")) {
      const id = n.dataset.flip!;
      const r = n.getBoundingClientRect();
      const box = new DOMRect(r.left - base.left, r.top - base.top, r.width, r.height);
      at.set(id, box);
      if (!animate || n.dataset.drag) continue;
      const old = was.current.at.get(id);
      if (old) {
        const dx = old.left - box.left, dy = old.top - box.top;
        if (Math.abs(dx) + Math.abs(dy) > 1) n.animate([{ transform: `translate(${dx}px,${dy}px)`, zIndex: 5 }, { transform: "none", zIndex: 5 }], { duration: 420, easing: EASE });
      } else if (fresh?.has(id.split("@")[0])) {
        n.animate([{ opacity: 0, transform: "scale(.86)", filter: "blur(3px)" }, { opacity: 1, transform: "none", filter: "none" }], { duration: 380, delay: Math.min(i++, 24) * 34, easing: EASE, fill: "backwards" });
      }
    }
    was.current = { key, at };
  });
}
