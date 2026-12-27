import { matches } from "@/domain/pinyin";
import { Check, Copy, Search } from "lucide-react";
import { useDeferredValue, useEffect, useRef, useState } from "react";
import type { Person } from "@/domain/types";
import { call, invalidate, useGet } from "../client";
import type { AccountRow, PeopleData } from "../client";
import { Segmented, Sheet, Skeleton, SureButton, useToast } from "../ui";
import { Bar } from "./Bar";
import { useStaff } from "./model";

/** 名单和谁能看：给家长、老师发邀请码 */
export function People({ show }: { show: (id: string) => void }) {
  const { data } = useGet<PeopleData>("/people");
  const [role, setRole] = useState<Person["role"]>("student");
  const [q, setQ] = useState("");
  const [bare, setBare] = useState(false), [many, setMany] = useState(false);
  const [who, setWho] = useState<Person | null>(null);
  const k = useDeferredValue(q).trim().toLowerCase();
  if (!data) return <Skeleton />;
  const accountsOf = (p: Person) => data.accounts.filter((a) => a.active && a.role !== "staff" && a.people.includes(p.id));
  const uninvited = data.people.filter((p) => p.role === role && p.active && !accountsOf(p).length);
  const list = (bare ? uninvited : data.people).filter((p) => p.role === role && p.active && matches(`${p.name}${p.code ?? ""}`, k));
  return (
    <section className="people">
      <Bar title="人员"><Segmented label="身份" value={role} onChange={setRole} options={[{ id: "student", label: "学生" }, { id: "teacher", label: "老师" }]} />{uninvited.length > 0 && <button className="btn sm quietly" aria-pressed={bare} onClick={() => setBare(!bare)}>{bare ? "看全部" : `没邀请的 ${uninvited.length} 位`}</button>}<div className="grow" />{bare && uninvited.length > 0 && <button className="btn sm tinted" onClick={() => setMany(true)}>一起生成邀请码</button>}<label className="search"><Search size={15} /><input value={q} onChange={(e) => setQ(e.target.value)} placeholder={role === "student" ? "名字、拼音或学号尾号" : "名字或拼音"} aria-label="搜索" /></label></Bar>
      <table><thead><tr><th>姓名</th><th>{role === "student" ? "学号尾号" : "科目"}</th><th>{role === "student" ? "家长" : "手机端"}</th><th><span className="sr">操作</span></th></tr></thead>
        <tbody>{list.map((p) => { const acc = accountsOf(p); const bound = acc.reduce((n, a) => n + a.bound, 0); return (
          <tr key={p.id}><td><button className="link" onClick={() => show(p.id)}>{p.name}</button></td><td>{role === "student" ? p.code : p.subjects?.join("、")}</td><td>{bound ? `${bound} 个微信能看` : acc.some((a) => a.invited) ? "有邀请码，还没绑" : <span className="quiet">还没邀请</span>}</td><td className="r"><button className="btn sm" onClick={() => setWho(p)}>{bound ? "管理" : "邀请"}</button></td></tr>); })}</tbody></table>
      {!list.length && <div className="empty"><p>{q ? `没有找到「${q}」` : bare ? "都邀请过了" : "还没有名单"}</p></div>}
      {many && <InviteMany list={uninvited} role={role} onClose={() => { setMany(false); setBare(false); }} />}
      {who && <Invite person={who} accounts={accountsOf(who)} people={data.people} onClose={() => setWho(null)} />}
    </section>
  );
}

