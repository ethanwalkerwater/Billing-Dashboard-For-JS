import { monthOfShanghai, nameMatchKey, responseCollectionMonth } from "../../domain";
import type { FeishuClient } from "../feishu/client";
import type { FeishuConfig } from "../feishu/config";
import { FeishuSchemaError } from "../feishu/errors";
import { buildFeedbackCsvWithCount } from "../export/csv";
import { parseFeedbackResponse } from "../feishu/parsers";
import type { FeedbackResponseRecord } from "../feishu/parsers";
import type { FeishuRecord } from "../feishu/types";
import type { FeedbackTaskRepository } from "../tasks/repository";
import type {
  ManualBinding,
  NameAlias,
  ResponseIdentity,
  ResponseOutcome,
  StoredFeedbackTask,
} from "../tasks/types";

export interface ReconcileResponsesResult {
  collectionMonth: string;
  /** 该收集月份收到的反馈总份数 */
  monthTotal: number;
  matched: number;
  duplicate: number;
  unlinked: number;
  exception: number;
  /** 绑定成功的答卷覆盖了多少个不同任务 */
  tasksCovered: number;
  /** 飞书里已删除、本次从库里清掉的答卷数 */
  removed: number;
  outcomes: ResponseOutcome[];
}

/** 答卷属于哪一轮，规则见 responseCollectionMonth。 */
export function collectionMonthOf(response: Pick<FeedbackResponseRecord, "courseMonth" | "submittedAt">): string {
  return responseCollectionMonth(response.courseMonth, monthOfShanghai(response.submittedAt));
}

/** 问卷「身份」字段 → 学生/家长位置。空值和未知写法按学生处理。 */
export function identityOf(raw: string[]): ResponseIdentity {
  const text = raw.join("");
  return /家长|监护/u.test(text) ? "parent" : "student";
}

function pairKey(studentName: string, teacherName: string): string {
  return `${nameMatchKey(studentName)}${nameMatchKey(teacherName)}`;
}

/**
 * 业务方决定不往飞书反馈表加字段、不用任务 ID，答卷只按（学生姓名, 老师姓名）匹配任务。
 *
 * 规则刻意简单：规范化（NFKC、去空格、忽略大小写）后精确相等，外加一张别名表
 * （Valentina 林 → Valentina Lin）。不做模糊匹配——对不上的明确列出来，教务加别名或手动绑定。
 * 实测 9 月 182 份答卷里 168 份直接精确相等，加 2 条别名后 179 份。
 */
