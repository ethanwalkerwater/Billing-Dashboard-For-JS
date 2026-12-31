/**
 * 飞书多维表格课表记录的真实返回契约夹具（脱敏占位数据）：
 * - GET /records/:id（及 list / batch_get）：「学生」为 [{ record_ids, table_id, text, text_arr, type }]，公式列为 [{ text, type }]，数字列为纯数字
 * - POST /records/search：「学生」为 { link_record_ids }，公式列为 { type: 1, value: [{ text, type }] }，数字列为 { type: 2, value: [n] }
 * 凡 mock GET /records/:id 的测试都必须用这里的真实形状，避免与错误解析逻辑同源失真。
 */

export function feishuGetStudent(ids: string[], label = "示例学生-0001") {
  if (!ids.length) return [];
  return [{ record_ids: ids, table_id: "tblStudent", text: label, text_arr: [label], type: "text" }];
}

export function feishuSearchStudent(ids: string[]) {
  return { link_record_ids: ids };
}

export function feishuGetRecord(
  recordId: string,
  fields: {
    teachers?: unknown;
    studentIds?: string[];
    student?: string;
    course?: string;
    location?: string;
    startAt: number;
    endAt?: number;
    hours?: number;
    cancelled?: string | null;
    label?: string;
  },
) {
  const student = fields.student ?? "示例学生";
  const course = fields.course ?? "英语";
  const location = fields.location ?? "线上";
  const label = fields.label ?? `10:00-11:00｜${student}｜${course}｜${location}`;
  return {
    record_id: recordId,
    fields: {
      老师: fields.teachers ?? ["示例老师"],
      学生: feishuGetStudent(fields.studentIds ?? ["recStudent"], `${student}-0001`),
      上课时间: fields.startAt,
      ...(fields.endAt !== undefined ? { 下课时间: fields.endAt } : {}),
      课程时长: fields.hours ?? 1,
      课程类型: [course],
      上课地点: location,
      授课类型: "1v1",
      临时取消: fields.cancelled ?? null,
      老师课程ID: [{ text: label, type: "text" }],
      价格优惠: null,
    },
  };
}

export function feishuSearchRecord(
  recordId: string,
  fields: {
    teachers?: unknown;
    studentIds?: string[];
    student?: string;
    course?: string;
    location?: string;
    startAt: number;
    endAt?: number;
    hours?: number;
    cancelled?: string;
    label?: string;
  },
) {
  const student = fields.student ?? "示例学生";
  const course = fields.course ?? "英语";
  const location = fields.location ?? "线上";
  const label = fields.label ?? `10:00-11:00｜${student}｜${course}｜${location}`;
  return {
    record_id: recordId,
    fields: {
      老师: fields.teachers ?? ["示例老师"],
      学生: feishuSearchStudent(fields.studentIds ?? ["recStudent"]),
      上课时间: fields.startAt,
      ...(fields.endAt !== undefined ? { 下课时间: fields.endAt } : {}),
      课程时长: { type: 2, value: [fields.hours ?? 1] },
      课程类型: [course],
      上课地点: location,
      授课类型: "1v1",
      ...(fields.cancelled ? { 临时取消: fields.cancelled } : {}),
      老师课程ID: { type: 1, value: [{ text: label, type: "text" }] },
    },
  };
}
