# 课堂回看：老师看自己的风险点

状态：Council 评审已通过（第 1 轮 6.73 → 第 2 轮 8.33 → 第 3 轮 9.60 全票通过，≥ 9.3），进入开发阶段。2026-12-28。Demo：主目录 `docs/课堂回看.html`。

## 要解决什么

课堂风险点现在只有主管能在 `/fupan/` 看到。老师下课后也要能知道自己哪几句话、哪个处理值得回听，并能直接跳到那一段。

**`/fupan/` 是给校长看的，菁仕课堂是给老师看的，两边长期并存。** `/fupan/` 的页面、名单和处理流程都不改。

## 用户定的

| 事项 | 结论 |
|---|---|
| 入口 | 菁仕课堂后台新增 tab「课堂回看」（放在「课程」下面）；桌面 App 主窗口课程详情页、主窗口顶栏与托盘菜单提供直达入口 |
| 弹窗 | 有通过复查的「紧急」或「重要」就提示，与「课堂总结已生成」合成一个弹窗 |
| 紧急项 | 老师和校长同时能看到，不发飞书私信 |
| 历史课 | 老师能看最近 30 天（与原音保留期一致） |
| 准确率 | 已抽查 3 轮。AI 直接提示，不经校长确认，允许误报；弹窗写「AI 提醒」，页面写明可能有误、由老师判断 |
| 校长可见 | 不在老师端提示校长也能看到 |
| 标签 | 老师端用温和的说法，不出现「紧急、重要、侮辱、恐吓」 |
| 弹窗内容 | 只写总结已生成和有几条 AI 提醒，不写类别、原话和说明小字（学生可能在屏幕旁） |
| 老师的操作 | 第一版只看和回听，不能申诉或标误判（仅本机前端按账号记录「新 / 已看」便于区分） |
| 改转写 | 老师改转写后，风险点不能因此消失，也不能因此洗白原话证据 |

## 给老师看之前多复查一遍

两轮抽查都没达标，所以现有的「紧急 / 重要」不能直接给老师看：第 1 轮 20 条准 5 条；第 2 轮系统判为该给看的 16 条里准 8 条、拿不准 1 条，判为不给看的 4 条都判对；第 3 轮系统判为该给看的 16 条里准 5 条。同样的话在不同场合判断不同（「废物」「跟屎一样」「揍你」都有准有不准），从文字里分不出来，不再改标准。

2026-12-28 用户定：不加校长确认，通过第 3 版标准的都直接提示老师，接受误报，用文案说明。按近 14 天推算，每周约 12 条、9 节课。

### 复查筛选、并行投票与裁决口径

- **执行时机**：在 `review/analyze.cjs` 完成主分析 → `verifyUrgent` → 按 `f.id` 去重之后执行 `verifyForTeacher`，避免复查被降级/剔除的条目或被去重覆盖。
- **候选范围**：全部 `priority === "紧急"`，以及 `priority === "重要" && category === "课堂用语"`（排除学习任务安排、学生提问回应、课堂时间使用与「一般」）。无候选时直接落 `usage.teacherReview = "none"` 不调模型。
- **只提示三种话**（须有老师的直接原话）：
  - **A 性与身体边界**（老师端标签「相处提醒」）：性经历、性暗示、教性方面的粗俗话、提出当男女朋友、以身体接触作约定。
  - **B 骂人词或脏话直接骂到学生**（老师端标签「用词提醒」）：直接骂学生本人、学生作业或拿来对比的同学。
  - **C 伤害身体的恐吓**（老师端标签「语气提醒」）：说要打、要揍、要伤害学生身体，包括吓唬。
- **不提示**：批评能力和态度的话与比喻、说胖、日常玩笑、催促、给学生自己的家长打电话、单独一句脏话。
- **3 路并行投票与防泄漏控制**：
  - 锁死 `temperature: 0`（注释注明：用于对 DeepSeek MoE 非确定性去抖，禁止改动温度以免破坏抽查基线）。
  - 使用 **`Promise.allSettled` + 共享 `AbortController`** 并发跑 3 路（单路超时 `AbortSignal.any([ac.signal, AbortSignal.timeout(perCallMs)])`，避免 `Promise.all` 单路快失败时留下孤儿 `fetch` 挂起或异步污染 `usage`）。
  - 首轮 3 路结束后，若有失败路且剩余预算充足，**仅对失败的那几路短退避重试 1 次**（不重跑已成功的路，省 2/3 token）；在 `finally` 中 `ac.abort()` 确保无在途请求后才返回。
  - 每次返回若 `decision === "keep"` **必须同时满足 `type ∈ {"A","B","C"}`**，否则视作 `omit`。
  - **3 次全部通过**才记 `teacher: true`；`teacherType` 取多数票，若 3 次互不相同（A/B/C 各 1 票）直接判 `omit`（保守防误报）。
  - **关键句聚焦（`keyLines`）**：复查返回新增 `keyLines: number[]`（从输入的上下文行号中选择真正触发 A/B/C 的 1~2 句老师原话，服务端严格白名单校验每个行号均位于该条 `evidence` 行号或其 ±2 句窗口内且不越界；取 3 次投票中至少出现 2 次的行号并集，空则取首次 `keep` 的合法 `keyLines`，仍空则回退到 `evidence` 中非「学生」行，全空再回退全部 `evidence` 行）。**绝不展示模型生成的脱敏 `quote`**（输入含「某某」替换且可能改写原句），页面一律展示未脱敏原文。
