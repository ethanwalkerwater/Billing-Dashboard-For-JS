/** 浏览器 js-sdk 的 rdb() 和云函数里手写的 PostgREST 客户端共用的最小接口。 */
export interface PostgrestResult<T> {
  data: T[] | null;
  error: { message: string; code?: string } | null;
}

export interface PostgrestFilter<T> extends PromiseLike<PostgrestResult<T>> {
  eq(column: string, value: unknown): PostgrestFilter<T>;
  in(column: string, values: readonly unknown[]): PostgrestFilter<T>;
  order(column: string, options?: { ascending?: boolean }): PostgrestFilter<T>;
}

export interface PostgrestLike {
  from(table: string): {
    select<T = Record<string, unknown>>(columns?: string): PostgrestFilter<T>;
    upsert(rows: Record<string, unknown>[], options?: { onConflict?: string }): PromiseLike<PostgrestResult<unknown>>;
    update(values: Record<string, unknown>): PostgrestFilter<unknown>;
    delete(): PostgrestFilter<unknown>;
  };
}

export const MONTHS_TABLE = "income_teacher_months";
export const TEACHERS_TABLE = "income_teachers";
export const SETTINGS_TABLE = "income_settings";

export interface TeacherMonthRow {
  month: string;
  teacher: string;
  lesson_fee: number;
  lessons: number;
  hours: number;
  students: string[];
  /** 学员ID → {name, code, lessons}；202611260001 迁移之前同步的月份是 {} */
  student_lessons?: Record<string, { name: string; code: string; lessons: number }> | null;
  unit_price_auto: number | null;
  synced_at: string;
}

export interface TeacherRow {
  teacher: string;
  base_salary: number | null;
  unit_price: number | null;
  extra_income: number | null;
  custom_rate: number | null;
  note: string;
  /** 排除：不参与预警统计、默认不显示、不导出 */
  is_excluded: boolean;
  updated_at: string;
}

export interface SettingsRow {
  id: number;
  min_rate: number;
  max_rate: number;
  /** 预警线 = 基础薪水 × 这个倍数（默认 1.2） */
  base_multiplier: number;
}