/** 两百多位家长一次出码：一行一位，复制到表格或微信里各发各的 */
function InviteMany({ list: people, role, onClose }: { list: Person[]; role: Person["role"]; onClose: () => void }) {
  const toast = useToast(), [list] = useState(people);
  const [made, setMade] = useState<Map<string, string> | null>(null), [busy, setBusy] = useState(false), [copied, setCopied] = useState(false);
  const make = async () => { setBusy(true); try { const r = await call<{ made: { id: string; code: string }[] }>("POST", "/invites", { role: role === "student" ? "family" : "teacher", each: list.map((p) => p.id) }); setMade(new Map(r.made.map((x) => [x.id, `${x.code.slice(0, 4)} ${x.code.slice(4)}`]))); invalidate("/people"); } catch (e) { toast({ text: (e as Error).message, bad: true }); } setBusy(false); };
  const text = made && list.filter((p) => made.has(p.id)).map((p) => `${p.name}\t${made.get(p.id)}`).join("\n");
  return <Sheet title={made ? `${made.size} 个邀请码` : `给 ${list.length} 位生成邀请码`} dirty={!!made && !copied} onClose={onClose} footer={<>{made && <span className="quiet">关掉就看不到了，7 天内有效</span>}<div className="grow" />{made ? <button className="btn primary" onClick={() => navigator.clipboard.writeText(text!).then(() => setCopied(true), () => toast({ text: "没复制成，请手动选中", bad: true }))}>{copied ? <><Check size={16} />已复制</> : <><Copy size={16} />复制名单和邀请码</>}</button> : <button className="btn primary" disabled={busy} onClick={make}>{busy ? "正在生成" : "生成"}</button>}</>}><ul className="codes">{list.map((p) => <li key={p.id}><b>{p.name}</b><span className={made ? "" : "quiet"}>{made?.get(p.id) ?? p.code ?? ""}</span></li>)}</ul></Sheet>;
}

function Invite({ person, accounts, people, onClose }: { person: Person; accounts: AccountRow[]; people: Person[]; onClose: () => void }) {
  const { now } = useStaff();
  const toast = useToast();
  const [r, setR] = useState<{ code: string; until: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const family = person.role === "student";
  const make = async () => { setBusy(true); try { setR(await call("POST", "/invites", { role: family ? "family" : "teacher", people: accounts[0]?.people ?? [person.id], name: accounts[0]?.name })); invalidate("/people"); } catch (e) { toast({ text: (e as Error).message, bad: true }); } setBusy(false); };
  // 还没邀请过的，点「邀请」就是要码，不用再点一次
  const asked = useRef(false);
  useEffect(() => { if (!accounts.length && !asked.current) { asked.current = true; void make(); } }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const revoke = async (a: AccountRow) => { setBusy(true); try { await call("POST", "/accounts/revoke", { id: a.id }); invalidate("/people"); toast({ text: `${a.name}已经看不到课表了` }); onClose(); } catch (e) { toast({ text: (e as Error).message, bad: true }); } setBusy(false); };
  const code = r && `${r.code.slice(0, 4)}\u00a0${r.code.slice(4)}`;
  const text = r && `微信搜索小程序「菁仕课表」，输入邀请码 ${code}，就能看${family ? `${person.name.split(" ")[0]}的` : "自己的"}课表。${Math.max(1, Math.round((r.until - now) / 864e5))} 天内有效。`;
  return (
    <Sheet title={person.name} onClose={onClose}>
      {accounts.map((a) => <div className="acct" key={a.id}><div>{a.name !== person.name && <b>{a.name}</b>}<span className={a.name === person.name ? "" : "quiet"}>{a.bound ? `绑了 ${a.bound} 个微信` : "还没绑微信"}{a.people.length > 1 && `，还能看${a.people.filter((x) => x !== person.id).map((x) => people.find((p) => p.id === x)?.name).join("、")}`}</span></div>{a.bound > 0 && <SureButton sure="确定解绑" disabled={busy} onSure={() => revoke(a)}>全部解绑</SureButton>}</div>)}
      {r ? <div className="code"><b>{code}</b><p>{text}</p><button className="btn primary" onClick={() => navigator.clipboard.writeText(text!).then(() => setCopied(true), () => toast({ text: "没复制成，请手动选中", bad: true }))}>{copied ? <><Check size={16} />已复制，去微信粘贴</> : <><Copy size={16} />复制这段话</>}</button></div>
        : !accounts.length && busy ? <Skeleton rows={3} /> : <button className="btn primary" disabled={busy} onClick={make}>{accounts.length ? "再发一个邀请码" : family ? "给家长发邀请码" : "给老师发邀请码"}</button>}
    </Sheet>
  );
}