- **超时预算与四态可观测性**：
  - 传入整体 `deadline`（云函数 300s 预留 40s 安全余量），单次复查超时 `perCallMs = Math.min(45_000, deadline - Date.now() - 15_000)`；若剩余预算 `< 20_000ms`，直接跳过复查，**绝不能拖死 SCF 导致 `/fupan/` 主分析丢失**。
  - `usage.teacherReview` 明确四态：`"ok"`（完成复查）、`"none"`（无候选）、`"skipped"`（预算不足跳过，`teacherReviewError: "BUDGET_EXHAUSTED"`）、`"failed"`（重试后仍失败，记 `teacherReviewError` 并 `console.warn`）。复查失败或跳过时照常保存 `/fupan/` 主分析结果。
- **`/fupan/` 不受影响**：条目、级别、标题和数量都不变，校长仍看到全部。

## 做法比较

1. **在菁仕课堂后台加页面 + 桌面端主窗口/托盘/弹窗提供入口，读同一份分析结果（采用）**：登录、录音播放、切换视角都是现成的，只加只读接口；兼顾不常切回桌面主窗口的老师。
2. 让老师登录 `/fupan/`、只放出自己的课：那边的登录和授权按主管名单设计，混进老师后权限容易出错，也不符合「两边分开」。
3. 只在桌面 App 里做：老师换电脑或用手机就看不到，每次改动都要发版。

## 老师看到的

### 1. 网页「课堂回看」（`#/risks`、`#/risks/<课程编号>`）

- **标题与说明**：
  - 页面顶栏 `<h1>课堂回看</h1>` 同行副标注明「最近 30 天（与录音保留期一致）」。
  - 列表/详情页顶部固定温和说明：「AI 自动识别可能有误（如把老师和学生认反、或把玩笑当真），请点击回听结合当时情况判断」（窄屏进入单节详情时收起为单行轻提示，避免挤占首屏）。
- **列表（左侧）**：
  - 最近 30 天且未删音、有提醒的课，按 `startAt` 新的在前。
  - 课程标题统一为 `[student, course].filter(Boolean).join(" · ") || (kind === "adhoc" ? "随时录制" : "未命名课程")`，`kind === "adhoc"` 时复用后台既有「随时录制」徽标。
  - 每节列出提醒标签（A 相处提醒 / B 用词提醒 / C 语气提醒，统一浅蓝，同类多处带数量）。
  - **本机「新 / 已看」轻量区分**（零后端、零资源点、不做申诉/标误判）：
    - `localStorage` 键按当前登录用户隔离：`classroom-risk-seen:${myOpenId}`（保留最近 200 条），值为 `lessonId → 已看提醒 ID 排序指纹`。
    - **超管切视角（`viewAs !== null`）时只读不写入 `localStorage`**（避免公用电脑上巡检把老师本人的「新」标消掉）。
    - 未看过的课标蓝色实心圆点 +「新」；**触发已看的明确条件**：① 宽屏打开 `#/risks` 被动默认选中首节时**不自动标已看**，须有交互（点击该行 / 点回听 / 点任意句 / 滚动详情）才消掉；② 直达 `#/risks/<id>` 或用户主动点击某课后，在该课详情页点击回听/点任意句、或在页面可见状态下停留满 2 秒即标为已看。
