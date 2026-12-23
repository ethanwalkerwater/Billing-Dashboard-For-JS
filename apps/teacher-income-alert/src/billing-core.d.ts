// billing-core 是纯 JS，这里只声明薪资预警用到的部分
declare module "@jingshi/billing-core" {
  export function isDepartedTeacher(name: unknown): boolean;
  export const EVENING_HOURLY_RATE: number;
  export const EVENING_DEFAULT_MINUTES: number;
  export function createEveningDutyResolver(): {
    register(teacher: string, day: string): void;
    claim(teacher: string, day: string): boolean;
  };
  export function eveningPay(minutes: number): number;
  export function validateEveningRow(input: {
    studentCount: number; teacherCount: number; startDate: string; endDate: string; minutes: number; source: string;
  }): void;
  export function checkEveningOverlap(
    slots: Map<string, Array<{ start: number; end: number; source: string }>>,
    person: string, start: number, end: number, source: string,
  ): void;
}
