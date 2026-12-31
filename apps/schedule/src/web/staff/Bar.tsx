import { ChevronsUpDown, RefreshCw, UsersRound } from "lucide-react";
import { createContext, useContext, useState, useRef } from "react";
import type { ReactNode } from "react";
import { applyMotion, motionOn } from "../motion";
import { Pop, Switch } from "../ui";

export const ACCOUNT_PAGES = [["people", "人员", UsersRound], ["sync", "飞书同步", RefreshCw]] as const;
export const AccountCtx = createContext<{ name: string; logout: () => void }>({ name: "", logout: () => {} });
/** 头像：人员、同步与账号设置。桌面在侧栏底部，手机在标题栏右边 */
export function Account({ full, activePage }: { full?: boolean; activePage?: string }) {
  const { name, logout } = useContext(AccountCtx), ref = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false), [motion, setMotion] = useState(motionOn());
  return <><button ref={ref} className={`avatar${full ? " full" : ""}${activePage ? " on-page" : ""}`} title="人员、飞书同步与账号设置" aria-label={`${name}的账号，人员与飞书同步`} aria-expanded={open} onClick={() => setOpen(!open)}><i>{name.slice(0, 1)}</i>{full && <span><b>{name}{activePage && <small className="acct-cur">· {activePage}</small>}</b><ChevronsUpDown size={15} aria-hidden="true" /></span>}</button>
    {open && <Pop at={ref} label="账号" onClose={() => setOpen(false)}><div className="acct-menu">
      {ACCOUNT_PAGES.map(([id, title, Icon]) => <button className="acct-link" key={id} aria-current={location.hash === "#" + id ? "page" : undefined} onClick={() => { setOpen(false); location.hash = id; }}><Icon size={16} />{title}</button>)}
      <hr /><label>动效<Switch label="动效" on={motion} onChange={(v) => { applyMotion(v); setMotion(v); }} /></label><button onClick={logout}>退出登录</button></div></Pop>}</>;
}
/** 每一页顶上那条：标题、这一页的操作。往下滚时贴在顶上，内容从底下透过去 */
export const Bar = ({ title, children }: { title: ReactNode; children?: ReactNode }) => <header className="bar"><h1>{title}</h1>{children}<div className="m-only"><Account /></div></header>;
