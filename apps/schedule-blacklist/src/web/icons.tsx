/** 设计稿里用到的几个线性图标（lucide 同款路径），不为它们引一个图标库 */
import type { ReactNode } from "react";

const svg = (children: ReactNode, small = false, style?: React.CSSProperties) =>
  function SvgIcon() {
    return (
      <svg className={`i${small ? " s" : ""}`} viewBox="0 0 24 24" aria-hidden="true" style={style}>
        {children}
      </svg>
    );
  };

const ban = (
  <>
    <circle cx="12" cy="12" r="9" />
    <path d="m5.6 5.6 12.8 12.8" />
  </>
);
const warn = (
  <>
    <path d="M12 3 2 20h20L12 3z" />
    <path d="M12 10v4M12 17h.01" />
  </>
);

export const Icon = {
  ban: svg(ban),
  banS: svg(ban, true),
  check: svg(<path d="M20 6 9 17l-5-5" />),
  x: svg(<path d="M18 6 6 18M6 6l12 12" />, true),
  search: svg(
    <>
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.5-3.5" />
    </>,
    false,
    { color: "#71717a" },
  ),
  plus: svg(<path d="M12 5v14M5 12h14" />),
  trash: svg(<path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6" />),
  warn: svg(warn),
  warnS: svg(warn, true),
  q: svg(
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .8-1 1.5M12 17h.01" />
    </>,
    true,
  ),
  refresh: svg(
    <>
      <path d="M21 12a9 9 0 1 1-3-6.7L21 8" />
      <path d="M21 3v5h-5" />
    </>,
  ),
  lock: svg(
    <>
      <rect x="4" y="11" width="16" height="10" rx="2" />
      <path d="M8 11V7a4 4 0 0 1 8 0v4" />
    </>,
    false,
    { width: 20, height: 20 },
  ),
  cloud: svg(
    <>
      <path d="M17 18H7a5 5 0 1 1 1-9.9A6 6 0 0 1 19 10a4 4 0 0 1-2 8z" />
      <path d="m3 3 18 18" />
    </>,
    false,
    { width: 20, height: 20 },
  ),
};
