import type { FeishuRow } from "../domain/feishu";
import type { Session } from "./token";
import type { ChangeRequest, Entry, LogRow, Person, Plan } from "../domain/types";

/** 切换到哪一步：1 只看；2 草稿可以发布进飞书；3 可以直接改课表；4 飞书停用 */
export type Phase = 1 | 2 | 3 | 4;
export interface Settings { phase: Phase; aiAuto: boolean; syncedAt: Record<string, number>; checks: Record<string, { at: number; rows: number; diffs: number; unreadable: number }>; moved: string[]; /** 放假的日子 [从, 到)，起草时避开 */ rests: [number, number][] }

export interface Account {
  id: string;
  role: "staff" | "teacher" | "family";
  name: string;
  /** 老师课表名，或孩子的学员信息 id（一位家长可以有几个孩子） */
  people: string[];
  /** 改它就让已发出的登录全部失效 */
  ver: number;
  active: boolean;
  inviteHash: string | null;
  inviteUntil: number;
  wx: string[];
  feishuUid: string | null;
  /** 微信教务只能查看日历 */
  viewer?: boolean;
  pending?: boolean;
}
export interface OpRow { id: string; state: "pending" | "done"; actor: string; result: unknown }

export interface Commit { upserts: Entry[]; removes: { id: string; rev: number }[]; logs: LogRow[]; op?: OpRow; plan?: Plan }

export interface Store {
  between(from: number, to: number): Promise<Entry[]>;
  byIds(ids: string[]): Promise<Entry[]>;
  byRids(rids: string[]): Promise<Entry[]>;
  /** 一个事务：日程、操作记录、草稿一起成功或一起不变。版本对不上返回 false。写入的 rev 必须正好比库里大一 */
  commit(c: Commit): Promise<boolean>;
  op(id: string): Promise<OpRow | null>;
  startOp(op: OpRow): Promise<void>;
  logs(limit: number): Promise<LogRow[]>;
  logById(id: string): Promise<LogRow | null>;
  plans(month: string): Promise<Plan[]>;
  plan(id: string): Promise<Plan | null>;
  /** 新建 rev=1；修改时核对 rev-1，对不上返回 false */
  savePlan(p: Plan): Promise<boolean>;
  dropPlan(id: string, rev: number): Promise<boolean>;
  requests(): Promise<ChangeRequest[]>;
  addRequest(r: ChangeRequest): Promise<void>;
  /** 只有还没处理的才改得动，两位教务同时点只有一位成功 */
  closeRequest(id: string, patch: Pick<ChangeRequest, "status" | "reply" | "result" | "logs" | "closedAt">): Promise<boolean>;
  /** 撤回处理：已处理的回到待处理 */
  reopenRequest(id: string): Promise<boolean>;
  people(): Promise<Person[]>;
  savePeople(p: Person[]): Promise<void>;
  accounts(): Promise<Account[]>;
  saveAccount(a: Account): Promise<void>;
  settings(): Promise<Settings>;
  saveSettings(s: Settings): Promise<void>;
}

/** 飞书课表。create 带 token：同一次保存重发不会多建 */
export interface Feishu {
  pull(from: number, to: number): Promise<FeishuRow[]>;
  get(rids: string[]): Promise<FeishuRow[]>;
  create(fields: Record<string, unknown>[], token: string): Promise<string[]>;
  update(rows: { rid: string; fields: Record<string, unknown> }[]): Promise<void>;
  remove(rids: string[]): Promise<void>;
  people(): Promise<Person[]>;
}
/** 快照：看课表的人只读它，不叫醒数据库 */
export interface Snap { get(key: string): Promise<unknown | null>; put(key: string, value: unknown): Promise<void> }

export interface Deps {
  store: Store; feishu: Feishu; snap: Snap;
  llm?: (prompt: string, task?: "week") => Promise<string>;
  /** 小程序 wx.login 的 code 换 openid */
  wx?: (code: string) => Promise<string>;
  /** 第 1 步：只有教务能进，老师和家长的登录、邀请都关着 */
  staffOnly?: boolean;
  /** 网页「飞书同步」里最多能切到第几步，免得有人提前点到会写飞书的步骤 */
  maxPhase?: Phase;
  now: () => number;
  newId: () => string;
  token: { sign(s: Session): string; verify(t: string): Session | null; hash(s: string): string };
}

export class Fail extends Error {
  constructor(readonly status: number, message: string, readonly extra: Record<string, unknown> = {}) { super(message); }
}
export const fail = (status: number, message: string, extra?: Record<string, unknown>): never => { throw new Fail(status, message, extra); };