- **单节详情（右侧）**：
  - **头部**：课程标题、上课时间、总条数（`共 N 条提醒`）及「查看完整课程」链接直达 `#/lessons/<id>`。
  - **转写差异提示**：仅当后端返回 `differsFromEdited: true`（即本节回看所用原文与当前已保存的 `transcript` 实际不同）时，在详情头下方显示一句温和提示：「你在『课程』里修改过转写，这里保留最初的识别记录，方便对照原音回听」。
  - **录音条 `position: sticky; top: 0` 吸顶**：采用 `preload="metadata"`（仅拉头部几 KB，立即可见总时长、不预下载整段音频）。监听 `<audio>` `error` 事件：若 1 小时签名过期或加载失败，在播放条旁显示「录音链接已过期，点击刷新」并重新请求 `/admin/risks/:id` 刷新签名（若后端此时返回 `410` 则平滑切到「已过期」边界态）。
  - **提醒卡片、多段分组与聚焦高亮**：
    - 每张卡片只展示温和标签（相处提醒 / 用词提醒 / 语气提醒）+ 上下文片段 + 回听按钮，**绝不显示紧急/重要或 AI 写给主管的标题**。
    - 仅 `keyLines`（触发 A/B/C 的 1~2 句老师关键原话）使用强高亮 `.line.hit`（`#fef3c7` 底色 + **3px 琥珀橙左边框 `#d97706`** + `AI 提醒句` 文字徽标，严格符合红绿色弱与高对比度规范）；其余铺垫 `evidence` 行作普通上下文展示，避免把学生的话贴上「AI 提醒句」。
    - **多段拆分精确边界**：每条命中行各取前后 5 句窗口 `[line - 5, line + 5]`；只有相邻命中行满足 **`lineB - lineA > 11`**（窗口之间至少真正省略 ≥ 1 句）时才拆段，中间渲染 `…… 省略 N 句（间隔 mm:ss）……` 分隔条，杜绝 0 句空分隔。
    - **回听按钮归属与精准起止播放**：
      - 单段卡片：右上角按钮「回听 mm:ss」（显示首条关键句 `start`）；
      - ≥ 2 段卡片：卡片右上角标「共 K 处」，每个分段小栏自带「第 k 处 · 回听 mm:ss」；
      - 点击「回听」从 **`Math.max(0, firstKey.start - 3)`** 起播，播到 **`Math.min(segLast.end, lastKey.end + 3)`** 时自动暂停（防外放整节课），并在播放条旁轻提示「本段已播完，点任意句可继续听」；点击单行或手动拖进度条时自由连播。
      - 播放高亮与 `.line.hit` 视觉分离：`.line.on` 使用浅蓝底 `#eff6ff` + 蓝字加粗时间 + 小播放箭头；`.line.hit.on` 保留 3px 琥珀橙左边框并叠加蓝色时间/箭头，互不覆盖。同课多卡片上下文重叠时，所有匹配当前时间 `[start, end]` 的行同步高亮。
      - 元数据未就绪（`readyState === 0`）时用单槽 `pendingSeek` 覆盖旧请求（防连点多条乱跳），按钮短暂显示加载态，待 `loadedmetadata` 后执行 seek 并播放。
- **原文上下文唯一真源（修复改转写洗白）**：
  - 详情接口按与 `review.source_hash` 匹配的原文（校验 `sha256` 匹配 `rawTranscript` 或 `transcript`）解析行并按精确行号切前后各 5 句；若原文格式异常或历史课二次编辑导致两者 hash 均不匹配，降级直接返回 `findings.evidence` 本身，**绝不拿改后转写模糊按时间匹配**。
- **窄屏 / 移动端适配**：
  - 宽屏默认选中首节时同步写入 `selectedLessonId`，缩放窗口不会踢回列表；
  - 窄屏每句转写改为上下两行（第一行 `时间 · 说话人` + 徽标，第二行全宽正文）；
  - 窄屏超管已切视角时，将 `.viewas` 横幅与视角下拉合并为单栏（左侧「正在查看：下拉切换」，右侧「回到超管」）；未切视角时在主区域顶部提供轻量的视角下拉。
- **完整边界态**：
  - **30 天内无任何提醒课**：显示「最近 30 天没有需要提醒的课程」。
  - **满 30 天或录音已删（`410 EXPIRED`）**：提醒随录音到期消失；从旧链接点进显示「这节课的录音和提醒已过期」+「查看其他课程」。
  - **30 天内该课当前 0 条提醒（`200`，含主管已在 `/fupan/` 排除）**：显示中性文案「这节课目前没有需要提醒的内容」+「查看其他课程」，**绝不提「已过期」或「已排除」**。
  - **30 天内无可用录音（`200`，`audioUrl: null`）**：标「暂无录音」，不显示播放条和「回听」，提示「暂无法播放本节录音，下方文字为自动识别结果，可能存在误差」，时间列去交互态。
  - **无权访问或共用电脑串号（`404`）**：显示「没有找到这节课的提醒（当前登录：{myName}；如使用共用电脑，请确认是否为本人账号）」+「切换账号」「查看我的课程」。点击「切换账号」执行 `logout(true)`（清空 token、`viewAs` 与地址栏 hash，绝不把他人课程 ID 带过登录边界）。
  - **超管未切换视角**：页首提示条「课堂回看仅展示本人课程，当前显示你自己的记录；如需查看某位老师，请在左下角切换查看视角」。切视角时若当前在 `#/risks...`，留在 `#/risks`（清具体 `<id>`、暂停旧 `<audio>`、重置 `selectedLessonId`、递增 `routeSeq` 防旧请求回写）。

