/** 加一对：弹窗表单。老师、学生各一个能打字筛选的下拉，下面是备注。 */
import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";

import type { Pair } from "@/domain/blacklist";
import { Icon } from "./icons";

const REASONS = ["家长要求", "学生要求", "教学风格不合", "时差"];
const MAX_SHOWN = 50;

export interface PickOption {
  id: string;
  /** 输入框里显示、也用来筛选的文字 */
  text: string;
  label: ReactNode;
}
export interface AddInput {
  teacher: string;
  studentId: string;
  reason: string;
}

const typingIme = (e: React.KeyboardEvent) => e.nativeEvent.isComposing || e.keyCode === 229;

export function AddDialog(props: {
  teachers: PickOption[];
  students: PickOption[];
  pairs: Pair[];
  initial: { teacher?: string; studentId?: string };
  /** 失败时 throw，弹窗留着显示原因；成功由上层关掉弹窗 */
  onSave: (input: AddInput) => Promise<void>;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [teacher, setTeacher] = useState(props.initial.teacher ?? "");
  const [studentId, setStudentId] = useState(props.initial.studentId ?? "");
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    const d = ref.current!;
    if (!d.open) d.showModal();
    d.querySelector<HTMLElement>(!props.initial.teacher ? "#add-teacher" : !props.initial.studentId ? "#add-student" : "#add-reason")?.focus();
    return () => opener?.focus(); // 关掉后焦点回到打开它的按钮（上层要挪焦点的会在之后覆盖）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const pairOf = (t: string, sid: string) => props.pairs.find((p) => p.teacher === t && p.studentId === sid);
  const existing = teacher && studentId ? pairOf(teacher, studentId) : undefined;
  const ready = !!teacher && !!studentId && !existing && !saving;
  const banned = <span className="n no"><Icon.banS />已在黑名单</span>;

  async function submit() {
    if (!ready) return;
    setSaving(true);
    setErr(null);
    try {
      await props.onSave({ teacher, studentId, reason: reason.trim() });
    } catch (error) {
      setErr(error instanceof Error && error.message.length < 40 ? error.message : "没存上，网络断了");
      setSaving(false);
    }
  }
  const close = () => !saving && props.onClose();
  const focus = (sel: string) => ref.current?.querySelector<HTMLElement>(sel)?.focus();

  return (
    <dialog
      ref={ref}
      className="add"
      aria-labelledby="add-title"
      onCancel={(e) => (e.preventDefault(), close())}
      onMouseDown={(e) => e.target === ref.current && close()}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <h2 id="add-title">加入黑名单</h2>
        <Picker
          id="add-teacher"
          label="老师"
          placeholder="搜老师"
          options={props.teachers}
          value={teacher}
          disabled={saving}
          note={(o) => (studentId && pairOf(o.id, studentId) ? banned : null)}
          onChange={(id) => (setTeacher(id), setErr(null))}
          onPicked={() => focus(studentId ? "#add-reason" : "#add-student")}
        />
        <Picker
          id="add-student"
          label="学生"
          placeholder="搜学生名字或尾号"
          options={props.students}
          value={studentId}
          disabled={saving}
          note={(o) => (teacher && pairOf(teacher, o.id) ? banned : null)}
          onChange={(id) => (setStudentId(id), setErr(null))}
          onPicked={() => focus(teacher ? "#add-reason" : "#add-teacher")}
        />
        <div className="fld">
          <label htmlFor="add-reason">
            备注<small>选填</small>
          </label>
          <textarea
            id="add-reason"
            className="input"
            rows={3}
            maxLength={200}
            placeholder="为什么不能排"
            value={reason}
            disabled={saving}
            onChange={(e) => setReason(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !typingIme(e)) {
                e.preventDefault();
                void submit();
              }
            }}
          />
          <div className="quick">
            {REASONS.map((r) => (
              <button type="button" key={r} disabled={saving} aria-pressed={reason === r} onClick={() => (setReason(r), focus("#add-reason"))}>
                {r}
              </button>
            ))}
          </div>
        </div>
        {existing ? (
          <div className="exists" role="status">
            <Icon.banS />
            已经在黑名单里{existing.reason ? ` · ${existing.reason}` : ""}
          </div>
        ) : null}
        <div className="add-foot">
          {err ? (
            <span className="err-line" role="alert">
              <Icon.warnS />
              {err}
            </span>
          ) : null}
          <button type="button" className="btn outline" onClick={close} disabled={saving}>
            取消
          </button>
          <button type="submit" className="btn" disabled={!ready}>
            {saving ? (
              <>
                <span className="spin" />
                保存中
              </>
            ) : err ? (
              "再试一次"
            ) : (
              "加入黑名单"
            )}
          </button>
        </div>
      </form>
    </dialog>
  );
}