export function matchResponsesToTasks(input: {
  responses: FeedbackResponseRecord[];
  tasks: readonly StoredFeedbackTask[];
  aliases?: readonly NameAlias[];
  manualBindings?: readonly ManualBinding[];
}): ResponseOutcome[] {
  const aliasMap = { teacher: new Map<string, string>(), student: new Map<string, string>() };
  for (const alias of input.aliases ?? []) aliasMap[alias.kind].set(nameMatchKey(alias.alias), alias.canonical);
  const resolve = (kind: "teacher" | "student", name: string) => aliasMap[kind].get(nameMatchKey(name)) ?? name;

  const tasksByPair = new Map<string, StoredFeedbackTask>();
  const tasksById = new Map<string, StoredFeedbackTask>();
  for (const task of input.tasks) {
    tasksByPair.set(pairKey(task.studentName, task.teacherCanonicalName), task);
    tasksById.set(task.taskId, task);
  }
  const manual = new Map((input.manualBindings ?? []).map((binding) => [binding.responseRecordId, binding.taskId]));

  /**
   * 每个任务的学生位置和家长位置各只认一份答卷；已存库的占位优先，保证重跑结果一致。
   * 同一身份的第二份及以后标记为重复。
   */
  const slots = new Map<string, { student?: string; parent?: string }>();
  for (const task of input.tasks) {
    slots.set(task.taskId, { student: task.studentResponseId, parent: task.parentResponseId });
  }

  const outcomes: ResponseOutcome[] = [];
  const sorted = [...input.responses].sort((left, right) => left.submittedAt.localeCompare(right.submittedAt));

  for (const response of sorted) {
    const studentName = response.studentNames[0] ?? "";
    const teacherName = response.teacherNames[0] ?? "";
    const identity = identityOf(response.identity);
    const base = {
      responseRecordId: response.recordId,
      submittedAt: response.submittedAt,
      collectionMonth: collectionMonthOf(response),
      studentName,
      teacherName,
      identity,
    };

    let task: StoredFeedbackTask | undefined;
    let boundBy: ResponseOutcome["boundBy"];
    const manualTaskId = manual.get(response.recordId);
    if (manualTaskId && tasksById.has(manualTaskId)) {
      task = tasksById.get(manualTaskId);
      boundBy = "manual";
    } else if (studentName && teacherName) {
      task = tasksByPair.get(pairKey(resolve("student", studentName), resolve("teacher", teacherName)));
      boundBy = task ? "name" : undefined;
    }

    if (!task) {
      outcomes.push({ ...base, taskId: null, syncStatus: "unlinked", exceptionCode: "no_matching_task" });
      continue;
    }

    const slot = slots.get(task.taskId)!;
    const current = slot[identity];
    if (current && current !== response.recordId) {
      outcomes.push({ ...base, taskId: task.taskId, boundBy, syncStatus: "duplicate" });
      continue;
    }
    slot[identity] = response.recordId;
    const alreadyStored =
      (identity === "student" ? task.studentResponseId : task.parentResponseId) === response.recordId &&
      task.status === "completed";
    outcomes.push({
      ...base,
      taskId: task.taskId,
      boundBy,
      syncStatus: "matched",
      taskNeedsUpdate: !alreadyStored,
    });
  }
  return outcomes;
}

/**
 * 飞书里删掉的答卷要从任务上腾出位置：清掉学生/家长位置，两个位置都空了的「已填写」退回「已发未填」。
 * 返回更新后的全部任务，以及真正变了、需要写回的那些。
 */
export function releaseDeletedResponses(
  tasks: readonly StoredFeedbackTask[],
  deletedIds: ReadonlySet<string>,
): { tasks: StoredFeedbackTask[]; changed: StoredFeedbackTask[] } {
  const changed: StoredFeedbackTask[] = [];
  const next = tasks.map((task) => {
    const dropStudent = Boolean(task.studentResponseId && deletedIds.has(task.studentResponseId));
    const dropParent = Boolean(task.parentResponseId && deletedIds.has(task.parentResponseId));
    if (!dropStudent && !dropParent) return task;
    const updated: StoredFeedbackTask = {
      ...task,
      studentResponseId: dropStudent ? undefined : task.studentResponseId,
      parentResponseId: dropParent ? undefined : task.parentResponseId,
    };
    if (!updated.studentResponseId && !updated.parentResponseId) {
      if (updated.status === "completed") updated.status = "sent";
      updated.submittedAt = undefined;
      updated.boundBy = undefined;
    }
    changed.push(updated);
    return updated;
  });
  return { tasks: next, changed };
}

/** 整张答卷表。几轮一起对账时读一次、传给每一轮，不重复读。 */
export function listResponseRecords(client: FeishuClient, config: FeishuConfig): Promise<FeishuRecord[]> {
  return client.listAllRecords({ appToken: config.feedbackAppToken, tableId: config.responseTableId });
}