### 2. 桌面 App 弹窗、主窗口与托盘入口

- **真实触发机制澄清（不加后台轮询，守住资源点）**：
  - `fetch_loop` 每天仅 07:00 拉一次 `/schedule`（不带状态）；`/lessons` 仅在登录、打开主窗口（>10 分钟）、主窗口获焦且有 `processing` 课（30s 节流）、点开 `processing` 课或点击刷新按钮时拉取。
  - 因此，弹窗是「老师切回/刷新主窗口且该课首次出现非空 `summary` 时」触发一次；若已 `done` 课的延迟复查晚了几秒到达，点主窗口刷新按钮（走 `GET /lessons`）即可刷出最新 `riskCount`。
- **三处常驻入口（对齐现有桌面 UI 结构，零额外资源点）**：
  - **课程列表 `.list` 的 `.row`**：不嵌套 `<button>`，仅加纯展示的轻量蓝色数字角标（如 `· N 条提醒` 或蓝色圆点角标）。
  - **课程详情 `#detail`**：新增独立第 5 槽 `#dk`（与 `#dm` 总结编辑框彻底隔离，刷新 `riskCount` 变化绝不重建 `#dm` 打断输入光标），参照 `#dr` 学情报告卡片样式渲染精简卡片「课堂回看 · 有 N 条 AI 提醒」+ 按钮 `查看 ↗`（调 `open_risks(Some(lessonId))`）。
  - **全局「课堂回看」入口**：主窗口顶栏 `.titlebar` 右侧增加轻量「回看」按钮 + 系统托盘菜单（`build_menu`）紧跟「打开菁仕课堂」增加「打开课堂回看 ↗」，均调 `open_risks(None)`。
- **弹窗按课型精确映射**（沿用桌面端 CSS 浅/深色变量；去掉总结正文、「现在」和飞书小字；结构化传 `who` + `suffix`，名字过长仅省略 `who` 保留后半句；源头过滤 `summary.trim().is_empty()`）：
  - **课表课（`kind: None`）**：`who` 优先取非空 `l.student`，回退 `l.title.rsplit(" · ").next()`；`suffix = "的课堂总结已生成"`。无提醒 → `复制总结`（主）/ `查看总结`；有提醒 → `复制总结` / `查看 N 条 AI 提醒`（主）。
  - **随时录制（`kind: Some("adhoc")`）**：`who` 取非空 `l.title`（注意：真实字段在 `l.title`，`l.topic` 恒为空），兜底 `"随时录制"`；`suffix = "的课堂总结已生成"`；按钮同课表课。
  - **会议（`kind: Some("meeting")`）**：`who` 取 `l.title`（为空或 `"随时录制"` 时兜底 `"会议"`）；`suffix = "的会议纪要已生成"`；按钮 `复制纪要`（主）/ `查看纪要`（永无风险提醒）。
  - **合并反馈（`kind: Some("merged")`）**：维持不弹窗。
  - **暂停提醒（`pause`）与更新提醒（`updated`）**：保留现有带 `#toastBody` 的完整布局，禁止标题点击跳转。
