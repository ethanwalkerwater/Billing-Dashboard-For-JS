# 前端与 Demo 口径

> 由根目录 `AGENTS.md`「按主题去哪看」索引到这里。

## 设计来源

- 先看 `docs/` 下的 HTML 设计稿再开发；设计稿是 UI 的准，开发完对照截图。
- 菁仕工作台：原型 `docs/学生档案.html`，设计系统 `docs/DESIGN.md`，产品档案 `docs/PRODUCT.md`。
- 菁仕规划（替代学业规划，未开发）：设计稿 `docs/菁仕规划.html`，方案 `docs/菁仕规划.md`。
- 学业规划：`docs/学业规划.html`。竞赛日历（阿思丹考试日历 + 学生建议考试，未开发）：Demo `docs/竞赛日历/index.html`（v1 平铺、v2 CRM·Arco，右下角切换），数据 `docs/竞赛日历/exams.js`、`majors.js`，需求 `docs/竞赛日历/需求.md`，方案问答 `.team/inbox-exam-calendar.html`。菁仕课堂：`docs/MVP.html`、`docs/classroom-report.html`。
- 课堂复盘（菁仕教育内部试点，工作名）：Demo `docs/课堂管理.html`，需求 `docs/课堂管理/PRD.md`；学校版需求归档在 `docs/课堂管理/PRD-v2.md`；第一版（菁仕一对一）在 `docs/课堂管理/v1.html`、`PRD-v1.md`。

## 统一外壳

菁仕的内部系统（工作台、学业规划，以及以后的新系统）要看起来是同一个产品，外壳照 `docs/学业规划.html`：

- 256px 常驻平铺侧栏带右边框，不做 inset 圆角内容区，不做悬停才展开；
- 品牌两行「菁仕教育 / 产品名」，32px 导航行，计数是右侧纯数字；
- 白色页面，48px 顶栏只放面包屑，zinc 色板；
- 内容区铺满（`max-width: none`），只有表单类页面限宽 1152px。

## 颜色

- shadcn 风格的页面和 Demo **只做浅色**：加 `color-scheme: light`，不写 `prefers-color-scheme: dark` / `[data-theme="dark"]` 变量；从旧稿复制 token 时删掉深色块。
- 用户红绿色弱：状态色用蓝/黄/橙（参考 `docs/学生档案.html` 的 `--good` 蓝、`--warn` 黄、`--bad` 橙），并且颜色之外再给文字或形状（写出「没录」、虚线框、划线），不用红绿作为唯一区分。
- 不加不必要的副标题和说明文字，让布局本身说明。

## Demo 版本

改 `docs/` 下的 HTML Demo 前先存旧版，旧版不在 git 里就找不回来。做法照 `docs/学生档案/`：

- 最新版留在原路径（如 `docs/学生档案.html`）；旧版存成 `docs/学生档案/vN.html`，之后不再改；
- `versions.js` 登记版本（新版本放列表最前），往顶栏注入版本切换下拉；
- `compare.html` 用两个按 1280px 渲染再缩小的 iframe 左右对比；每个版本支持 `#app` 直接打开原型。

## 截图

gstack browse 守护进程会被其他会话共用（端口、视口可能被切走），并行截图时用独立 Playwright 进程。
