# @jingshi/billing-core

课时账单和老师收入的共享计算内核，是课时、取消、金额、提成和薪资公式的唯一真源。

## 模块

- `src/report-core.js`：CSV 解析、课时标准化、取消规则、学生/老师月度汇总。
- `src/payroll-core.js`：主数据解析、反馈系数、学员提成、个人收入和公司成本。

## 已离职老师

`report-core.js` 的 `DEPARTED_TEACHER_HASHES` 是离职老师名单。课表里他们的课保留作财务记录：课时账单、家长报告的学生账单显示成「已离职老师」，老师收入不出他的工资行，薪资预警同步时丢掉他的课。仓库公开，名单只存姓名的 FNV-1a 哈希，不写原名，只能防直接搜到。新增一位离职老师：

1. 用 `node -e 'import("@jingshi/billing-core").then(m=>console.log(m.teacherNameHash("姓名")))'` 算出哈希，加进 `DEPARTED_TEACHER_HASHES`。
2. 把同一个哈希加进 `apps/billing-report/python/course_billing_report.py` 的 `DEPARTED_TEACHER_HASHES`。
3. 合并到 main，课时账单和老师收入会自动部署。薪资预警要单独 `deploy:functions`，然后重新同步受影响的月份。

## 多位老师合上的课

课表「老师」是多选，导出 CSV 一格多个名字（按 `,，、` 拆，`splitTeachers`）。`normalizeRow` 记录上有 `teachers` 数组，`teacher` 是「张老师、李老师」显示串：

- 学生视角一节课一行一笔钱，老师栏显示多位；学生金额、课次不随老师人数翻倍。
- 老师视角每位老师记 1 节、全时长，金额按人数平分（`splitAmount` / `teacherShare`：按分算，零头依次给排在前面的老师，合计等于整节金额）。取消、优惠先算整节再分；单老师不取整，结果和以前一样。
- 已离职老师照样占一份，那份记在「已离职老师」名下，老师收入不出行。
- `apps/billing-report/python/course_billing_report.py` 同样实现，`tests/fixtures/multi-teacher.*` 是 JS 和 Python 共用的对照夹具。

`billing-report` 和 `teacher-income-report` 构建时会把这些文件同步到各自的静态站点，不应在 app 中复制或手改计算实现。

## 测试

```bash
npm run test:core
npm run test:billing-report
npm run test:teacher-income-report
npm run build:billing-report
npm run build:teacher-income-report
```

修改计费或薪资规则时，上述测试和构建必须同时通过。薪资公式的业务说明见 [`apps/teacher-income-report/docs/business-rules.md`](../../apps/teacher-income-report/docs/business-rules.md)。

晚托班独立值班按个人分钟数月结，每小时 800 元，照常乘系数。师生同填的旧记录保留学生整段时长，老师按人按天只记一次 60 分钟。当天该老师有独立值班记录（含已取消）时只采用独立记录。月费按学生自然月内有效出席天数计算，0 天免费，1–10 天 15,800 元，11 天及以上 16,800 元，均不参与归属和服务提成。