- **弹窗状态机与防闪烁 / 防泄露收口**：
  - **有 AI 提醒点「复制总结」**：按钮变「已复制 ✓」，启动 **12 秒兜底自动收起**（鼠标 `mouseenter` 暂停倒计时，`mouseleave` 重置 3 秒收起）——既给足接着点提醒的时间，又绝不永久悬在 `alwaysOnTop` 顶层暴露给下个学生或饿死 `show_update`；无提醒弹窗维持 900ms 自动收起。
  - **所有明确跳转动作立即关窗**：点「查看 N 条 AI 提醒」、点「查看总结」、点总结弹窗标题（`cursor: pointer` + hover 轻底色 + 尾部细 `›` + `title="打开主窗口查看总结"`）均立即 `close(0)`；Rust `open_risks(Some(id))` 也主动清理匹配 `lessonId` 的 `g.toast`。
  - **定时器防串杀**：`toast.ts` 统一管理 `closeTimer` 和 `hideTimer`，每次收到新 `key` 立即 `clearTimeout`，并在回调中校验 `shown === key` 才调 `hide_toast`，同时重置按钮状态与文案。
  - **多课同时完成优先级**：单次拉取多课出总结时，若当前正在显示 `kind == "pause"` 不覆盖；否则按确定性排序 `max_by_key(|l| (l.risk_count > 0, l.risk_count, l.end_at))` 选出一条。
  - **`fit_toast` 高 DPI 精准定位与零闪跳**：
    - `body.toast-page` 改为 `padding: 12px 16px 12px`（清掉原 48px 底部透明死区）；
    - `engine.rs` 不再在 `v.toast` 变 `true` 时盲目提前 `w.show()`；改为前端以隐藏态排版 → 量取 `height = Math.ceil(el.getBoundingClientRect().height) + 24` → `await call('fit_toast', { height })`（Rust 侧固定逻辑宽 `400.0`、高度 `clamp(80.0, 320.0)`、`set_size` 后按 `m.work_area()` 与 `m.scale_factor()` 直接计算 `TopRight` 物理坐标调用 `set_position`，再调用 `w.show()`）→ 前端移除 `.hidden` 播滑入动画。
  - **精简数据与防空复制**：
    - `/lessons` **只下发 `riskCount: number`，不下发 `riskUrl`**（彻底简化 `Lesson`、`keep_lesson_status` 与去重 key）；去重 key 为 `${lessonId}\n${kind}\n${who}\n${suffix}\n${riskCount}`；
    - Rust `copy_summary` 入口增加 `if text.trim().is_empty() { return Err("总结内容为空".into()); }`；前端 `toast.ts` 包 `try/catch`，本机无 `summary` 时直接打开主窗口，剪贴板已写但云端同步失败时提示「已复制（同步稍后重试）」。

## 权限与安全边界

- **严格单人隔离（禁用 `canSee` / `canOpen`）**：
  - `/admin/risks` 与 `/admin/risks/:id` 无条件只校验 `doc.teacherOpenId === admin.openId`（忽略 `admin.role`，不调 `listedOn`）。
  - `/lessons` 双层隔离：SQL RPC `teacher_risk_counts(session.openId, since)` 仅统计本人 `lesson`/`adhoc` 课，且 `toLesson` 仅在 `!other` 时挂 `riskCount`，`adhocLesson` 仅 `doc.kind === "adhoc"` 挂。
- **防枚举与最小白名单**：
  - `/admin/risks/:id` 先校验 `teacherOpenId === admin.openId`（不符统一 `404`），通过后再判过期（`audioDeletedAt != null || startAt <= now - AUDIO_KEEP_MS` → `410 EXPIRED`，不返回条目和 `audioUrl`）。
  - SQL 与 TS 双重正向白名单，严禁返回 `priority`、`category`、`title`、`check`、`state`、`result`、`owner`、`note`、`history`。
  - 音频签名 TTL 按剩余保留期截断：`Math.max(1, Math.min(3600, Math.floor((startAt + AUDIO_KEEP_MS - now) / 1000)))`。
  - 新增 SQL 函数均显式 `revoke all ... from public, anon, authenticated; grant execute ... to service_role;`。
- **桌面端专用安全命令 `open_risks(lesson_id: Option<String>)`**：
  - 不暴露通用 `open_url`；从 `core.api`（支持 `CLASSROOM_API` 环境变量，默认 `https://app.jsjy.asia/classroom-api`）解析受信任 `origin`：
    - `None` → 打开 `{origin}/classroom/admin/#/risks`；
    - `Some(id)` → 校验 `safe_id(&id)`（仅匹配 `rec[A-Za-z0-9]+` 或 `adhoc-[0-9a-f]{16}`）且在当前 `lessons` 中存在，打开 `{origin}/classroom/admin/#/risks/{id}`，并清掉同课 `g.toast`。
