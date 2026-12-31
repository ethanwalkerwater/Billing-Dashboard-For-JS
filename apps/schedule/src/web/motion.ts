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

/** 相对 root 的版面位置，不受任何动画和变形影响 */
function placed(n: HTMLElement, root: HTMLElement) {
  const at = (x: HTMLElement | null) => { let l = 0, t = 0; for (; x; x = x.offsetParent as HTMLElement | null) { l += x.offsetLeft; t += x.offsetTop; } return [l, t]; };
  const [a, b] = at(n), [c, d] = at(root);
  return new DOMRect(a - c, b - d);
}

/**
 * 日程换位置时滑过去，而不是闪一下。元素带 data-flip="编号"；新出现的从略小处长出来，按时间先后错开。
 * key 变了（换周、换视图）整体重来，不做位移。
 */
export function useFlip(root: React.RefObject<HTMLElement | null>, key: string, fresh?: ReadonlySet<string>) {
  const was = useRef<{ key: string; at: Map<string, DOMRect>; rev: Map<string, string | undefined> }>({ key: "", at: new Map(), rev: new Map() });
  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    const at = new Map<string, DOMRect>(), rev = new Map<string, string | undefined>();
    const base = el.getBoundingClientRect();
    const animate = document.documentElement.dataset.motion === "on" && was.current.key === key;
    let i = 0;
    const seen = new Set([...el.querySelectorAll<HTMLElement>("[data-flip]")].map((n) => n.dataset.flip!));
    // 换了老师的日程编号后半截会变，按日程编号找到它原来在哪
    const left = new Map([...was.current.at].filter(([id]) => !seen.has(id)).map(([id, box]) => [id.split("@")[0], box]));
    for (const n of el.querySelectorAll<HTMLElement>("[data-flip]")) {
      const id = n.dataset.flip!;
      // 拖完停在手上的那块：新课表到了才松开
      if (n.dataset.drop && n.dataset.drop !== n.dataset.rev) { delete n.dataset.drop; n.classList.remove("held"); n.style.transform = ""; n.style.pointerEvents = ""; }
      // 位移动画还在播时量屏幕位置，会把「飞到一半」当成落点，下一次重画越差越远；所以量版面位置。拿在手上的才量屏幕上的
      const box = n.style.transform ? ((r) => new DOMRect(r.left - base.left, r.top - base.top))(n.getBoundingClientRect()) : placed(n, el);
      at.set(id, box); rev.set(id.split("@")[0], n.dataset.rev);
      // 还拿在手上的不动画：动画会盖掉手上的位移，看着像先跳回原位再飞过去
      if (!animate || n.dataset.drag || n.dataset.drop) continue;
      const old = was.current.at.get(id) ?? left.get(id.split("@")[0]);
      if (old) {
        const dx = old.left - box.left, dy = old.top - box.top;
        // 自己没改过、只是别的行读出来把它挤远了：直接到位，不横穿整个月飞过去
        const pushed = n.dataset.rev !== undefined && was.current.rev.get(id.split("@")[0]) === n.dataset.rev && Math.abs(dx) + Math.abs(dy) > 120;
        if (!pushed && Math.abs(dx) + Math.abs(dy) > 1) n.animate([{ transform: `translate(${dx}px,${dy}px)`, zIndex: 5 }, { transform: "none", zIndex: 5 }], { duration: 420, easing: EASE });
      } else if (fresh?.has(id.split("@")[0])) {
        n.animate([{ opacity: 0, transform: "scale(.86)", filter: "blur(3px)" }, { opacity: 1, transform: "none", filter: "none" }], { duration: 380, delay: Math.min(i++, 24) * 34, easing: EASE, fill: "backwards" });
      }
    }
    was.current = { key, at, rev };
  });
}
