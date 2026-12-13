// 倒计时的日期计算。电视浏览器约 Chrome 66，只用 ES5。
(function (root) {
  var DAY = 864e5;
  var WEEK = '日一二三四五六';

  // 北京时间的「今天」，以 UTC 零点的毫秒数表示
  function bjToday(nowMs) {
    var d = new Date(nowMs + 8 * 3600e3);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  }

  function dayMs(date) {
    var p = date.split('-');
    return Date.UTC(+p[0], p[1] - 1, +p[2]);
  }

  function daysLeft(date, nowMs) {
    return Math.round((dayMs(date) - bjToday(nowMs)) / DAY);
  }

  function dateLabel(ms) {
    var d = new Date(ms);
    return (d.getUTCMonth() + 1) + '月' + d.getUTCDate() + '日 周' + WEEK[d.getUTCDay()];
  }

  // 还没考完的场次（当天仍显示）。按学生连着放：学生按各自最近一场排，同一学生内按日期、上午先于下午
  function upcoming(exams, nowMs) {
    var list = exams
      .map(function (e) {
        return { name: e.name, subject: e.subject, date: e.date, session: e.session, days: daysLeft(e.date, nowMs), when: dateLabel(dayMs(e.date)) + ' ' + e.session };
      })
      .filter(function (e) { return e.days >= 0; });
    function key(e) { return e.date + (e.session === '下午' ? '1' : '0'); }
    var first = {};
    list.forEach(function (e) { if (!first[e.name] || key(e) < first[e.name]) first[e.name] = key(e); });
    function cmp(a, b) { return a < b ? -1 : a > b ? 1 : 0; }
    return list.sort(function (a, b) {
      return cmp(first[a.name], first[b.name]) || cmp(a.name, b.name) || cmp(key(a), key(b));
    });
  }

  var api = { bjToday: bjToday, daysLeft: daysLeft, dateLabel: dateLabel, upcoming: upcoming };
  root.Days = api;
})(this);