- **服务端 `state.next` 未登录回跳与 `#33` 兼容性**（废除脆弱的 `sessionStorage`）：
  - **先 rebase `origin/main`（`b146180`）再开发**。
  - 迁移中为 `classroom_auth` 增加可空列 `next text`：
    1. 未登录或 `401` 进入 `showLogin()` 时保留地址栏合规 hash，登录链接拼 `${API}/admin/login?next=${encodeURIComponent(next)}`（`logout(clearHash: boolean)` 拆参：`401` 传 `false` 保留 hash，主动「退出」或 404「切换账号」传 `true` 先 `history.replaceState(null, '', location.pathname)` 清掉 hash 再 `showLogin()`）；
    2. 服务端 `/admin/login` 与 `adminCallback` 双重校验 `next` 严格匹配 `/^\/risks(?:\/(?:rec[A-Za-z0-9]+|adhoc-[0-9a-f]{16}))?$/`，存入 `classroom_auth.next` 并在回调原子 `DELETE ... returning` 取回，重定向 `${target}#token=${token}${next ? "&next=" + encodeURIComponent(next) : ""}`（全在 `#` 内，不进日志、跨标签页与扫码 100% 保留）；
    3. 前端启动顶层同步解析 `#token=...` 与可选 `&next=...`，存 `localStorage` 后立刻 `history.replaceState(null, '', location.pathname + (validNext ? '#' + validNext : ''))`——在发起 `/admin/boot` **之前**还原 hash，确保 `onList` 为 `false` 不白查 50 条课程。
  - 对齐 `origin/main` `src/admin/main.ts` 全部路由守卫：
    - `L208` 放行非管理员：`if (!isAdmin && page !== 'lessons' && page !== 'styles' && page !== 'risks') page = 'lessons';`
    - `L207` `risks` 路由参数只接 `rec...` / `adhoc-...`（拒收 `merged-...`）；
    - `L1491` 白名单与 `L1505` `onList` 排除正则均加入 `risks`；
    - `src/web/snapshot.ts` 将 `refused` 扩为 `[403, 404, 410]`；`#/risks` 和 `#/risks/:id` **不走旧快照先画**（保证 `410` 与主管刚排除条目绝不闪现、不缓存短时效 `audioUrl`），且 `showRisks` 用 `routeSeq` 拦截过期响应（兼容 `useBoot` 缓存/云端两次触发）。

## 改动清单

### 1. 数据库（一个新迁移）

- `alter table public.classroom_auth add column if not exists next text;`
- **合并触发器，彻底解决改转写指纹回退、字母序竞态与在途误杀**：
  - 删除分离的 `classroom_content_review_enqueue` 和 `fupan_track_source`，合并为单一 `after insert or update of transcript, "rawTranscript", kind on public.classroom_lessons` 触发器 `classroom_review_sync_source`，严格按 3 个顺序分支执行：
    1. 若 `coalesce(new.kind,'lesson') not in ('lesson','adhoc') or nullif(btrim(new.transcript),'') is null`：`delete from public.fupan_sources where lesson_id = new."_id";` 且 `update public.classroom_content_reviews set status = 'superseded', lease = null where lesson_id = new."_id" and status in ('pending','running','failed'); return new;`
    2. 若 `exists (select 1 from public.fupan_sources where lesson_id = new."_id")`：**直接 `return new;`**（锁定已有 `source_hash` 不变、不重入队、不触发 `superseded` 误杀在途复查）。
    3. 首次出现有效转写：计算 `h := encode(sha256(convert_to(coalesce(nullif(btrim(new."rawTranscript"),''), new.transcript),'UTF8')),'hex')`，写入 `fupan_sources`（`on conflict do nothing`），再按 `new."startAt" >= 1794326400000` 插入 `classroom_content_reviews`。
- **分拆 3 个只读查询契约（绕过 `fupan_current_reviews` `DISTINCT ON` 屏障、避免 TOAST 扫描与 v1 误隐藏）**：
  - 过滤主管排除的统一精确条件（**仅过滤 `result = 'dismiss'`，绝不照搬 `202611220003` 把 v1 `confirm`/`refer` 误隐藏**）：
    ```sql
    and coalesce(d.result, '') <> 'dismiss'
    and not (
      r.version = 2 and d.lesson_id is null and exists (
        select 1 from public.fupan_decisions prior
        where (prior.lesson_id, prior.source_hash, prior.version, prior.finding_id)
            = (r.lesson_id, r.source_hash, 1, f->>'id')
          and prior.result = 'dismiss'
      )
    )
    ```
  - 全部从 `classroom_lessons l` 出发（`l."teacherOpenId" = p_teacher and l."startAt" >= greatest(p_since, 1794326400000) and l."audioDeletedAt" is null and l.kind in ('lesson','adhoc')`，命中 `classroom_lessons_teacher_start_desc_idx`），`join fupan_sources` + `cross join lateral (... order by (status='done') desc, version desc limit 1)`，校验 `r.status = 'done'`、`jsonb_typeof(r.findings) = 'array'`、`(f->'teacher') = 'true'::jsonb`、`f->>'teacherType' in ('A','B','C')`、`f->>'id' not like 'rule-%'`：
    1. **列表 RPC `teacher_risk_lessons(p_teacher text, p_since bigint)`**：返回 `lessonId, student, course, kind, startAt, endAt, audioSec, items (jsonb: [{id, type}])`，**不碰 `transcript` / `rawTranscript` / `evidence` TOAST 字段**。
    2. **批量计数 RPC `teacher_risk_counts(p_teacher text, p_since bigint)`**：返回 `(lesson_id text, risk_count int)`，供 `/lessons` 并行调用。
    3. **单节白名单条目 RPC `teacher_risk_lesson_items(p_teacher text, p_lesson text, p_since bigint)`**（或服务端单节查 `classroom_lessons` 鉴权判 `410` 后调用）：仅返回该节 `source_hash` 与老师白名单条目 `{ id, type, evidence, keyLines }`。

