// 地址栏只记页面和打开的任务（#/todo、#/s/<学生>、#/t/<任务>），刷新和浏览器返回都能用。
import { isAdmin, isSuper, memberOf, render, st, stu, task } from "./store";
import type { UiState } from "./store";

export const home = (): UiState["page"] => (isAdmin() ? "team" : "todo");

function hashOf() {
  if (st.detail) return `#/t/${st.detail}`;
  if (st.page === "student") return `#/s/${st.sid}`;
  return `#/${st.page}`;
}

export function go(p: Partial<UiState>) {
  const pageChanged = (p.page && p.page !== st.page) || (p.sid && p.sid !== st.sid);
  Object.assign(st, { detail: null, modal: null, menu: null, pop: null, cancelAsk: false }, p);
  const h = hashOf();
  if (location.hash !== h) history.pushState(null, "", h);
  render();
  if (pageChanged) window.scrollTo(0, 0);
}

/** 以某位老师的视角看：首页、待办都按 TA 算；写入的留痕仍记在登录的人名下 */
export function viewAs(uid: string) {
  st.me = uid;
  go({ page: memberOf(uid)?.role === "admin" ? "team" : "todo", scope: "me", sscope: "mine", tf: "", owner: "", qa: { t: "", sid: "", p: "", owner: "", due: "" } });
}

export function openTask(id: string) {
  st.anim = !st.detail;
  Object.assign(st, { detail: id, modal: null, cancelAsk: false, menu: null, pop: null });
  const h = hashOf();
  if (location.hash !== h) history.pushState(null, "", h);
  render();
}

/** 从地址栏恢复页面；找不到的学生或任务回到首页 */
export function applyHash() {
  const [, a, b] = location.hash.split("/");
  Object.assign(st, { detail: null, modal: null, menu: null, pop: null, cancelAsk: false });
  if (a === "t" && task(b)) {
    const t = task(b)!;
    if (st.page !== "student" || st.sid !== t.student_id) Object.assign(st, { page: "student", sid: t.student_id, stab: "tasks" });
    st.detail = b;
    st.anim = true;
  } else if (a === "s" && stu(b)) {
    if (st.sid !== b) st.stab = "tasks";
    Object.assign(st, { page: "student", sid: b });
  } else if (a === "members" && isSuper()) st.page = "members";
  else if (a === "students" || a === "new") st.page = a;
  else if (a === "team" && isAdmin()) st.page = "team";
  else st.page = home();
  if (st.page === "todo" && isAdmin()) st.page = "team";
  if (st.page === "team" && !isAdmin()) st.page = "todo";
  // 没权限的地址（比如非超级管理员打开 #/members）改回实际显示的页面
  if (location.hash !== hashOf()) history.replaceState(null, "", hashOf());
  render();
}
