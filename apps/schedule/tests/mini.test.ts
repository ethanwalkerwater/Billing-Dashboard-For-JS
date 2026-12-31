import assert from "node:assert/strict";
import test from "node:test";
import { DAY, HOUR, monthRange, parseDate } from "../src/domain/time";
import { cardTime, snapshotFrom, visibleDays, monthAt, monthIndex, monthStrip, strip, weekIndex, weekSpan } from "../miniprogram/lib";

test("小程序切换周月不丢日期，首尾周不读取授权范围以外的月份", () => {
  for (const t of [parseDate("2026-12-23"), parseDate("2028-02-29")]) {
    const first = monthRange(monthAt(0, t))[0], end = monthRange(monthAt(6, t))[1];
    const weeks = strip(weekIndex(t), t, [], t);
    assert.equal(weekSpan(0, t)[0], first);
    assert.equal(weekSpan(weeks.length - 1, t)[1], end);
    for (let d = first; d < end; d += DAY) {
      const i = weekIndex(d, t), [a,b] = weekSpan(i, t);
      assert.ok(d >= a && d < b && a >= first && b <= end);
      const w = strip(i, t, [], d), m = monthIndex(d, t);
      assert.ok(w[i].days.some(x => x.d === d && x.sel && !x.out));
      assert.ok(monthStrip(m, t, [], d)[m].days.some(x => x.d === d && x.sel));
    }
  }
});

test("小程序只传三页日期，取消课不计数，翻到新页后保留选中日期、待确认和冲突标记", () => {
  const t = parseDate("2026-12-23"), d = parseDate("2027-01-05");
  const lessons = [{ startsAt: d }, { startsAt: d, cancelled: true }];
  const soft = [{ startsAt: d + DAY }], conflicts = new Set([d]);
  for (const pages of [strip(weekIndex(d,t), t, lessons, d, soft, conflicts), monthStrip(monthIndex(d,t), t, lessons, d, soft, conflicts)]) {
    assert.equal(pages.filter(p => p.days.length).length, 3);
    const days = pages.flatMap(p => p.days.filter(x => !x.out));
    assert.ok(days.some(x => x.sel && x.count === 1 && x.bad));
    assert.ok(days.some(x => x.d === d + DAY && x.wait));
  }
});

test("小程序首次打开不发起登录，隐私指引和可选日历均独立于会话", async () => {
  const { buildSync } = await import("esbuild");
  const { runInNewContext } = await import("node:vm");
  let app: any, page: any, opened = 0, message = "";
  const wx = {
    getStorageSync: () => "", getWindowInfo: () => ({ statusBarHeight: 30, windowWidth: 375 }),
    getMenuButtonBoundingClientRect: () => ({ top: 36, height: 32, left: 280 }),
    openPrivacyContract: () => opened++,
    showActionSheet: (o: any) => o.success({ tapIndex: o.itemList.indexOf("隐私保护指引") }),
    addPhoneCalendar: (o: any) => o.fail({ errMsg: "addPhoneCalendar:fail auth deny" }),
  };
  function load(path: string) {
    const js = buildSync({ entryPoints: ["miniprogram/" + path + ".ts"], bundle: true, write: false,
      define: { __DEMO__: "false", __API__: '""' } }).outputFiles[0].text;
    runInNewContext(js, { wx, App: (a: any) => app = a, getApp: () => app,
      Page: (p: any) => page = p });
    if (page) page.setData = (data: object) => Object.assign(page.data, data);
  }
  load("app");
  app.onLaunch();
  load("pages/index/index");
  page.onLoad();
  assert.equal(page.data.state, "out");
  assert.equal(page.data.busy, false);
  page.privacy();
  load("pages/home/index");
  page.out();
  assert.equal(opened, 2);
  page.lesson = { title: "模拟课程", startsAt: 1000, endsAt: 2000 };
  page.say = (s: string) => message = s;
  page.calendar();
  assert.match(message, /可继续查看课表/);
});

test("小程序跨年续课保留原记录，零点结束不续，按视图起点和授权范围补读", () => {
  const day = parseDate("2027-01-01"), earliest = parseDate("2026-10-01");
  assert.equal(snapshotFrom(day, day), day - DAY);
  assert.equal(snapshotFrom(day + DAY, day), day + DAY);
  assert.equal(snapshotFrom(earliest, day), earliest);
  const e = { startsAt: day - HOUR / 2, endsAt: day + HOUR };
  const days = visibleDays([e, { ...e, endsAt: day }], day - DAY, day + DAY);
  assert.equal(days[0].list.length, 2);
  assert.deepEqual(days[1].list, [e]);
  assert.equal(days[1].list[0], e);
  assert.deepEqual(cardTime(e, day), { a: "续至", b: "01:00" });
  assert.deepEqual(cardTime(e, day - DAY), { a: "23:30", b: "次日\n01:00" });
});
