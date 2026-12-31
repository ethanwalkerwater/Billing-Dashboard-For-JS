import { matches } from "@/domain/pinyin";
import { Search } from "lucide-react";
import { useState } from "react";
import { call, invalidate, useGet } from "../client";
import type { AccountRow, PeopleData } from "../client";
import { Failed, PeoplePicker, Segmented, Sheet, Skeleton, SureButton, useToast } from "../ui";
import { Bar } from "./Bar";

const roles = { teacher: "老师", family: "学生与家长", staff: "教务只读" };

export function People({ show }: { show: (id: string) => void }) {
  const { data, error, reload } = useGet<PeopleData>("/people");
  const [tab, setTab] = useState<"student" | "teacher" | "wx">("student");
  const [q, setQ] = useState("");
  const [edit, setEdit] = useState<AccountRow | null>(null);
  const [ids, setIds] = useState<string[]>([]);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  if (error) return <Failed text={error} retry={reload} />;
  if (!data) return <Skeleton />;
  const { people, accounts } = data;
  const names = new Map(people.map(p => [p.id, p.name]));
  const pending = accounts.filter(a => a.pending).length;
  const scope = (a: AccountRow) => a.people.map(id => names.get(id) || id).join("、");
  const save = async (a: AccountRow, revoke = false) => {
    setBusy(true);
    try {
      await call("POST", revoke ? "/accounts/revoke" : "/accounts/bind", { id: a.id, ver: a.ver, people: ids, key });
      setEdit(null);
      toast({ text: revoke ? a.pending ? "已拒绝" : "已解绑" : "已关联，请在小程序重新进入" });
    } catch (e) { toast({ text: (e as Error).message, bad: true }); }
    finally { setBusy(false); invalidate("/people"); }
  };
  const query = q.trim().toLowerCase();
  const list = people.filter(p => p.active && p.role === tab && matches(p.name + (p.code ?? ""), query));
  const wx = accounts.filter(a => matches(a.name + scope(a), query)).sort((a,b) => Number(b.pending) - Number(a.pending));
  return <section className="people">
    <Bar title="人员">
      <Segmented label="分类" value={tab} onChange={v => { setTab(v); setQ(""); }} options={[
        { id: "student", label: "学生" }, { id: "teacher", label: "老师" },
        { id: "wx", label: pending ? <span className="wx-tab-lbl">微信审核<em className="wx-badge">{pending}</em></span> : "微信管理" },
      ]} />
      <div className="grow" />
      <label className="search"><Search size={15} /><input value={q} onChange={e => setQ(e.target.value)} placeholder="姓名或拼音" aria-label="搜索人员" /></label>
      {tab === "wx" && <button className="btn sm" onClick={() => void reload()}>刷新申请</button>}
    </Bar>
    {tab === "wx" ? <>
      <table><thead><tr><th>申请人</th><th>身份</th><th>可查看的课表</th><th>操作</th></tr></thead>
        <tbody>{wx.map(a => <tr key={a.id}>
          <td>{a.name}</td><td>{roles[a.role]}</td>
          <td>{a.pending ? <span className="mark p-changes">待核对</span> : scope(a) || "全校日程"}</td>
          <td>{(a.pending || a.role === "family") && <button className="link" onClick={() => { setEdit(a); setIds(a.people); setKey(""); }}>{a.pending ? "审核" : "编辑"}　</button>}
            <SureButton className="btn sm ghost" disabled={busy} sure={a.pending ? "确定拒绝" : "确认解绑"} onSure={() => void save(a,true)}>{a.pending ? "拒绝" : "解绑"}</SureButton></td>
        </tr>)}</tbody>
      </table>
      {!wx.length && <div className="empty">{query ? "没有找到匹配的微信" : "在小程序提交关联申请后，点「刷新申请」查看"}</div>}
    </> : <table><thead><tr><th>姓名</th><th>{tab === "student" ? "学号尾号" : "授课科目"}</th><th>已关联微信</th></tr></thead>
      <tbody>{list.map(p => <tr key={p.id}><td><button className="link" onClick={() => show(p.id)}>{p.name}</button></td><td>{tab === "student" ? p.code : p.subjects?.join("、")}</td><td>{accounts.filter(a => !a.pending && a.people.includes(p.id)).map(a => a.name).join("、") || "未关联"}</td></tr>)}</tbody>
    </table>}
    {edit && <Sheet title={edit.name + " · " + roles[edit.role]} onClose={() => setEdit(null)}>
      <div className="rows">
        {edit.role === "staff" ? <p className="why">仅关联你本人手机上的微信。绑定后可查看全校课表，请勿填写他人提供的核对码。</p> : <>
          <p>请通过已有联系方式核实申请人身份，再选择允许查看的{edit.role === "teacher" ? "老师" : "学生"}。</p>
          <PeoplePicker multi={edit.role === "family"} max={edit.role === "family" ? 10 : 1} people={people.filter(p => p.active && p.role === (edit.role === "teacher" ? "teacher" : "student"))} value={ids} onChange={setIds} label="关联课表" placeholder="搜索姓名或拼音" />
        </>}
        {edit.pending && <label className="field"><span>小程序显示的 8 位核对码</span><input maxLength={8} autoComplete="off" value={key} onChange={e => setKey(e.target.value.toUpperCase())} /></label>}
        <button className="btn primary" disabled={busy || (edit.pending && key.length !== 8) || (edit.role !== "staff" && !ids.length)} onClick={() => void save(edit)}>{edit.role === "staff" ? "绑定我自己的微信" : "确认关联"}</button>
      </div>
    </Sheet>}
  </section>;
}
