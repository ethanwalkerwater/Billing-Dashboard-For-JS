# 菁仕教育服务

菁仕教育内部服务的单仓：课时账单、老师收入、老师反馈、家长报告、反馈工作台、薪资预警、菁仕课堂等，每个模块在 `apps/<模块>`，各自部署。

- 模块清单、线上地址、铁律：[AGENTS.md](AGENTS.md)
- 怎么开发、提交、部署：[docs/口径/开发流程.md](docs/口径/开发流程.md)
- 每个模块的说明：`apps/<模块>/README.md`；本地数据约定：[data/README.md](data/README.md)

## 初始化

```bash
npm install
python3 -m venv .venv
.venv/bin/pip install -r apps/teacher-feedback/requirements.txt
```

## 开发

```bash
npm run dev:billing-report        # http://localhost:4173
npm run dev:teacher-income-report # http://localhost:4174
npm run dev:teacher-feedback      # http://localhost:4175
```

所有本地真实数据统一放在 `data/local/`。完整说明见 [`data/README.md`](data/README.md)，最常用的输入是：

```text
data/local/shared/schedule.csv
data/local/teacher-feedback/feedback.csv
data/local/teacher-income/
data/local/parent-report/complete-billing/
```

网页模块不会自动读取电脑文件夹；启动本地网页后，按 `data/README.md` 的表格选择对应文件上传。命令行脚本才会自动读取上述默认路径。

## 测试与构建

```bash
npm test
npm run build:billing-report
npm run build:teacher-income-report
npm run build:teacher-feedback
```

`npm test` 会运行共享内核、课时账单 Python、老师收入静态校验、家长报告和老师反馈测试。依赖旧版 Ivy 私有样本具体数值的视觉验收测试默认跳过；依赖 ImageMagick 的图片优化测试在工具未安装时跳过。其余测试必须通过。

## 数据流

```text
课表 CSV ──> packages/billing-core ──> 课时账单
                         └───────────> 老师收入

反馈 CSV + 课表 CSV ──> 老师反馈 ──> outputs/teacher-feedback/<月份>/
                                      └─> 家长报告老师评分汇总
```

`apps/parent-report/scripts/build-teacher-score-averages.mjs` 默认读取
`outputs/teacher-feedback/`，不包含个人电脑绝对路径。

## Vercel

同一个 GitHub 仓库连接三个 Vercel Project：

| Project | Root Directory | Output |
|---|---|---|
| `jingshi-course-billing` | `apps/billing-report` | `dist` |
| `jingshi-teacher-income` | `apps/teacher-income-report` | `dist` |
| `jingshi-feedback-service` | `apps/teacher-feedback` | `public` + Python Functions |

生产分支为 `main`：**推 main 就是发布这三个应用**（先合并再部署，见 docs/口径/开发流程.md）。功能分支生成 Preview。Vercel 的 Skip Unaffected Projects 应保持开启，使无关服务不重复构建。

## 隐私规则

- 真实课表、学员反馈、工资、报销、生成报告都不能提交。
- `.vercel/`、`.venv/`、`outputs/`、`data/local/` 均已忽略。
- 只提交匿名化测试样本、源代码和不含个人数据的模板。
- 部署前使用 `git status` 和 `git check-ignore` 再次确认原始数据未进入暂存区。
