import { createContext, useContext, useState, useRef } from "react";
import type { ReactNode } from "react";
import { applyMotion, motionOn } from "../motion";
import { Pop, Switch } from "../ui";

export const AccountCtx = createContext<{ name: string; logout: () => void }>({ name: "", logout: () => {} });
/** 头像：动效开关和退出。桌面在侧栏底部，手机在标题栏右边 */
export function Account({ full }: { full?: boolean }) {
  const { name, logout } = useContext(AccountCtx), ref = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false), [motion, setMotion] = useState(motionOn());
  return <><button ref={ref} className={`avatar${full ? " full" : ""}`} aria-label={`${name}的账号`} aria-expanded={open} onClick={() => setOpen(!open)}><i>{name.slice(0, 1)}</i>{full && <span>{name}</span>}</button>
    {open && <Pop at={ref} label="账号" onClose={() => setOpen(false)}><div className="acct-menu"><label>动效<Switch label="动效" on={motion} onChange={(v) => { applyMotion(v); setMotion(v); }} /></label><button onClick={logout}>退出登录</button></div></Pop>}</>;
}
/** 每一页顶上那条：标题、这一页的操作。往下滚时贴在顶上，内容从底下透过去 */
export const Bar = ({ title, children }: { title: ReactNode; children?: ReactNode }) => <header className="bar"><h1>{title}</h1>{children}<div className="m-only"><Account /></div></header>;