### 2. 云函数 `classroom-api`

- `review/jobs.cjs`：分析前先读 `fupan_sources.source_hash`，在 `rawTranscript` 与 `transcript` 中按 `sha256` 匹配对应原文传给 `analyze({ ...doc, transcript: matched })`；若 `doc` 为 `meeting`/`merged`、无 `fupan_sources` 行、或两者 `sha256` 均不匹配（历史课二次编辑毒丸），**显式将待办行 `PATCH` 为 `status='superseded', lease=null`** 再返回 `{ status: "superseded" }`，彻底杜绝无限重试死循环。
- `review/analyze.cjs`：在 `verifyUrgent` + 去重后增加 `verifyForTeacher`（`Promise.allSettled` + `AbortController`、仅重试失败路 1 次、动态 `deadline`、`keyLines` 校验与四态 `usage.teacherReview`）。
- `index.ts`：
  - **删除 `saveTranscript` 中的冗余 `await sendReview(id)`**。
  - `piggyback()` 中不直接发 `sendReview`：在既有 `Promise.all` 加 1 个轻量 `hasDueReviews(now, exclude)` 探针（`AbortSignal.timeout(1200)`、`limit=1`、`pending` 强加 **2 分钟宽限期**、`running`/`failed` 按 `available_at <= now`），仅将布尔字段 `reviews: true` 塞进现有单次 `ride` 事件；`ride` 异步分支收到后调 `retryReviews(4)`（同样保留 `pending` 2 分钟宽限期）。
  - `/admin/login` 与 `adminCallback` 支持 `classroom_auth.next` 白名单透传。
  - 新增 `GET /admin/risks`、`GET /admin/risks/<id>`（严格 `teacherOpenId === admin.openId`、先鉴权再 `410`、按 `source_hash` 匹配原文切前后 5 句 + `> 11` 句拆段 + `differsFromEdited`、剩余保留期截断的音频签名）。
  - `listLessons`：将 `teacher_risk_counts(session.openId, Math.max(from - DAY, now - AUDIO_KEEP_MS))` 放进已有 `Promise.all` 与 `docs`/`adhoc`/`merged` 并行，带 3s 超时与降级，仅给本人录制的 `lesson`/`adhoc` 挂 `riskCount`。
- **上线一次性补跑脚本**（近 30 天且 `version >= 2`，约 99 节）：跳过 `usage->>'teacherReview' in ('ok','none')` 支持断点续跑；0 候选直接标 `"none"`；校验 `sha256(src) === review.source_hash` 防错位；按精确主键 `(lesson_id, source_hash, version)` + `status=eq.done` 或原子 SQL RPC 仅合入 `teacher`/`teacherType`/`keyLines`，不覆写既有字段。

### 3. 后台网页 `src/admin/` 与 `src/web/snapshot.ts`

- 新增 `#/risks`、`#/risks/<id>` 页面与导航项（位于「课程」下），完成 `#33` 全部路由守卫、`/admin/boot` `onList`、`state.next` 回跳、`refused: [403, 404, 410]`、禁旧快照、`routeSeq` 并发保护，以及全部 UI / 播放 / 色弱 / 窄屏 / 边界态。

### 4. 桌面 App（`src-tauri/` + `src/desktop/`）

- `Lesson` 仅增 `risk_count: i64`（不下发 `risk_url`），`keep_lesson_status` 同步保留；
- 新增 `open_risks(lesson_id: Option<String>)` 与 `fit_toast(height: f64)` 命令；
- 重构 `toast.html` / `toast.ts` / `engine.rs` / `main.ts`：6 类课型正确取 `l.title` / `l.student`、保留 `pause`/`updated`、12 秒悬停暂停自动收起、timer 取消防串杀、`copy_summary` Rust 端防空、多课确定性优先且不覆盖 `pause`、列表角标 + 详情独立 `#dk` 槽 + 顶栏与托盘入口。

## 已知限制

- 不新增后台定时轮询：老师未切回桌面主窗口时不会主动弹窗，但打开/刷新主窗口即可看到常驻提醒入口，网页「课堂回看」随时可查。
- 若总结早于并行复查完成，当次弹窗可能不带次数，点主窗口刷新按钮（走 `/lessons`）或打开网页端均可看到最新提醒。
- 校长那边没有新增提醒，紧急项要自己打开 `/fupan/` 才能看到。
- 转写可能把老师和学生认反，且抽查主要看误报；AI 一开始就没挑出来或只标「一般」的，不会提示老师。

