import { createHash } from "node:crypto";
import { FeishuClient } from "../../../course-feedback-tracker/src/server/feishu/client";
import { TEACHER_FIELDS, parseTeacher, readText } from "../../../teacher-birthday/src/domain/records";
import { FIELDS } from "../../src/domain/feishu";
import type { FeishuRow } from "../../src/domain/feishu";
import { DAY } from "../../src/domain/time";
import type { Person } from "../../src/domain/types";
import type { Feishu } from "../../src/server/ports";

/** 飞书的 client_token 要标准 uuid 格式：由保存编号固定算出来，重发时一样，飞书就不会多建 */
export function uuidOf(s: string): string {
  const h = createHash("sha256").update(s).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
interface Cfg { appId: string; appSecret: string; schedule: { appToken: string; tableId: string }; teachers: { appToken: string; tableId: string }; students: { appToken: string; tableId: string }; fetchImpl?: typeof fetch }

export function createFeishu(cfg: Cfg): Feishu {
  const client = new FeishuClient({ appId: cfg.appId, appSecret: cfg.appSecret, fetchImpl: cfg.fetchImpl });
  const doFetch = cfg.fetchImpl ?? fetch;
  let token = { value: "", until: 0 };
  const base = `https://open.feishu.cn/open-apis/bitable/v1/apps/${cfg.schedule.appToken}/tables/${cfg.schedule.tableId}/records`;
  /** 批量接口共用的客户端没有，这里补上；写操作不自动重试，重发由保存编号兜底 */
  async function batch<T>(path: string, payload: unknown): Promise<T> {
    if (token.until < Date.now()) {
      const r = (await (await doFetch("https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ app_id: cfg.appId, app_secret: cfg.appSecret }) })).json()) as { tenant_access_token?: string; expire?: number; msg: string };
      if (!r.tenant_access_token) throw new Error(`飞书鉴权失败：${r.msg}`);
      token = { value: r.tenant_access_token, until: Date.now() + ((r.expire ?? 7200) - 120) * 1000 };
    }
    const r = await doFetch(`${base}/${path}`, { method: "POST", headers: { authorization: `Bearer ${token.value}`, "content-type": "application/json; charset=utf-8" }, body: JSON.stringify(payload) });
    const b = (await r.json()) as { code: number; msg: string; data?: T };
    if (b.code !== 0) throw new Error(`飞书接口失败：${b.code} ${b.msg}`);
    return b.data as T;
  }
  const parts = <T>(xs: T[], n: number) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, (i + 1) * n));
  return {
    async pull(from, to) {
      // 按日期筛只精确到天，前后各多取一天再按时间切
      const rows = await client.searchRecords({ ...cfg.schedule, fieldNames: FIELDS, filter: { conjunction: "and", conditions: [{ field_name: "上课时间", operator: "isGreater", value: ["ExactDate", String(from - DAY)] }, { field_name: "上课时间", operator: "isLess", value: ["ExactDate", String(to + DAY)] }] } });
      return (rows as FeishuRow[]).filter((r) => { const t = Number(r.fields["上课时间"]); return t >= from && t < to; });
    },
    async get(rids) {
      const out: FeishuRow[] = [];
      for (const p of parts(rids, 100)) out.push(...((await batch<{ records?: FeishuRow[] }>("batch_get", { record_ids: p })).records ?? []));
      return out;
    },
    async create(fields, id) {
      const out: string[] = [];
      for (const [i, p] of parts(fields, 500).entries()) out.push(...(await batch<{ records: FeishuRow[] }>(`batch_create?client_token=${uuidOf(`${id}:${i}`)}`, { records: p.map((f) => ({ fields: f })) })).records.map((r) => r.record_id));
      if (out.length !== fields.length) throw new Error("飞书新建的行数不对");
      return out;
    },
    async update(rows) { for (const p of parts(rows, 500)) await batch("batch_update", { records: p.map((r) => ({ record_id: r.rid, fields: r.fields })) }); },
    async remove(rids) { for (const p of parts(rids, 500)) await batch("batch_delete", { records: p }); },
    async people(): Promise<Person[]> {
      const [teachers, students] = await Promise.all([
        client.listAllRecords({ ...cfg.teachers, fieldNames: [TEACHER_FIELDS.name, TEACHER_FIELDS.scheduleName, TEACHER_FIELDS.feishu, TEACHER_FIELDS.subject, TEACHER_FIELDS.active] }),
        client.listAllRecords({ ...cfg.students, fieldNames: ["学生姓名", "联系方式n", "在读"] }),
      ]);
      const seen = new Set<string>();
      return [
        ...teachers.map((r) => parseTeacher(r)).filter((t) => t.scheduleName && !seen.has(t.scheduleName) && seen.add(t.scheduleName)).map((t): Person => ({ id: t.scheduleName, role: "teacher", name: t.scheduleName, openId: t.openId ?? undefined, subjects: t.subject.split(/[、,，/]/).map((x) => x.trim()).filter(Boolean), active: t.active })),
        // 只留手机尾号四位，够区分同名；完整号码不带过来
        ...students.map((r): Person => ({ id: r.record_id, role: "student", name: readText(r.fields["学生姓名"]), code: readText(r.fields["联系方式n"]).replace(/\D/g, "").slice(-4) || undefined, active: !/已?(结课|离开|毕业|停课)|不在读|^否$/.test(readText(r.fields["在读"])) })).filter((p) => p.name),
      ];
    },
  };
}