export async function reconcileResponses(input: {
  client: FeishuClient;
  config: FeishuConfig;
  repository: FeedbackTaskRepository;
  collectionMonth: string;
  /** 已经读好的整张答卷表；不传就现读。 */
  records?: FeishuRecord[];
  /** A record confirmed after this Feishu read began cannot be inferred deleted from that snapshot. */
  snapshotStartedAt?: string;
}): Promise<ReconcileResponsesResult> {
  // ponytail: 全量读答卷表再按轮次过滤。当前约 1000 行，读全表最简单也最幂等；上万行后再按提交时间增量。
  const snapshotStartedAt = input.snapshotStartedAt ?? (input.records ? undefined : new Date().toISOString());
  const raw = input.records ?? (await listResponseRecords(input.client, input.config));

  const responses: FeedbackResponseRecord[] = [];
  const schemaFailures: ResponseOutcome[] = [];
  // 飞书里还在、但「反馈课程月份」被改到别的轮次的答卷：本轮任务上挂着的要腾出来（答卷行归别的轮次，不删）
  const otherRounds = new Set<string>();
  for (const record of raw) {
    try {
      const parsed = parseFeedbackResponse(record);
      if (collectionMonthOf(parsed) !== input.collectionMonth) {
        otherRounds.add(record.record_id);
        continue;
      }
      // 飞书表里手动加出来的空行（学生、老师都没填）不是答卷，不进对账，也不进「对不上」横幅。
      if (parsed.studentNames.length === 0 && parsed.teacherNames.length === 0) continue;
      responses.push(parsed);
    } catch (error) {
      if (!(error instanceof FeishuSchemaError)) throw error;
      schemaFailures.push({
        responseRecordId: record.record_id,
        submittedAt: new Date().toISOString(),
        collectionMonth: input.collectionMonth,
        studentName: "",
        teacherName: "",
        identity: "student",
        taskId: null,
        syncStatus: "exception",
        exceptionCode: "invalid_fields",
      });
    }
  }

  const [storedTasks, aliases, manualBindings, storedIds] = await Promise.all([
    input.repository.listByCollectionMonth(input.collectionMonth),
    input.repository.listAliases(),
    input.repository.listManualBindings(input.collectionMonth),
    input.repository.listResponseIds(input.collectionMonth, snapshotStartedAt),
  ]);

  // 库里有、飞书里已经没有（变成空行、或被改到了别的月份）的答卷：删掉引用，并把它占的任务位置腾出来。
  const kept = new Set([...responses.map((r) => r.recordId), ...schemaFailures.map((o) => o.responseRecordId)]);
  // 飞书整表读回 0 行更像是权限或接口出了问题，不能据此把整月答卷清空（手动绑定也存在答卷表里）。
  // 改到别的轮次的答卷飞书里还在，不删库里那行，交给那一轮对账时改归属
  const deleted = raw.length === 0 ? new Set<string>() : new Set(storedIds.filter((id) => !kept.has(id) && !otherRounds.has(id)));
  const moved = storedTasks.flatMap((task) => [task.studentResponseId, task.parentResponseId])
    .filter((id): id is string => Boolean(id) && otherRounds.has(id!));
  const released = releaseDeletedResponses(storedTasks, new Set([...deleted, ...moved]));
  if (deleted.size > 0) await input.repository.deleteResponses([...deleted]);
  if (released.changed.length > 0) await input.repository.updateTaskSlots(released.changed);
  const tasks = released.tasks;

  const outcomes = [...matchResponsesToTasks({ responses, tasks, aliases, manualBindings }), ...schemaFailures];
  await input.repository.applyResponseOutcomes(outcomes);
  // 存下这一轮的答卷快照，评分页按它计算。
  if (raw.length > 0) {
    const snapshot = buildFeedbackCsvWithCount({ records: raw, collectionMonth: input.collectionMonth });
    await input.repository.saveSnapshot("feedback", input.collectionMonth, snapshot.csv, snapshot.rows);
  }

  const count = (status: ResponseOutcome["syncStatus"]) =>
    outcomes.filter((outcome) => outcome.syncStatus === status).length;
  return {
    collectionMonth: input.collectionMonth,
    monthTotal: outcomes.length,
    matched: count("matched"),
    duplicate: count("duplicate"),
    unlinked: count("unlinked"),
    exception: count("exception"),
    tasksCovered: new Set(outcomes.filter((o) => o.taskId).map((o) => o.taskId)).size,
    removed: deleted.size,
    outcomes,
  };
}