## 测试

- **数据库与迁移**：单一触发器测试（首次写入、新课改转写、历史改过转写课再编辑、`kind` 切 `meeting`、清空转写重录、在途 `pending/running` 改转写不误杀 `superseded`）；`jobs.cjs` 毒丸自清理；v1 `confirm`/`refer` 对老师仍可见、v1/v2 `dismiss` 均被过滤；看不到他人/合课搭档/超 30 天/已删音课程；`EXPLAIN` 验证命中索引且列表 RPC 不扫 TOAST。
- **复查与流水线**：`Promise.allSettled` 单路失败仅重试失败路、`AbortController` 无泄漏、4 态 `usage.teacherReview`、3 票投票（全过、多数票、三票互异 `omit`、非法 `type` 判 `omit`）、`keyLines` 校验与回退、`piggyback` `pending` 2 分钟宽限期与 `ride` 补投。
- **接口与安全**：`state.next` 合法/非法值过滤与跨标签页回跳、主动退出清 hash、401 保留 hash、`L208` 非管理员老师进 `#/risks`、超管不切视角仅看本人、超管切视角、合课搭档越权 `404`（先于 `410`）、过期 `410` 不含数据且不读旧快照、30 天内已排除 `200 []`、音频签名 TTL 截断、`/lessons` 并行超时降级、断言响应体不含任何主管字段。
- **桌面 App 与前端**：6 类弹窗回归（含 `adhoc`/`meeting` 取 `l.title`）、有提醒复制 12 秒自动收起与悬停暂停、旧 timer 不杀新弹窗、`fit_toast` 高度与零闪跳、多课优先有提醒且不盖 `pause`、`copy_summary` Rust 防空、`open_risks(None / Some)` 域名与 ID 校验、`#dk` 槽不打断 `#dm` 输入光标、多段拆分 `> 11` 句、吸顶播放自动暂停与签名过期刷新、`localStorage` 按账号隔离及 `viewAs` 只读。
- 上线前在 Mac 和 Windows（含 150% DPI）真机各验收一次弹窗定位和点击穿透。

## 上线顺序

1. Council 评审通过（≥ 9.3 分），同步 Demo v4 供用户确认。
2. 基于最新 `origin/main` 开发并完成全部自动化测试与铁律检查。
3. 用户通知老师这个功能的用途。
4. 经用户同意后执行迁移、补跑近 30 天标记、部署云函数和网页，用非管理员老师账号验收。
5. 经用户同意后 App 发 0.1.26。

## 运维成本与性能优化

- **零新增定时器与轮询**：`piggyback()` 仅用顶层 `status=in.(pending,running,failed)&available_at=lte.` 命中 `classroom_content_reviews_due` 部分索引（< 0.2ms），复用既有单次 `ride` 事件和 DB 活跃格，不增加数据库唤醒点。
- **DeepSeek 复查提前剪枝（-40% Token）**：先跑第 1 路，若全部候选均非合法 `keep` 即直接短路（100% 数学等价，省掉 2/3 调用）；有 `keep` 时第 2、3 路并行且单路失败仅重试失败路。每月约 90 节候选课，调用量从 ~270 次降至 ~160 次。
- **PostgreSQL 部分索引剪枝（-90% 扫描与 JSONB 解压）**：新建部分索引 `classroom_content_reviews_teacher_risk_idx`（`where status = 'done' and findings @> '[{"teacher": true}]'::jsonb`，仅占全校课 < 9%），三个只读 RPC 均用 `@>` 提前剪枝，跳过 91% 无提醒课的 JSONB 展开与 `fupan_decisions` 连接。
- **网页端请求合并与零无效音频流量**：
  - 打开 `#/risks` 或直达 `#/risks/<id>` 合并进单次 `/admin/boot?risks=1`（把首屏 3 次串行请求压成 1 次，SCF/网关调用与重复鉴权直降 67%，且绝不写进本地旧快照）；
  - 同视角列表内切课复用内存 `rows`，少发 50% 请求；`/admin/risks` 支持 ETag 短包；
  - `<audio>` 采用 `preload="none"` + 用 `audioSec` 展示时长，仅点击播放/回听时加载 COS 音频，零无效音频流量。
- **App `/lessons` 并行无感**：`teacher_risk_counts` 走部分索引并与原有查询在同一 `Promise.all` 及同一个 5 分钟 DB 格里，不另计费。
- **排障与应急关停**：出问题先查 `classroom-api` 日志及 `usage.teacherReview`。要停掉，就让接口不返回 `riskCount` 并隐藏 tab，不用重发 App。