function Picker(props: {
  id: string;
  label: string;
  placeholder: string;
  options: PickOption[];
  value: string;
  disabled: boolean;
  note: (o: PickOption) => ReactNode;
  onChange: (id: string) => void;
  onPicked: () => void;
}) {
  const selected = props.options.find((o) => o.id === props.value);
  /** null：没在打字，输入框显示选中的那位 */
  const [q, setQ] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const text = (q ?? "").trim().toLowerCase();
  const matches = useMemo(() => props.options.filter((o) => !text || o.text.toLowerCase().includes(text)), [props.options, text]);
  const shown = matches.slice(0, MAX_SHOWN);
  const list = `${props.id}-list`;

  useEffect(() => {
    if (open) document.getElementById(`${props.id}-${active}`)?.scrollIntoView({ block: "nearest" });
  }, [open, active, props.id]);

  function pick(o: PickOption) {
    props.onChange(o.id);
    setQ(null);
    setOpen(false);
    props.onPicked();
  }

  return (
    <div className="fld">
      <label htmlFor={props.id}>{props.label}</label>
      <div className="pick">
        <input
          id={props.id}
          className="input"
          role="combobox"
          aria-autocomplete="list"
          aria-controls={list}
          aria-expanded={open}
          aria-activedescendant={open && shown[active] ? `${props.id}-${active}` : undefined}
          placeholder={props.placeholder}
          autoComplete="off"
          disabled={props.disabled}
          value={q ?? selected?.text ?? ""}
          onChange={(e) => {
            setQ(e.target.value);
            setActive(0);
            setOpen(true);
            if (props.value) props.onChange("");
          }}
          onFocus={() => setOpen(true)}
          onClick={() => setOpen(true)}
          onBlur={() => {
            // 打全了名字没点选也算选上；没对上就清空，免得看着像选了
            const exact = q !== null && props.options.find((o) => o.text.toLowerCase() === text);
            if (exact) props.onChange(exact.id);
            setQ(null);
            setOpen(false);
          }}
          onKeyDown={(e) => {
            if (typingIme(e)) return;
            const n = shown.length;
            if ((e.key === "ArrowDown" || e.key === "ArrowUp") && n) {
              e.preventDefault();
              if (!open) return setOpen(true);
              setActive((a) => (a + (e.key === "ArrowDown" ? 1 : -1) + n) % n);
            } else if (e.key === "Enter") {
              e.preventDefault(); // 下拉里回车是选人，不提交表单
              if (open && shown[active]) pick(shown[active]);
            } else if (e.key === "Escape" && open) {
              e.preventDefault(); // 只收起下拉，不关弹窗
              e.stopPropagation();
              setOpen(false);
            }
          }}
        />
        {open ? (
          <ul className="menu" id={list} role="listbox" aria-label={props.label}>
            {shown.length === 0 ? <li className="none">没有叫「{q}」的{props.label}</li> : null}
            {shown.map((o, i) => (
              <li
                key={o.id}
                id={`${props.id}-${i}`}
                className="opt"
                role="option"
                aria-selected={i === active}
                onMouseDown={(e) => (e.preventDefault(), pick(o))}
                onMouseEnter={() => setActive(i)}
              >
                {o.label}
                {props.note(o)}
              </li>
            ))}
            {matches.length > MAX_SHOWN ? <li className="more">还有 {matches.length - MAX_SHOWN} 位，继续输入名字或尾号</li> : null}
          </ul>
        ) : null}
      </div>
    </div>
  );
}
