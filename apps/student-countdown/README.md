# 学生倒计时

线上地址固定为 https://app.jsjy.asia/sc/ ，投在教室的电视上（现在用 HiBrowser，电视不能远程操作，页面必须打开即正确）。电视浏览器的内核、字体、视口都不定，页面这样应对：

- 只用 ES5，不用 CSS 变量和 flex gap 等新写法，transform/transition 带 `-webkit-` 前缀。
- 尺寸全用 rem（设计稿 1920×1080 上 1rem = 100px），脚本按视口宽高里较小的比例改根字号。所有盒子都不超过视口，16:9 正好铺满。不要再用「固定 1920px 画布 + transform 缩放」：HiBrowser 按没缩放的宽度排版，画面被放大、左边被切（12-12 实拍）。
- 大数字不用裁切窗口（里程表滚动）：电视字体字形比 1em 高，会露出相邻的数字（实拍「7」上面露出半个「8」）。
- 自带裁剪过的思源黑体（OFL）：电视系统字体没有粗体、字发虚。`scripts/subset-fonts.py` 从 `students.js` 和 `index.html` 收集用到的字生成 `web/fonts/`（约 80KB/字重，不进 Git，里面有名单用字）。

一屏一位学生的一门考试，每页 5 秒；同一学生的几门连着放，学生按各自最近一场排序。剩余天数按北京时间的日期差算，前一天显示「明天」，当天显示「今天」，7 天内数字变橙色，考完第二天自动不再播，全部考完显示「暂无考试」。遥控器左右键可手动翻页。

## 名单

- 真实名单在 `web/students.js`（已被 `.gitignore` 忽略，仓库公开，名字不进 Git），格式照 `web/students.example.js`；部署时随 `web/` 一起传。
- 只写姓名、科目（照准考证英文，如 `CHEMISTRY 1`）、日期、上午/下午。准考证上的出生日期、UCI 不录。
- 新一批准考证来了：改 `students.js` 再部署一次。

## 本机看 / 测试

- 直接打开 `web/index.html`；加 `?demo` 右下角出调场景按钮（7 天内、明天考、当天、全部考完），`?now=2027-01-07` 按北京时间这一天看。
- `npm test -w @jingshi/student-countdown` 测天数和排序。

## 部署

只从最新 main 的主目录部署（`deploy:web` 先跑 `scripts/deploy-preflight.mjs`；`students.js` 或 `web/fonts/` 不在就不传）。换名单或改了页面文字后先重新裁字体（要 `pip install fonttools brotli`），再传：

```bash
python3 apps/student-countdown/scripts/subset-fonts.py
PATH=/opt/homebrew/bin:$PATH npm run deploy:web -w @jingshi/student-countdown
```

纯静态，不调云函数，资源点只有静态托管流量。

电视上打开：`adb connect 192.168.1.22:5555 && adb shell am start -a android.intent.action.VIEW -d https://app.jsjy.asia/sc/`
