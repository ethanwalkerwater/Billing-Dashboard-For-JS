# 项目1 · 菁仕课时收费报表（billing-report）

上传 CSV → 计算每个学生/老师的收费与收入。这是上游：家长报告（项目2）依赖它的计算结果。

## 结构
```
web/                浏览器原生 ESM 静态站（部署到 Vercel）
  index.html
  assets/app.js     import "./report-core.js"
  assets/styles.css
  assets/report-core.js   ← 生成物，由 sync-core 从 billing-core 拷入（不入库）
python/             Python 版（与网页版并行使用）
  course_billing_report.py
  tests/
scripts/            sync-core / build-static / verify-static-app
vercel.json
```

## 命令（在仓库根用 workspace 调用）
```bash
npm run dev   -w @jingshi/billing-report      # 本地起静态站 :4173
npm run build -w @jingshi/billing-report      # 生成 dist/ 并校验
npm run test  -w @jingshi/billing-report      # 校验静态站
npm run test:python -w @jingshi/billing-report
```

计算逻辑不在本项目，统一在 [`packages/billing-core`](../../packages/billing-core)。

## 数据契约

- 网页端：用户手动上传课表 CSV，数据只在浏览器内处理。
- Python CLI 默认读取仓库根 `data/local/shared/schedule.csv`。
- Python CLI 默认写入 `outputs/course_billing_report/course_billing_report.html`。
- 课表标准字段和隐私规则见 [`data/README.md`](../../data/README.md)。

如需临时指定其他课表：

```bash
python3 apps/billing-report/python/course_billing_report.py --input /path/to/schedule.csv
```

## 晚托班

飞书课表「课程类型」填「晚托班」。同一时段的学生可多选，负责老师也可多选。起止时间要带日期。晚托班的课程单价、课程时长、课程总价格可留空。

| 学生 | 老师 | 上课时间 | 下课时间 | 计费 |
|---|---|---|---|---|
| 学甲、学乙 | 师甲、师乙 | 17:00 | 20:00 | 两位学生各出席 1 天，师甲当天按 1 小时计 800 元 |
| | 师乙 | 18:00 | 19:30 | 师乙当天按此行计 1.5 小时，共 1,200 元 |

- **学生收费**按自然月、按人汇总。同一天分段出席只计一次，保留各段完整时长。0 天不收费，1–10 天 15,800 元，11 天起 16,800 元。账单每人每月一行晚托月费，老师栏留空，导出末列「晚托出席天数」显示天数。
- **老师计薪**按每人每小时 800 元独立计算。师生同填行的时段属于学生，同一老师当天出现在多行也只计 1 小时。若该老师当天有只填老师的独立值班行，只看独立行的实际时长，取消的独立行也会覆盖默认的 1 小时。学生、老师完全分行登记也可以。
- **结账前核对**实际出席与值班。时间或请假情况不同要拆行，避免「临时取消」影响整行其他人。无效时段会阻止生成账单，请按提示修正后再导入。
- **本地生成**含晚托班的 CSV 由 Python CLI 调用本机 Node.js 运行共享计费内核。若默认 Node.js 过旧，先执行 `export PATH=/opt/homebrew/bin:$PATH`。网页与本地生成都不上传课表。

## Vercel 部署
在 Vercel 项目设置里把 **Root Directory** 设为 `apps/billing-report`。
构建产物为 `dist/`（`vercel.json` 已声明 buildCommand / outputDirectory）。
真实 CSV 不进入构建产物。
