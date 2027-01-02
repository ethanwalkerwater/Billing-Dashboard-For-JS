import test from "node:test";
import assert from "node:assert/strict";
import * as L from "../src/server/logic";
import { timedLines } from "../src/transcript-coverage";
import { extractArchive, writeReport } from "../functions/classroom-api/index";
import { ReportRun, NeedMoreTime, ReviewRequired, type RunState } from "../functions/classroom-api/report-run";
import { requiredTopics, topicCovered, requiredTopicAnchors } from "../src/server/report-evidence";

const fmt = (s: number) => Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
const topics = ["条件概率", "正态分布", "力矩"];
const transcript = Array.from({ length: 494 }, (_, i) => {
  const t = 4008 + Math.floor(i * 5100 / 494);
  return `[老师 ${fmt(t)}-${fmt(t + 8)}] ${i >= 492 ? "打印练习" : topics[Math.floor(i / 165)] + "例题讲解"}`;
}).join("\n");
const segments = Array.from({ length: 9 }, (_, i) => {
  const focus = topics[Math.floor(i / 3)];
  return { start: fmt(4008 + i * 570), end: fmt(4008 + (i + 1) * 570), kind: "讲题", title: focus, detail: focus + "例题讲解", focus };
});
const parse = (s = segments) => L.parseArchive(JSON.stringify({ segments: s }), transcript);
const meta = { student: "学生", course: "数学", teacher: "老师", monthDay: "1月1日" };
const prompts = L.withStyle(L.DEFAULT_PROMPTS, { parent: "给家长写一封信" });
const good = () => ({
  parentSummary: "本次学习了条件概率、正态分布和力矩。",
  report: { topic: "数学", lead: "例题", content: ["讲解条件概率、正态分布和力矩的例题"],
    mastery: [{ name: "条件概率", status: "本课已学习", evidence: "老师讲解例题", time: "66:48" }],
    performance: "听讲", issue: { title: "注意条件", fix: "检查" }, review: "复习" },
});
const write = (data: ReturnType<typeof good>) => L.writeSummary(async () => JSON.stringify(data), meta, parse(), prompts, [transcript]);

test("494 句全部归入时间轴，重复课尾标题、错引原文或误判闲聊均须拦截", () => {
  assert.throws(() => parse(segments.map(s => ({ ...s, title: "打印练习", detail: "打印练习", focus: "打印练习" }))), /依据|原话/);
  assert.throws(() => parse(segments.map((s,i) => i < 6 ? { ...s, kind: "课堂交流" } : s)), /漏|教学/);
  assert.throws(() => parse(segments.map(s => ({...s, title:"打印练习", detail:"打印练习"}))), /依据|原话/);
});
test("两份正文独立验收，真实教师时间不能证明学生掌握", async () => {
  await write(good());
  for (const field of ["parent", "report", "both", "role"]) {
    const data = good();
    if (field === "parent" || field === "both") data.parentSummary = "本节完成打印练习。";
    if (field === "report" || field === "both") data.report.content = ["打印练习"];
    if (field === "role" || field === "both") data.report.mastery = [{ name:"打印练习", status:"基本掌握", time:"151:37", evidence:"学生独立打印" }];
    await assert.rejects(write(data), /正文|学生/);
  }
});
test("四块同时异常不扩散到 16 个请求", async () => {
  const t = Array.from({length:600},(_,i)=>`[学生 ${fmt(i*10)}-${fmt(i*10+8)}] 第${i}题`).join("\n");
  let calls=0, active=0, peak=0;
  await assert.rejects(extractArchive(t, prompts, async m => {
    const lines=timedLines(m[0].content);
    calls++;
    peak=Math.max(peak,++active);
    await new Promise(r=>setTimeout(r,2));
    active--;
    return JSON.stringify({segments:[{start:fmt(lines[0].start),end:fmt(lines.at(-1)!.end),kind:"练习",title:"练习",detail:"课堂讲题"}]});
  }), /待核对.*第 1 块.*细分.*第 4 块.*细分/);
  assert.deepEqual([calls,peak],[8,4]);
});

test("单份漏项也要两份一起重写，禁止把首稿结论与二稿混用", async () => {
  for (const field of ["parentSummary", "report"] as const) {
    const broken = good();
    broken.parentSummary += "首稿结论。";
    broken.report.performance = "首稿结论。";
    if (field === "parentSummary") broken.parentSummary = "今天只练习了打印。";
    else broken.report.content = ["打印"];
    for (const partial of [true,false]) {
      let calls = 0;
      const result = L.writeSummary(async m => {
        if (++calls === 1) return JSON.stringify(broken);
        assert.match(m.at(-1)!.content, /正文缺少.*完整 JSON/);
        assert.doesNotMatch(JSON.stringify(m),/首稿结论/);
        return JSON.stringify(partial ? { [field]: good()[field] } : good());
      }, meta, parse(), prompts, [transcript]);
      if (partial) await assert.rejects(result, /缺少 (report|parentSummary)/);
      else {
        const out = await result;
        assert.equal(out.parentSummary, good().parentSummary);
        assert.equal(out.report.performance, good().report.performance);
      }
      assert.equal(calls, 2);
    }
  }
});
test("同秒师生发言按原词区分，应声和教师示范均不能证明学生独立完成", async () => {
  const source = transcript.replace("条件概率例题讲解", "条件概率例题讲解，分母是多少\n[学生 66:48-66:49] 分母是五\n[学生 66:48-66:50] 嗯");
  for (const quote of ["分母是五","例题讲解","嗯","编造"]) {
    const data = good();
    Object.assign(data.report.mastery[0], { status:"基本掌握", evidence:"条件概率计算", quote });
    const result = L.writeSummary(async () => JSON.stringify(data),meta,parse(),prompts,[source]);
    if (quote === "分母是五") assert.ok(!("quote" in (await result).report.mastery[0]));
    else await assert.rejects(result,/学生/);
  }
});
test("同一知识点贯穿长课只写一次，家长可以省略短例题，合并时不能漏短课", async () => {
  const a = parse();
  const one = segments.map(s => ({...s,focus:"力矩",title:"力矩",detail:"力矩讲解"}));
  const source = transcript.replaceAll("条件概率","力矩").replaceAll("正态分布","力矩");
  const data = good();
  data.parentSummary = "今天学习力矩。";
  data.report.content = ["力矩练习"];
  data.report.mastery[0].name = "力矩";
  const single = L.parseArchive(JSON.stringify({segments:one}),source);
  await L.writeSummary(async () => JSON.stringify(data),meta,single,prompts,[source]);
  const short = "[老师 00:00-01:00] 分式约分";
  const other = L.parseArchive(JSON.stringify({segments:[{ start:"00:00",end:"01:00",kind:"讲解",title:"分式约分",focus:"分式约分" }]}),short);
  const merged = L.mergeArchives([a,other].map((archive,i) => ({archive,lessonId:String(i),recStart:0,plan:7200})));
  await assert.rejects(L.writeSummary(async () => JSON.stringify(good()), meta, merged, prompts, [transcript,short]), /分式约分/);
});
test("跨续跑只补未完成块，写作和归章各可补发一次", async () => {
  let saved: RunState | undefined;
  let calls = 0;
  const extract: L.Chat = async m => {
    const lines = timedLines(m[0].content);
    if (++calls === 2) throw Error("429");
    const segments = [];
    for (let i=0;i<lines.length;i+=30) {
      const group=lines.slice(i,i+30);
      const title = topics.find(t=>group[0].text.includes(t))!;
      segments.push({kind:"讲题",title,focus:title,start:fmt(group[0].start),end:fmt(group.at(-1)!.end)});
    }
    return JSON.stringify({segments});
  };
  const save = async (s: RunState) => { saved=structuredClone(s); };
  await assert.rejects(new ReportRun("one",null,save,()=>calls ? 0 : 120000).extract(transcript,prompts,extract),NeedMoreTime);
  assert.equal(Object.keys(saved!.blocks).length,3);
  const run = new ReportRun("one",saved,save);
  await run.extract(transcript,prompts,extract);
  assert.equal(calls,5);
  const model = run.model("writing",async()=>{ if (++calls===6) throw Error("503"); return "ok"; });
  await model([]);
  const chapter = new ReportRun("one",saved,save).model("chapters",async()=> { calls++; throw Error("429"); });
  await assert.rejects(chapter([]),/待核对.*429/);
  assert.equal(calls,9);
  assert.deepEqual(new ReportRun("changed",saved).state.blocks,{});
});
test("非空转写行未能解析时禁止模型调用", async () => {
  await assert.rejects(extractArchive(transcript+"\n漏了时间的教学内容",prompts,async()=>assert.fail("不应调用")),/未归入/);
});

test("分散的英文和日常疑问不足以把闲聊判成漏课", () => {
  const lines = Array.from({length:20},(_,i) => `[老师 ${fmt(i*25)}-${fmt(i*25+8)}] ${i===2 ? "hello" : i>15 ? "为什么" : "闲聊"}`).join("\n");
  const raw = JSON.stringify({segments:[{kind:"课堂交流",start:"00:00",end:"09:00",title:"闲聊"}]});
  assert.doesNotThrow(()=>L.parseArchive(raw,lines));
  assert.throws(()=>L.parseArchive(raw,lines.replaceAll("闲聊","条件概率例题讲解")),/教学/);
});

test("不能用学生明确表示不会的回答证明已掌握", async () => {
  const source = "[老师 00:00-00:15] 条件概率例题讲解\n[学生 00:16-00:20] 我不知道。";
  const a = L.parseArchive(JSON.stringify({segments:[{kind:"讲解",start:"00:00",end:"00:20",title:"条件概率",focus:"条件概率"}]}),source);
  const data = good();
  Object.assign(data.report.mastery[0], {time:"00:16",quote:"我不知道",status:"基本掌握",evidence:"独立完成条件概率计算"});
  await assert.rejects(L.writeSummary(async()=>JSON.stringify(data),meta,a,prompts,[source]),/学生/);
  Object.assign(data.report.mastery[0], {quote:"为什么要改变分母"});
  await assert.rejects(L.writeSummary(async()=>JSON.stringify(data),meta,a,prompts,[source.replace("我不知道。","为什么要改变分母？")]),/学生提问/);
});

test("学生在条件概率的回答不能证明独立完成力矩，知识点名称也检查联系方式", async () => {
  const source = "[老师 00:00-00:10] 条件概率的分母是多少\n[学生 00:12-00:20] 分母是五\n[老师 10:00-19:59] 力矩讲解";
  const archive = L.parseArchive(JSON.stringify({segments:[
    {kind:"讲题",start:"00:00",end:"10:00",title:"条件概率",focus:"条件概率"},
    {kind:"讲题",start:"10:00",end:"20:00",title:"力矩",focus:"力矩"},
  ]}),source);
  const data = good();
  Object.assign(data.report.mastery[0], {time:"00:12",quote:"分母是五",status:"基本掌握",evidence:"学生回答分母是五"});
  const call = () => L.writeSummary(async()=>JSON.stringify(data),meta,archive,prompts,[source]);
  data.parentSummary = "学生独立完成条件概率。老师讲解力矩。";
  await call();
  data.report.performance = "学生独立完成力矩";
  await assert.rejects(call(),/学生/);
  data.report.performance = "认真听讲";
  data.parentSummary = "复习条件概率。学生独立完成力矩。";
  await assert.rejects(call(),/学生/);
  data.parentSummary = "复习条件概率和力矩。";
  data.report.mastery[0].name = "条件概率13800000000";
  await assert.rejects(call(),/联系方式/);
  assert.throws(()=>L.assembleReport(L.parseSummary(JSON.stringify(data),[]).report,archive,"{}"),/联系方式/);
  const [chapter] = L.buildChapters("{}",archive,["条件概率","力矩"]);
  assert.deepEqual([chapter.real,chapter.point],[1200,"课堂学习"]);
});

test("超长原句跨两种预算仍关联同一源行，保留尾片教学原词", async () => {
  for (const [seconds,max] of [[10801,40000],[7200,120000]]) {
    const source = "[老师 00:00-10:00] 条件概率" + "举例".repeat(max/2) + "力矩";
    let count = 0;
    const a = await extractArchive(source,prompts,async m=>{
      const [line] = timedLines(m[0].content);
      const focus = line.text.includes("条件概率") ? "条件概率" : "力矩";
      count++;
      return JSON.stringify({segments:[{start:"00:00",end:"10:00",kind:"讲题",focus,title:focus}]});
    },seconds);
    assert.equal(count,2);
    assert.equal(a.segments.length,1);
    const [tail] = a.segments[0].continuations!;
    assert.equal(tail.line,1);
    assert.equal(tail.focus,"力矩");
    assert.ok(tail.offset>0);
    const raw = L.learningDialogue(a,[source]);
    assert.equal(timedLines(raw).length,1);
    assert.match(raw,/条件概率.*力矩/);
    assert.ok(raw.length<=60000);
  }
});

test("四块健康共六次，坏一块共七次，全坏纠错后写作和归章仍能重试并修正", async () => {
  for (const bad of [0,1,4]) {
    let requests=0, writing=0, chapters=0, n=0;
    const run=new ReportRun();
    const model:L.Chat=async m=>{
      requests++;
      const prompt=m[0].content;
      if (prompt.includes("切成环节")) {
        if (requests<=bad) return "{}";
        if (requests>4) assert.match(prompt,/注意：segments/);
        const lines=timedLines(prompt);
        const rows=[];
        for(let i=0;i<lines.length;i+=30){
          const group=lines.slice(i,i+30);
          const focus=topics.find(t=>group[0].text.includes(t));
          rows.push({start:fmt(group[0].start),end:fmt(group.at(-1)!.end),kind:"讲解",title:focus,focus});
        }
        return JSON.stringify({segments:rows});
      }
      if (prompt.includes("归成")) {
        chapters++;
        if (bad===4) {
          if (chapters===2) throw Error("503");
          return JSON.stringify({chapters:[{from:0,to:0,cat:"例题精讲",title:"条件概率例题",point:"条件概率"}]});
        }
        return JSON.stringify({chapters:Array.from({length:8},(_,i)=>({
          from:Math.floor(i*n/8),to:Math.floor((i+1)*n/8)-1,cat:"例题精讲",title:"讲解例题",point:"条件概率",
        }))});
      }
      writing++;
      if (bad===4 && writing===1) return "{}";
      return JSON.stringify(good());
    };
    const a=await run.extract(transcript,prompts,model);
    n=a.segments.length;
    const out=await writeReport(meta,a,prompts,model,[transcript],run);
    assert.equal(out.parentSummary,good().parentSummary);
    assert.deepEqual([requests,writing,chapters],bad===4 ? [12,2,2] : [6+bad,1,1]);
    if (bad===4) {
      assert.equal(out.report.chapters?.[0].title,"条件概率例题");
      assert.ok(Object.values(run.state.tries).every(v=>v===2));
    }
  }
});

test("老师讲题错分为交流，学生应声不能充抵前窗学习证据", () => {
  const rows = Array.from({length:20},(_,i) => ({
    start:fmt(i*30), end:fmt(i*30+30), kind:i%2?"练习":"课堂交流", title:i%2?"应声":"讨论",
  }));
  const source = rows.map((r,i)=>"["+(i%2?"学生":"老师")+" "+r.start+"-"+r.end+"] "+(i%2?"嗯":"条件概率例题讲解"))
    .concat("[老师 10:00-12:00] 力矩讲解").join("\n");
  const last = { start:"10:00",end:"12:00",kind:"讲解",title:"力矩" };
  assert.throws(()=>L.parseArchive(JSON.stringify({segments:[...rows,last]}),source), /第 1 个十分钟窗/);
  const a=L.parseArchive(JSON.stringify({segments:[{start:"00:00",end:"10:00",kind:"讲解",title:"条件概率"},last]}),source);
  assert.equal(a.segments[0].line,1);
});

test("知识点不能偷偷写掌握，提问须命中同秒学生原话",async()=>{
  const data=good();
  for (const name of ["学生已掌握条件概率","学生掌握了条件概率"]) {
    data.report.mastery[0].name=name;
    await assert.rejects(write(data),/学生/);
  }
  data.report.mastery[0].name="条件概率";
  const teacher="条件概率怎么计算？", student="为什么要改变分母？";
  Object.assign(data.report,{questions:[teacher,student].map(text=>({time:"00:00",text,answer:"重新确定样本空间"}))});
  for(const extra of ["","\n[学生 00:00-00:05] "+student]){
    const source="[老师 00:00-00:05] "+teacher+extra;
    const a=L.parseArchive(JSON.stringify({segments:[{start:"00:00",end:"00:05",kind:"讲解",title:"条件概率"}]}),source);
    const out=await L.writeSummary(async()=>JSON.stringify(data),meta,a,prompts,[source]);
    assert.deepEqual(out.report.questions?.map(q=>q.text),extra?[student]:[]);
  }
});

test("家长总结、知识点、作业拦截连续和分隔号码",async()=>{
  for(const phone of ["13800000000","138-0000-0000","138 0000 0000","１３８－００００－００００"]){
    const data=good();
    await assert.rejects(write({...data,parentSummary:data.parentSummary+"课后联系 "+phone}),/联系方式/);
    data.report.mastery[0].name+=" "+phone;
    await assert.rejects(write(data),/联系方式/);
    const a=parse();
    a.facts=[{type:"作业",time:4010,text:"课后联系 "+phone}];
    assert.throws(()=>L.assembleReport(L.parseSummary(JSON.stringify(good()),[]).report,a,"{}"),/联系方式/);
  }
});
test("纯教师讲解的章节不能新增学生独立完成的判断", async () => {
  const {writeReport}=await import("../functions/classroom-api/index");
  const source="[老师 00:00-05:00] 力矩讲解";
  const archive=L.parseArchive(JSON.stringify({segments:[{kind:"讲解",title:"力矩",start:"00:00",end:"05:00"}]}),source);
  const data=good();
  data.parentSummary="本课学习力矩。";
  data.report.content=["老师讲解力矩"];
  data.report.mastery[0].name="力矩";
  let calls=0;
  const out=await writeReport(meta,archive,prompts,async()=>JSON.stringify(++calls===1 ? data : {
    chapters:[{from:0,to:0,title:"学生独立完成力矩计算",cat:"例题精讲",point:"力矩"}],
  }),[source]);
  assert.equal(calls,2);
  assert.equal(out.report.chapters?.[0].title,"力矩");
  assert.equal(out.parentSummary,data.parentSummary);
  assert.deepEqual(out.report.content,data.report.content);
});

test("默认版式只有第一段学习内容能证明家长总结覆盖主题", async () => {
  for (const section of [1, 2, 4]) {
    const archive = parse();
    const data = good();
    const topics = "条件概率、正态分布和力矩";
    const homework = section === 4 ? "复习" + topics : "复习例题";
    archive.facts = [{ time: 9000, type: "作业", text: homework }];
    data.parentSummary = [
      "1️⃣ 本节学习内容\n学习" + (section === 1 ? topics : "例题"),
      "2️⃣ 课堂表现与掌握情况\n听讲并记录" + (section === 2 ? topics : "步骤"),
      "3️⃣ 后续建议\n先核对符号。",
      "4️⃣ 课后任务\n" + homework,
    ].join("\n\n");
    const result = L.writeSummary(async () => JSON.stringify(data), meta, archive, L.DEFAULT_PROMPTS, [transcript]);
    if (section === 1) assert.match((await result).parentSummary, /1️⃣ 本节学习内容\n学习条件概率/);
    else await assert.rejects(result, /家长总结正文缺少.*条件概率/);
  }
});

const bilingual = [
  { focus:"balance of payments", speech:["balance payment"] },
  { focus:"barriers to entry", speech:["barriers entry"] },
  { focus:"Regressive tax", speech:["Regressive","tax"] },
  { focus:"excise duty", speech:["exces duty"], quote:"exces duty" },
  { focus:"supply-side policies", speech:["supply, side policies"] },
];
const longLesson = bilingual.flatMap(({speech},i) => Array.from({length:5},(_,j) => {
  const start = i*1500 + j*300;
  return `[老师 ${fmt(start)}-${fmt(start+30)}] ${speech[j] ?? "请继续听讲"}`;
})).join("\n");
function block(prompt: string, overlap = false) {
  const start = timedLines(prompt)[0].start;
  const {focus, quote} = bilingual[start/1500];
  return JSON.stringify({segments:[{
    start:fmt(start), end:fmt(overlap ? 7500 : start+1500), kind:"讲解", title:"经济学", detail:focus, focus, quote,
  }]});
}

test("五块双语课逐段和拼接都能定位，必写主题只保留规范术语", async () => {
  const run = new ReportRun();
  const a = await run.extract(longLesson, prompts, async m=>block(m[0].content));
  assert.equal(Object.keys(run.state.blocks).length,5);
  assert.deepEqual(a.segments.map(s=>s.line),[1,6,11,16,21]);
  assert.deepEqual(requiredTopics(a).parent,bilingual.map(t=>t.focus));
  assert.doesNotMatch(JSON.stringify(a),/quote|exces duty/);
  assert.equal(a.rules,L.ARCHIVE_RULES);
});

function segment(speech: string[], focus: string, quote = "", title = focus, kind = "讲解") {
  const text = speech.map((t,i)=>`[学生 ${fmt(i)}-${fmt(i+1)}] ${t}`).join("\n");
  return L.parseArchive(JSON.stringify({segments:[{kind,start:"00:00",end:"01:00",focus,quote,title}]}), text).segments[0];
}

test("英文术语不能跨私事、跨无关发言，或用近形词和错引替代", () => {
  for (const [a,b] of [["macro","micro"],["import","export"],["inflation","deflation"],["excise","exercise"],["momentary","monetary"]]) {
    assert.throws(()=>segment([a+" tax"],b+" tax",a+" tax"),/原话未命中/);
  }
  assert.equal(segment(["macro-economics"],"macroeconomics").line,1);
  assert.equal(segment(["indirect taxes"],"indirect tax").line,1);
  assert.equal(segment(["government tariffs"],"tariff").line,1);
  assert.equal(segment(["export subsidies"],"subsidy").line,1);
  assert.equal(segment(["Exces duty"],"excise duty","exces duty").line,1);
  assert.equal(segment(["market monoply"],"monopoly","monoply").line,1);
  assert.equal(segment(["cost-push infaltion"],"inflation","infaltion").line,1);
  assert.equal(segment(["market equilibirum"],"equilibrium","equilibirum").line,1);
  assert.equal(segment(["verticalbackwards"],"vertical backwards","verticalbackwards").line,1);
  assert.equal(segment(["perceptualperceptual map"],"perceptual map").line,1);
  assert.equal(segment(["Product centriccustomer centric"],"Product centric").line,1);
  assert.equal(segment(["One 10th of the one fifth"],"one tenth").line,1);
  assert.equal(segment(["一条 common 的","A X 线段"],"common AX").line,1);
  assert.equal(segment(["比较它不同的材料的三个设计的区别"],"材料区别").line,1);
  assert.equal(segment(["From the five expressions below are simplified."],"five expressions below are simplified").line,1);
  assert.equal(segment(["Requirement for effective segmentation"],"Requirement for effective segmentation").line,1);
  assert.equal(segment(["先把这个marketing information和intelligence"],"marketing information和intelligence").line,1);
  assert.throws(()=>segment(["exces duty"],"excise duty"),/原话未命中/);
  assert.throws(()=>segment(["exces dutyfree"],"excise duty","exces duty"),/原话未命中/);
  assert.throws(()=>segment(["import duty"],"excise duty","exces duty"),/原话未命中/);
  assert.throws(()=>segment(["加我微信 exces duty"],"excise duty","exces duty"),/原话未命中/);
  for (const middle of ["午饭","加我微信","嗯"]) {
    assert.throws(()=>segment(["Regressive",middle,"tax"],"Regressive tax"),/原话未命中/);
  }
  // 解耦 title/detail 与 focus 的逐字复制：忠实翻译/改写应通过，空泛打印模板仍须拦截
  assert.equal(segment(["Regressive tax"],"Regressive tax","","累退税").line,1);
  assert.equal(segment(["government spending"],"government spending","","政府支出与净出口").line,1);
  assert.equal(segment(["宏观目标的冲突"],"宏观目标的冲突","","宏观目标冲突").line,1);
  assert.equal(segment(["paper one"],"paper one","","Paper 1 考试安排").line,1);
  assert.throws(()=>segment(["Regressive tax"],"Regressive tax","","打印练习"),/过于空泛|依据/);
  assert.throws(()=>segment(["打印练习"],"打印练习"),/原话未命中/);
  assert.throws(()=>segment(["打印试卷"],"打印试卷"),/原话未命中/);
});

test("起点容差与块级孤立容错：少量边界偏移和单块孤立偏差不打翻整块，防绕过底线不退化", () => {
  // 起点向前 5 秒容差
  const shifted = "[老师 00:00-00:04] government spending\n[老师 00:05-00:30] 展开分析";
  const a1 = L.parseArchive(JSON.stringify({segments:[
    {kind:"课前",start:"00:00",end:"00:05",title:"开场"},
    {kind:"讲解",start:"00:05",end:"00:30",focus:"government spending",title:"政府支出"},
  ]}), shifted);
  assert.equal(a1.segments[1].line, 1);

  // 4 个环节里 1 个孤立未命中：剥离该环节 focus，其余 3 个正常通过
  const fourText = [
    "[老师 00:00-01:00] 条件概率例题",
    "[老师 01:00-02:00] 正态分布曲线",
    "[老师 02:00-03:00] 力矩平衡分析",
    "[老师 03:00-04:00] 展示实物结构",
  ].join("\n");
  const a2 = L.parseArchive(JSON.stringify({segments:[
    {kind:"讲解",start:"00:00",end:"01:00",focus:"条件概率",title:"条件概率"},
    {kind:"讲解",start:"01:00",end:"02:00",focus:"正态分布",title:"正态分布"},
    {kind:"讲解",start:"02:00",end:"03:00",focus:"力矩",title:"力矩平衡"},
    {kind:"讲解",start:"03:00",end:"04:00",focus:"cable grip",title:"实物演示"},
  ]}), fourText);
  assert.equal(a2.segments[3].focus, undefined);
  assert.equal(a2.segments[3].line, undefined);

  // 反例 1：49 句条件概率 + 最后 1 句打印试卷，全段绑定打印试卷必须拦截
  const tailAttack = Array.from({length:50},(_,i)=>`[老师 ${fmt(i*12)}-${fmt(i*12+8)}] ${i===49 ? "打印试卷" : "条件概率例题讲解"}`).join("\n");
  assert.throws(()=>L.parseArchive(JSON.stringify({segments:[{kind:"讲解",start:"00:00",end:"10:00",focus:"打印试卷",title:"打印试卷"}]}), tailAttack), /原话未命中|教学/);

  // 反例 2：40 分钟经济学内容全错分为空 focus 的学习规划，必须拦截
  const econ40 = Array.from({length:40},(_,i)=>`[老师 ${fmt(i*60)}-${fmt(i*60+20)}] 讲解 inflation 与供给需求市场平衡`).join("\n");
  assert.throws(()=>L.parseArchive(JSON.stringify({segments:Array.from({length:4},(_,i)=>({
    kind:"学习规划",start:fmt(i*600),end:fmt((i+1)*600),focus:"",title:"学习安排",
  }))}), econ40), /教学|依据/);
});

test("安静做题和无学科教学信号的规划可不填 focus，两句教学信号时仍需原话", () => {
  const assent = ["嗯","好的。","哦","是的","嗯","OK","对","好"];
  assert.equal(segment(assent,"","","安静做题","练习").focus,undefined);
  const noisyPractice = ["这个","等一下","然后呢","那个题","嗯那个","我看看"];
  assert.equal(segment(noisyPractice,"","","安静做题","练习").focus,undefined);
  const plan = ["明天上课吗","这周先复习","记得安排时间"];
  assert.equal(segment(plan,"","","学习安排","学习规划").line,undefined);
  assert.equal(segment(plan,"条件概率","","条件概率","学习规划").focus,undefined);
  for (const kind of ["学习规划","练习"]) {
    assert.throws(()=>segment(["讲解条件概率","再计算条件概率"],"","","学习安排",kind),/原话未命中/);
  }
});

test("Step 2 双语改写与规范表达通过，虚构知识点、单字引用、同义夸大与邮箱/重试泄露隐私须拦截", async () => {
  const src = [
    "[老师 00:00-05:00] government spending 影响 AD",
    "[学生 05:00-05:10] 提高公共开支可以拉动需求",
    "[学生 05:11-05:15] 我先喝水",
    "[老师 06:00-10:00] 复习 paper one 题型",
    "[老师 10:00-15:00] BX 和 XD 的 ratio 关系",
  ].join("\n");
  const a = L.parseArchive(JSON.stringify({segments:[
    {kind:"讲解",start:"00:00",end:"06:00",focus:"government spending",title:"政府支出与总需求",detail:"说明政府支出增加使AD右移"},
    {kind:"讲题",start:"06:00",end:"10:00",focus:"paper one",title:"Paper 1 题型梳理",detail:"核对Paper 1作答要求"},
    {kind:"讲题",start:"10:00",end:"15:00",focus:"BX 和 XD 的 ratio",title:"向量比值关系",detail:"分析BX与XD的比值关系"},
  ]}), src);
  const valid = () => ({
    parentSummary: "本课学习了政府支出、Paper 1 题型以及 BX 与 XD 的比值关系，学生还未独立完成全部推导。",
    report: {
      topic: "经济与向量", lead: "掌握核心思路",
      content: ["讲解政府支出对总需求的影响", "梳理 Paper 1 题型及 BX 与 XD 的比值关系"],
      mastery: [{ name: "政府支出", status: "基本掌握", evidence: "说明提高公共开支可拉动需求", time: "05:00", quote: "提高公共开支" }],
      performance: "能够配合思考，部分综合题还未独立完成", issue: { title: "审题", fix: "先标条件" }, review: "复习笔记",
    },
  });
  await L.writeSummary(async () => JSON.stringify(valid()), meta, a, prompts, [src]);

  // 虚构知识点（即使是「本课已学习」）必须拦截
  const hallucinated = valid();
  hallucinated.report.mastery.push({ name: "量子隧穿效应", status: "本课已学习", evidence: "老师讲解", time: "00:00", quote: "" });
  await assert.rejects(L.writeSummary(async () => JSON.stringify(hallucinated), meta, a, prompts, [src]), /缺少本课教学依据/);

  // 单字「我」不能证明基本掌握
  const oneChar = valid();
  oneChar.report.mastery[0] = { name: "政府支出", status: "基本掌握", evidence: "政府支出回答", time: "05:11", quote: "我" };
  await assert.rejects(L.writeSummary(async () => JSON.stringify(oneChar), meta, a, prompts, [src]), /不少于 2 字/);

  for (const quote of ["我先喝水", "喝水"]) {
    const daily = valid();
    Object.assign(daily.report.mastery[0], { time: "05:11", quote });
    await assert.rejects(L.writeSummary(async () => JSON.stringify(daily), meta, a, prompts, [src]), /日常非教学/);
  }

  // 同义夸大「独自解出」没有作答依据必须拦截
  const synClaim = valid();
  synClaim.report.mastery = [{ name: "政府支出", status: "本课已学习", evidence: "老师讲解", time: "00:00", quote: "" }];
  synClaim.parentSummary = "本课学习了政府支出、Paper 1 与向量比值，学生已能独自解出整道题。";
  await assert.rejects(L.writeSummary(async () => JSON.stringify(synClaim), meta, a, prompts, [src]), /学生/);

  // 邮箱必须拦截，且隐私重试不得回传原始含手机号/邮箱的 assistant 消息
  const withEmail = valid();
  withEmail.parentSummary += " 联系 teacher@example.com";
  await assert.rejects(L.writeSummary(async () => JSON.stringify(withEmail), meta, a, prompts, [src]), /联系方式/);

  let retryMessages: Array<{role:string;content:string}> = [];
  const withPhone = valid();
  withPhone.parentSummary += " 手机 13800001234";
  let n = 0;
  await L.writeSummary(async m => {
    if (++n === 1) return JSON.stringify(withPhone);
    retryMessages = m;
    return JSON.stringify(valid());
  }, meta, a, prompts, [src]);
  assert.equal(n, 2);
  assert.ok(!retryMessages.some(m => m.content.includes("13800001234")));
});

test("批内时间不足优先续跑，保留成功块和同批失败原因", async () => {
  let saved!: RunState, calls = 0;
  const run = new ReportRun("resume",null,async s=>{ saved=structuredClone(s); });
  await assert.rejects(run.extract(longLesson,prompts,async m=>{
    if (++calls===1) throw new NeedMoreTime();
    if (calls===2) throw Error("503");
    return block(m[0].content);
  }),NeedMoreTime);
  assert.equal(Object.keys(saved.blocks).length,2);
  assert.equal(saved.fallback,true);
  const next = new ReportRun("resume",saved);
  const a = await next.extract(longLesson,prompts,async m=>{
    calls++;
    if (timedLines(m[0].content)[0].start===1500) assert.doesNotMatch(m[0].content,/注意：模型请求失败 503/);
    return block(m[0].content);
  });
  assert.equal(calls,7);
  assert.equal(a.segments.length,5);
});

test("合并课多源共享四次提取补发，短源课不被压低额度", async () => {
  const run = new ReportRun("merged-budget");
  let first = 0, second = 0;
  await run.extract(longLesson, prompts, async m => {
    if (++first <= 3) return "{}";
    return block(m[0].content);
  }, 0, "src1");
  const shortText = "[老师 00:00-00:30] indirect taxes";
  const a = await run.extract(shortText, prompts, async () => {
    if (++second === 1) return "{}";
    return JSON.stringify({ segments: [{ start: "00:00", end: "00:30", kind: "讲解", title: "indirect tax", focus: "indirect tax" }] });
  }, 0, "src2");
  assert.equal(first, 8);
  assert.equal(second, 2);
  assert.equal(a.segments[0].focus, "indirect tax");
});

test("拼接失败仅清理该源的缓存，管理员重试会重新提取", async () => {
  let saved!: RunState, calls = 0;
  const run = new ReportRun("merge",null,async s=>{ saved=structuredClone(s); });
  run.state.blocks["other/1/abc"]="保留";
  await assert.rejects(run.extract(longLesson,prompts,async m=>block(m[0].content,true)),/拼接档案.*细分/);
  assert.deepEqual(saved.blocks,{"other/1/abc":"保留"});
  const next = new ReportRun("merge",{...saved,tries:{}});
  await next.extract(longLesson,prompts,async m=>{ calls++; return block(m[0].content); });
  assert.equal(calls,5);
});

test("补发额度不足不得发布，日志和复核原因不回显原话、联系方式或模型输出", async t => {
  const warn = t.mock.method(console,"warn",()=>{});
  const run = new ReportRun();
  const secret = "合成私密原话 13800000000";
  let calls = 0;
  await assert.rejects(run.extract(longLesson,prompts,async m=>{
    if (++calls===1 || calls===9) throw Error("大模型调用失败：429 "+secret);
    if (calls<=4) return '{"secret":"'+secret+'",oops}';
    return block(m[0].content);
  }),e=>{
    assert.ok(e instanceof ReviewRequired);
    assert.match(e.message,/剩余 0 次.*第 5 块.*429/);
    assert.doesNotMatch(e.message,/合成私密|13800000000|secret/);
    return true;
  });
  const logs = JSON.stringify(warn.mock.calls.map(c=>c.arguments));
  assert.match(logs,/HTTP_429/);
  assert.match(logs,/JSON/);
  assert.match(logs,/REVIEW_REQUIRED/);
  assert.doesNotMatch(logs,/合成私密|13800000000|secret/);
  assert.equal(calls,9);
});

test("归章补发遇到时间不足先续跑，额度用尽后仍能修正首次结果", async () => {
  let calls = 0, saved!: RunState;
  const run = new ReportRun("chapters",null,async s=>{ saved=structuredClone(s); });
  await assert.rejects(writeReport(meta,parse(),prompts,async()=>{
    if (++calls===1) return JSON.stringify(good());
    if (calls===2) return JSON.stringify({chapters:[{from:0,to:0,title:"条件概率例题",cat:"例题精讲"}]});
    throw new NeedMoreTime();
  },[transcript],run),NeedMoreTime);
  assert.equal(calls,3);
  const next = new ReportRun("chapters",saved);
  const out = await writeReport(meta,parse(),prompts,async()=>assert.fail("不能发第三次归章"),[transcript],next);
  assert.equal(out.report.chapters?.[0].title,"条件概率例题");
});

test("提取和写作都要求连续完整术语，方向、否定、题号、派生词和混合中文不可丢", () => {
  for (const [a,b] of [
    ["indirect tax","direct tax"], ["unemployment rate","employment rate"],
    ["interest rate","interesting rate"], ["Economics Paper 1","Economics Paper 2"],
    ["resistance will go up","resistance will go down"],
    ["resistance does not equal to gradient","resistance equals gradient"],
  ]) {
    for (const [focus, text] of [[a,b],[b,a]]) {
      assert.throws(()=>segment([text],focus,text),/未命中/,focus);
      assert.equal(topicCovered(text,focus),false,focus);
    }
  }
  for (const [focus,text] of [
    ["机会成本","抓住机会，降低成本"], ["quantum tunneling effect","quantum theory。讨论 tunneling。最后看 effect"],
    ["Economics 量子隧穿效应","Economics"], ["paper 量子隧穿","paper"], ["energy 量子隧穿效应","energy"],
    ["Economics paper 量子隧穿","Economics paper"], ["Paper 1","paper 10"],
  ]) {
    assert.throws(()=>segment([text],focus),/未命中/,focus);
    assert.equal(topicCovered(text,focus),false,focus);
  }
  assert.throws(()=>segment(["quantum","tunneling unrelated","effect"],"quantum tunneling effect"),/未命中/);
  for (const [focus,text] of [
    ["different points","slotdifferent points"], ["loyalty-based approach","loyaltybase approach"],
    ["vertical backwards","verticalbackwards"], ["one tenth","One 10th"], ["Q = IT","Q 等于 I T"],
    ["Paper 1","paper one"], ["BX 比 XD","BX 与 XD 的比例"], ["ratio","BX 与 XD 的 ratio 为 k"],
  ]) {
    assert.equal(segment([text],focus).line,1,focus);
    assert.equal(topicCovered(text,focus),true,focus);
  }
});

function exerciseArchive(names: string[], title?: string, seconds = 300) {
  const rows = names.map((focus,i)=>({ start:fmt(i*seconds), end:fmt((i+1)*seconds), kind:"讲题", title:title ?? focus, focus }));
  const source = rows.map(r=>'[老师 '+r.start+'-'+r.end+'] '+r.focus+' 例题讲解').join("\n");
  const archive = L.parseArchive(JSON.stringify({segments:rows}),source);
  return { rows, source, archive };
}

test("算例数字不能挤掉教学主题，写作纠错仍须验收学习事实", async () => {
  assert.equal(segment(["先刷题"],"先刷题","","先刷题","练习").focus,undefined);
  assert.ok(topicCovered("建立 X + Y = 1 的方程","X plus y"));
  assert.ok(topicCovered("x减y","X − Y"));
  assert.ok(!topicCovered("X - Y = 1","X plus y"));
  assert.ok(!topicCovered("X + Z = 1","X plus y"));
  const {archive,source}=exerciseArchive(["7500","平均税率","第2题"],undefined,600);
  assert.deepEqual(requiredTopics(archive).parent,["平均税率","第2题"]);
  const data=good();
  data.parentSummary="学习了平均税率，练习第2题。";
  data.report.content=[data.parentSummary];
  data.report.mastery=[{name:"平均税率",status:"基本掌握",evidence:"回答正确",time:"10:00"}];
  let calls=0;
  const out=await L.writeSummary(async messages=>{
    if (++calls===1) {
      assert.match(messages[1].content,/"quote":/);
      assert.match(messages[1].content,/家长总结学习内容正文须覆盖：「平均税率」、「第2题」/);
      assert.ok(messages[1].content.includes('["平均税率：…","第2题：…"]'));
    } else {
      assert.match(messages.at(-1)!.content,/仅记录学习事实.*本课已学习/);
      data.report.mastery=[{name:"平均税率",status:"本课已学习",evidence:"老师讲解平均税率的计算",time:""}];
    }
    return JSON.stringify(data);
  },meta,archive,prompts,[source]);
  assert.equal(calls,2);
  assert.equal(out.report.mastery[0].status,"本课已学习");
  assert.equal(out.report.mastery[0].time,undefined);
  const skeleton=good();
  skeleton.report.content=topics.map(t=>t+"：…");
  await assert.rejects(write(skeleton),/提纲/);
});

test("无长主线的 50 分钟十题课，家长须覆盖两半，学情另含分区主线与累计时长前六", async () => {
  const names = Array.from({length:10},(_,i)=>"第"+(i+1)+"题");
  const {archive,source} = exerciseArchive(names);
  const required = requiredTopics(archive);
  assert.deepEqual(required.parent,["第1题","第6题"]);
  assert.deepEqual(new Set(required.report),new Set([...names.slice(0,6),"第7题","第9题"]));
  const data = good();
  data.report.mastery[0].name=names[0];
  data.parentSummary=names[0];
  data.report.content=[names.join("、")];
  const call = () => L.writeSummary(async()=>JSON.stringify(data),meta,archive,prompts,[source]);
  await assert.rejects(call(),/家长总结正文缺少 第6题/);
  data.parentSummary=required.parent.join("、");
  data.report.content=[data.parentSummary];
  await assert.rejects(call(),/学情正文缺少.*第9题/);
  data.report.content=[required.report.join("、")];
  await call();
});

test("别名须有环节原话且不跨主题，归章标题只能使用本组主题",async()=>{
  const {archive,source} = exerciseArchive([...topics,"导数"],"数学复习");
  const dialogue = source.replaceAll("例题讲解","数学复习例题讲解");
  assert.ok(requiredTopicAnchors(archive,dialogue).report.every(t=>!t.aliases.includes("数学复习")));
  const data=good();
  data.report.content=["数学复习"];
  data.parentSummary="数学复习";
  await assert.rejects(L.writeSummary(async()=>JSON.stringify(data),meta,archive,prompts,[dialogue]),/正文缺少/);
  const econ = exerciseArchive(["government spending"],"量子隧穿效应");
  data.report.mastery[0].name="government spending";
  for (const label of ["量子隧穿","量子隧穿效应"]) {
    data.parentSummary=label;
    data.report.content=[label];
    await assert.rejects(L.writeSummary(async()=>JSON.stringify(data),meta,econ.archive,prompts,[econ.source]),/正文缺少/);
  }
  econ.archive.segments[0].title="政府支出与总需求";
  data.parentSummary="政府支出";
  data.report.content=["政府支出"];
  await L.writeSummary(async()=>JSON.stringify(data),meta,econ.archive,prompts,[econ.source+" 政府支出"]);
  for (const title of ["量子隧穿效应的推导与应用","正态分布例题"]) {
    const chapters=[{from:0,to:0,title,cat:"例题精讲"},{from:1,to:3,title:"正态分布例题",cat:"例题精讲"}];
    const result=L.buildChapters(JSON.stringify({chapters}),archive,topics);
    assert.equal(result[0].title,"条件概率");
    assert.equal(result[1].title,"正态分布例题");
  }
});

test("孤立未命中也计入漏课窗，按原始八句和发言分钟采样，五分钟教学环节不能剥离",()=>{
  const {rows,source}=exerciseArchive(["力矩","导数","向量","积分"],undefined,600);
  const parseRows=(segments:unknown[],text:string)=>L.parseArchive(JSON.stringify({segments}),text);
  const eight=Array.from({length:8},(_,i)=>'[老师 '+fmt(i*75)+'-'+fmt(i*75+60)+'] '+(i===7?"力矩":"条件概率例题讲解")).join("\n");
  const rest=source.slice(source.indexOf("\n"));
  assert.throws(()=>parseRows([{kind:"课堂交流",start:"0:00",end:"8:45"},{...rows[0],start:"8:45"},...rows.slice(1)],eight+rest),/第 1 个十分钟窗/);
  assert.throws(()=>parseRows([{kind:"课堂交流",start:"0:00",end:"6:00"},{...rows[0],start:"6:00",focus:"分式约分"},...rows.slice(1)],
    eight.replaceAll("条件概率例题讲解","闲聊").replace("6:15-7:15] 闲聊","6:15-7:15] 条件概率讲解").replace("7:30-8:30] 闲聊","7:30-8:30] 条件概率讲解")+rest),/第 1 个十分钟窗/);
  assert.throws(()=>parseRows(rows,eight.replace("力矩","条件概率讲解")+rest),/原话未命中|十分钟窗/);
  const five=exerciseArchive(["力矩","导数","向量","积分"]);
  assert.throws(()=>parseRows(five.rows,five.source.replace("力矩","条件概率")),/原话未命中/);
  assert.throws(()=>parseRows(five.rows,five.source.replace("力矩 例题讲解","条件概率\n[老师 4:00-4:10] 例题讲解")),/原话未命中/);
});

test("知识点名不能借用 evidence，零依据练习不能凭空增加知识点",async()=>{
  const data=good();
  data.report.mastery[0].name="量子隧穿效应";
  data.report.mastery[0].evidence="条件概率计算";
  await assert.rejects(write(data),/缺少本课教学依据/);
  const source="[学生 00:00-00:10] 嗯";
  data.report.mastery[0].name="政府支出";
  const a=L.parseArchive(JSON.stringify({segments:[{kind:"练习",title:"安静练习",start:"00:00",end:"01:00"}]}),source);
  await assert.rejects(L.writeSummary(async()=>JSON.stringify(data),meta,a,prompts,[source]),/缺少本课教学依据/);
});

test("多项报告逐项核验，明确冲突不能降级，最终验收不改写家长表现或课后任务",async()=>{
  const {archive,source}=exerciseArchive(topics);
  const data=good();
  data.report.mastery=topics.map((name,i)=>({name,status:"本课已学习",time:fmt(300*i),evidence:"老师讲解"}));
  archive.segments[0].detail="条件概率分母的确定";
  const [first,second]=data.report.mastery;
  Object.assign(first,{status:"基本掌握",quote:"分母是五"});
  const call=(text="分母是五")=>L.writeSummary(async()=>JSON.stringify(data),meta,archive,prompts,
    [source.replace("\n","\n[学生 0:00-0:10] "+text+"\n")]);
  data.report.performance="学生已掌握条件概率和正态分布";
  await assert.rejects(call(),/学生/);
  data.report.performance="学生已掌握条件概率和量子隧穿效应";
  await assert.rejects(call(),/学生/);
  for (const claim of ["条件概率和量子隧穿效应均已掌握","学生复习了条件概率，已掌握量子隧穿效应","条件概率已掌握量子隧穿效应"]) {
    data.report.performance=claim;
    await assert.rejects(call(),/逐项/);
  }
  data.report.performance="学生已基本掌握条件概率";
  await call();
  data.report.performance="听讲";
  for (const quote of ["我不知道","不知道","我不确定","分母是五吗？","我先喝水","喝水"]) {
    Object.assign(first,{quote});
    await assert.rejects(call(quote==="喝水"?"我先喝水":quote),/学生/);
  }
  Object.assign(first,{quote:"分母是五",name:"正态分布"});
  await assert.rejects(call(),/环节|其他知识点/);
  Object.assign(first,{name:"量子隧穿效应",evidence:"条件概率计算",quote:""});
  await assert.rejects(call(),/缺少本课教学依据/);
  Object.assign(first,{name:"条件概率",quote:"分母是五"});
  Object.assign(second,{status:"基本掌握"});
  await assert.rejects(L.writeSummary(async()=>JSON.stringify(data),meta,archive,prompts,
    [source.replace("\n","\n[学生 0:00-0:10] 分母是五\n")+"\n[学生 5:00-5:10] 还没掌握正态分布"]),/未能作答/);
  const lesson=good().parentSummary;
  for (const claim of ["学生独立完成了正态分布题，并且回答正确。","学生已掌握条件概率和正态分布。","正态分布题回答正确。"]) {
    data.parentSummary=lesson+claim;
    await assert.rejects(call(),/学生/);
  }
  data.parentSummary=lesson+"还未独立完成正态分布题。课后请独立完成正态分布作业。还没能独立完成力矩。课后请学生独立完成力矩作业。";
  const out=await call();
  assert.equal(out.parentSummary,data.parentSummary);
  assert.equal(out.report.mastery[1].status,"本课已学习");
  assert.doesNotMatch(out.report.mastery[1].evidence,/引导|练习|完成|掌握/);
  for (const patch of [{time:"05:10"},{time:"错误时间"},{evidence:"还没掌握条件概率"}]) {
    const original={...second};
    Object.assign(second,patch);
    await assert.rejects(call(),/时间无效|未能作答/);
    Object.assign(second,original);
  }
  data.report.mastery.pop();
  await assert.rejects(call(),/学生/);
  data.report.mastery.push({...first});
  await assert.rejects(call(),/学生/);
  data.report.mastery=Array.from({length:6},(_,i)=>({...second,status:i<3?"基本掌握":"本课已学习"}));
  await assert.rejects(call(),/学生/);
});

test("非法 JSON 和隐私拦截使用固定纠错文案，跨轮次不保存出错原文，第二次仍可最终验收",async()=>{
  const secret="13800001234 teacher@example.com";
  await assert.rejects(L.writeSummary(async () => '{"bad":'+secret+'}',meta,parse(),prompts,[transcript]),
    (err: Error) => err instanceof SyntaxError && err.message === "请输出合法的 JSON");
  for(const raw of ['{"bad":'+secret+'}', '{"bad":do_not_echo_me}', JSON.stringify({...good(),parentSummary:secret}),JSON.stringify({...good(),report:{...good().report,mastery:[{...good().report.mastery[0],name:secret}]}})]){
    let saved!:RunState, calls=0;
    const run=new ReportRun("retry",null,async state=>{saved=structuredClone(state);},()=>calls?0:60000);
    await assert.rejects(writeReport(meta,parse(),prompts,async()=>{ calls++; return raw; },[transcript],run),NeedMoreTime);
    assert.equal(saved.tries.writing,1);
    assert.ok(saved.writingRetry);
    assert.doesNotMatch(JSON.stringify(saved),/13800001234|teacher@|do_not_echo|Unexpected token/);
    const resumed=new ReportRun("retry",saved);
    const out=await writeReport(meta,parse(),prompts,async messages=>{
      if(messages[0].content.includes("归成"))return "{}";
      calls++;
      assert.match(messages.at(-1)!.content,/上次.*(?:JSON|联系方式)/);
      assert.doesNotMatch(JSON.stringify(messages),/13800001234|teacher@|do_not_echo|Unexpected token/);
      return JSON.stringify({...good(),parentSummary:good().parentSummary+"今天专注度很高。"});
    },[transcript],resumed);
    assert.equal(calls,2);
    assert.equal(out.parentSummary,good().parentSummary);
    assert.equal(resumed.state.writingRetry,undefined);
  }
});

test("归章保存冲突、租约丢失和数据库错误透传，不能触发模型兜底",async()=>{
  for(const error of [new Error("LEASE_LOST"),new Error("database unavailable"),new NeedMoreTime()]){
    const run=new ReportRun("store",null,async state=>{if(state.tries.chapters)throw error;});
    await assert.rejects(writeReport(meta,parse(),prompts,async()=>JSON.stringify(good()),[transcript],run),e=>e===error);
  }
});

test("跨轮次纠错只存漏项提示，完整重取后照常验收两份正文", async () => {
  const data = good();
  data.parentSummary = "练习条件概率。";
  data.report.performance = "首稿中的合成私有描述";
  let saved!: RunState;
  let calls = 0;
  const first = new ReportRun("missing",null,async s=>{saved=structuredClone(s);},()=>calls ? 0 : 60000);
  await assert.rejects(writeReport(meta,parse(),prompts,async()=>{
    calls++;
    return JSON.stringify(data);
  },[transcript],first),NeedMoreTime);
  assert.doesNotMatch(JSON.stringify(saved),/合成私有描述/);
  const run = new ReportRun("missing",saved);
  await assert.rejects(writeReport(meta,parse(),prompts,async messages=>{
    calls++;
    const hint = messages.at(-1)!.content;
    assert.match(hint,/家长总结正文缺少.*正态分布.*完整 JSON/);
    const next=good();
    next.report.content=["条件概率"];
    return JSON.stringify(next);
  },[transcript],run),/学情正文缺少.*正态分布/);
  assert.equal(calls,2);
});

test("词内的和不拆分，并列两个知识点各有作答时允许肯定表述",async()=>{
  const names=["饱和溶液","溶解度"];
  const {archive,source}=exerciseArchive(names);
  archive.segments[0].detail="能否继续溶解";
  archive.segments[1].detail="每百克溶剂的溶质质量";
  const dialogue=source.replace("\n","\n[学生 0:00-0:10] 不能再溶解\n")+"\n[学生 5:00-5:10] 每百克溶剂";
  const data=good();
  data.report.mastery=names.map((name,i)=>({
    name, time:fmt(300*i), status:"基本掌握", evidence:"课堂作答", quote:i?"每百克溶剂":"不能再溶解",
  }));
  data.parentSummary="学生已掌握饱和溶液和溶解度。";
  data.report.content=["讲解饱和溶液和溶解度"];
  await L.writeSummary(async()=>JSON.stringify(data),meta,archive,prompts,[dialogue]);
});

test("原话保留小数、并列术语和否定，标题缺省时优先用本段短语",()=>{
  assert.equal(segment(["是 0.3821，对不对？"],"0.3821").line,1);
  for (const [focus,a,b] of [["正比例和反比例","正比例","反比例"],["Capital 与 market share","Capital","market share"],
    ["Paper 1 / Paper 3","Paper 1","Paper 3"],["coordinator 与 effector","coordinator","effector"]]) {
    assert.equal(segment([a+"。","换个例子。",b],focus).line,1);
  }
  for (const [text,focus] of [["Economics","Economics 与 量子隧穿效应"],["not equal to zero","equal to zero"],
    ["non-renewable energy","renewable energy"],["不是正比例","正比例"]]) {
    assert.throws(()=>segment([text],focus),/未命中/);
    assert.equal(topicCovered(text,focus),false);
  }
  assert.ok(topicCovered("不是正比例而是正比例","正比例"));
  assert.throws(()=>segment(["quantum。","tunneling。","effect。"],"quantum / tunneling / effect"),/未命中/);
  const parseTitle=(title?:string,detail="澄清1/5和1/10分别代表的比例")=>L.parseArchive(JSON.stringify({
    segments:[{start:"00:00",end:"01:00",kind:"讲题",focus:"one fifth",title,detail}],
  }),"[老师 00:00-00:10] one fifth").segments[0];
  assert.equal(parseTitle().title,"one fifth");
  assert.equal(parseTitle("讲题").line,1);
  for (const t of ["例题讲解","打印练习"]) assert.throws(()=>parseTitle("讲题",t),/空泛/);
});

test("五分钟规划可清掉未命中短语，连续教学和隐私句伪覆盖仍须拦截",()=>{
  const plan={start:"00:00",end:"05:12",kind:"学习规划",title:"面试交流",focus:"就业与兴趣"};
  const parse=(segments:unknown[],speech:string[])=>L.parseArchive(JSON.stringify({segments}),
    speech.map((t,i)=>`[老师 ${fmt(i*60)}-${fmt(i*60+10)}] ${t}`).join("\n"));
  assert.equal(parse([plan],["讲解 interview","聊经历"]).segments[0].focus,undefined);
  assert.throws(()=>parse([{...plan,end:"40:00"}],Array(40).fill("经济学例题讲解")),/原话未命中|十分钟窗|细分/);
  assert.throws(()=>parse([{...plan,end:"06:00",kind:"课堂交流"},{...plan,start:"06:00",end:"08:00",kind:"讲题",focus:"力矩"}],
    [...Array(6).fill("讲解条件概率"),"力矩","加我微信"]),/十分钟窗/);
});

test("知识点允许原词加教研短语，不能夹带未讲术语",async()=>{
  for (const [focus,name] of [["specific heat capacity","specific heat capacity 公式"],["Venn diagram","Venn diagram 判断事件包含关系"],
    ["independent","independent 关系求交集"],["probability of final","用三次机会求 probability of final"],
    ["second throw","把文字转成 second throw 大于 44 的事件"],["temperature","temperature 的取值"],
    ["energy","energy 量子隧穿效应"],["条件概率","条件概率和量子隧穿效应"],["energy","energy quantum"]]) {
    const {archive,source}=exerciseArchive([focus]);
    const data=good();
    data.parentSummary=focus;
    data.report.content=[focus];
    data.report.mastery[0].name=name;
    const result=L.writeSummary(async()=>JSON.stringify(data),meta,archive,prompts,[source+" 大于 44"]);
    if (/量子|quantum/.test(name)) await assert.rejects(result,new RegExp("「"+name+"」缺少"));
    else await result;
  }
});

test("学生原句须有本环节语境，否认和提问仅可用于需要巩固",async()=>{
  const {archive,source}=exerciseArchive(["government spending"],"政府支出");
  const data=good();
  data.parentSummary="政府支出";
  data.report.content=["政府支出"];
  const call=(quote:string,status="基本掌握")=>{
    Object.assign(data.report.mastery[0],{name:"政府支出",quote,time:"01:00",status});
    return L.writeSummary(async()=>JSON.stringify(data),meta,archive,prompts,[source+" 政府支出\n[学生 01:00-01:05] "+quote]);
  };
  for (const quote of ["我还没掌握","这道题我没做出来","条件概率怎么算呢","我觉得可以","这个比较难","我先喝口水","分母是五"])
    await assert.rejects(call(quote),/学生/);
  await call("我还没掌握政府支出","需要巩固");
  await assert.rejects(call("我还没掌握政府支出"),/未能作答/);
  const heat=exerciseArchive(["specific heat capacity"]);
  data.parentSummary="specific heat capacity";
  data.report.content=[data.parentSummary];
  Object.assign(data.report.mastery[0],{name:data.parentSummary,quote:"100 减 20",status:"开始运用"});
  await L.writeSummary(async()=>JSON.stringify(data),meta,heat.archive,prompts,
    [heat.source+"，100 减 20 是多少？\n[学生 01:00-01:05] 100 减 20"]);
});

test("正文新增教学内容和学情每条要点需要实质依据",async()=>{
  const data=good();
  data.parentSummary+="另外讲解了量子隧穿效应。";
  await assert.rejects(write(data),/新增教学内容/);
  data.parentSummary=good().parentSummary;
  data.report.content.push("补充量子隧穿效应");
  await assert.rejects(write(data),/学情正文/);
});

test("别名不能占用别的主题，章节要点不可互换，标题不能夹带新概念",()=>{
  const {archive,source}=exerciseArchive(["government spending","总需求"]);
  archive.segments[0].title="政府支出与总需求";
  archive.segments[1].title="宏观经济";
  assert.ok(!requiredTopicAnchors(archive,source.replace("spending","spending 总需求")).aliases.get("government spending")?.includes("总需求"));
  const names=["indirect tax","direct tax","条件概率","判别式"];
  const titles=[...names.slice(0,2),"条件概率与量子隧穿效应的推导","第 15 题判别式求参数：唯一实数解令 Δ=0"];
  const chapters=titles.map((title,i)=>({from:i,to:i,title,cat:"例题精讲",point:names[i^1]}));
  const group=exerciseArchive(names).archive;
  chapters[2].title="条件概率与力矩";
  assert.equal(L.buildChapters(JSON.stringify({chapters}),group,names)[2].title,"条件概率");
  chapters[2].title=titles[2];
  const result=L.buildChapters(JSON.stringify({chapters}),group,names);
  assert.deepEqual(result.map(c=>c.point),names);
  assert.deepEqual(result.map(c=>c.title),[...names.slice(0,3),titles[3]]);
});

test("双语原句可解释缩写和变量，纠错引文经分块拼接仍能绑定", () => {
  for (const [focus,quote] of [
    ["真空隔绝 conduction","隔绝 conduction 最好的办法，你造个真空出来"],
    ["relationship development model","Relation development model啊，就是你的这个关系发展模型"],
    ["k","把这个 k 算出来"],["TFC","产量为0的时候的那个成本"],
    ["特殊角度的六个值","这个一些特殊角度的值要记住"],["Paper 3 考试范围","Paper three"],
  ]) {
    const text = "[老师 00:00-00:50] " + quote;
    const row = {kind:"讲解",start:"00:00",end:"01:00",focus,quote};
    const quotes = new Map<L.Segment,string>();
    const [s] = L.parseArchive(JSON.stringify({segments:[row]}),text,quotes).segments;
    assert.equal(s.line,1,focus);
    assert.equal(segment([quote],focus,quotes.get(s)).line,1);
  }
  for (const quote of ["请你打印一下练习","发一下文件给我","加我微信看看","Christmas gift","空白"]) {
    assert.throws(()=>segment([quote],"TFC",quote),/未命中/);
  }
  assert.throws(()=>segment(["产量为0的时候的那个成本"],"TFC","产量为1的时候的那个成本"),/未命中/);
  assert.throws(()=>segment(["这里说的是 micro tax"],"macro tax","这里说的是 micro tax"),/未命中/);
});

test("口语虚词、词干、角度与中文并列分句能回查，缺项仍拦截",()=>{
  for (const [focus,text] of [["humans and horses","humans and some horses"],["relationship","relation"],
    ["270 度","二百七"],["180 度","一百八十度"],["360 度","三百六十度"],["45 度","四十五度"]])
    assert.equal(segment([text],focus).line,1,focus);
  for (const focus of ["变弱、运动更剧烈","变弱 运动得更加剧烈"]) {
    const second = focus.split(/[、 ]/)[1];
    assert.equal(segment(["吸引力变弱。","再看下一点。",second],focus).line,1);
    assert.throws(()=>segment(["吸引力变弱。"],focus),/未命中/);
  }
});

test("边界最多回看四句二十五秒，遇隐私截断，三段中仅容忍一个短段失配",()=>{
  const rows = [{kind:"课堂交流",start:"0:00",end:"0:25"},{kind:"讲解",start:"0:25",end:"1:00",focus:"general equation"}];
  const text = ["general equation","接着看","这道题","往下看","代入数值"].map((v,i)=>
    `[老师 ${fmt(i*7)}-${fmt(i*7+3)}] ${v}`).join("\n");
  const parseRows=(source:string)=>L.parseArchive(JSON.stringify({segments:rows}),source);
  assert.equal(parseRows(text).segments[1].line,1);
  assert.throws(()=>parseRows(text.replace("接着看","加我微信")),/未命中/);
  rows[0].end=rows[1].start="0:26";
  assert.throws(()=>parseRows(text),/未命中/);
  const short=exerciseArchive(["力矩","quota","向量"],undefined,120);
  const parseShort=(source:string)=>L.parseArchive(JSON.stringify({segments:short.rows}),source);
  const asr=short.source.replace("quota","波ta");
  assert.equal(parseShort(asr).segments[1].line,undefined);
  assert.throws(()=>parseShort(asr.replace("向量","别的内容")),/未命中/);
});

test("十分钟水杯盲盒闲聊不是教学，实际学科讲解仍不能漏记",()=>{
  const parseChat=(word:string)=>L.parseArchive(JSON.stringify({segments:[{kind:"课堂交流",start:"00:00",end:"10:00"}]}),
    Array.from({length:10},(_,i)=>`[老师 ${fmt(i*60)}-${fmt(i*60+55)}] 为什么妹妹的盲盒里有水杯 ${word}`).join("\n"));
  parseChat("Christmas gift handle juice series");
  for (const term of ["inflation","条件概率","力矩","经济学","enzyme","algorithm"]) assert.throws(()=>parseChat(term),/十分钟窗/);
});

function answerReport(focus:string,name:string,teacher:string,quote:string,detail="",after="",other="",reply=quote) {
  const rows = [{kind:"讲题",start:"0:00",end:"5:00",focus,detail}];
  const lines = ["[老师 0:00-0:10] "+teacher,"[学生 0:18-0:20] "+reply];
  if (after) lines.push("[老师 0:21-0:25] "+after);
  if (other) {
    rows.push({kind:"讲题",start:"5:00",end:"10:00",focus:other,detail:""});
    lines.push("[老师 5:00-9:59] "+other);
  }
  const source=lines.join("\n");
  const archive=L.parseArchive(JSON.stringify({segments:rows}),source);
  const data=good();
  data.parentSummary=rows.map(r=>r.focus).join("、");
  data.report.content=[data.parentSummary];
  Object.assign(data.report.mastery[0],{name,time:"00:18",status:"基本掌握",quote});
  return L.writeSummary(async()=>JSON.stringify(data),meta,archive,prompts,[source]);
}

test("同环节学生确实提到另一主题时允许并列，未提到时不能跨段借用",async()=>{
  await answerReport("proportional","proportional and regressive","proportional","It's proportional and then regressive.","","","regressive");
  for (const name of ["正态分布","条件概率和正态分布"])
    await assert.rejects(answerReport("条件概率",name,"条件概率的分母","分母是五","","","正态分布"),/环节主题/);
});

test("知识点可用变量和短概括，说明须有原话支撑，不能引入虚构概念",async()=>{
  assert.equal(topicCovered("a small value","a"),false);
  assert.equal(topicCovered("向量 a","a"),true);
  await answerReport("k","求 k 的值","把这个 k 算出来","k 等于五");
  await answerReport("进决赛概率","补集法求进决赛概率","进决赛概率是多少","进决赛概率是百分之五十");
  await answerReport("temperature","温度差计算","temperature，100 减 20","100 减 20","计算 temperature 温差");
  await answerReport("manager","岗位名称核对","manager","manager","核对 manager 岗位名称");
  const forged=exerciseArchive(["government spending"],"量子隧穿效应");
  forged.archive.segments[0].detail="量子隧穿效应";
  const data=good();
  data.parentSummary="government spending";
  data.report.content=[data.parentSummary];
  data.report.mastery[0].name="量子隧穿效应";
  await assert.rejects(L.writeSummary(async()=>JSON.stringify(data),meta,forged.archive,prompts,[forged.source]),/缺少本课教学依据/);
  for (const detail of ["量子隧穿效应","government spending 和量子隧穿效应"])
    await assert.rejects(answerReport("government spending","量子隧穿效应","government spending","government spending",detail),/缺少本课教学依据/);
  for (const name of ["energy 量子隧穿","energy 和 fake"])
    await assert.rejects(answerReport("energy",name,"energy","energy"),/缺少本课教学依据/);
});

test("双语短答可依据老师的变量或紧邻确认，确认不能替代实质回答",async()=>{
  await answerReport("temperature","temperature","temperature，100 减 20\n[老师 0:11-0:12] 看题\n[老师 0:12-0:13] 接下来\n[老师 0:13-0:14] 继续","100 减 20");
  await answerReport("F1 generation","F1 generation 基因型","F1 generation 中 R 和 B 怎么组合","一个是大 R 小 r、大 B 小 b。");
  await answerReport("glycogen","glycogen 储存与血糖升高","glycogen 储存与血糖升高","聚在一起","","对。");
  await assert.rejects(answerReport("glycogen","glycogen","glycogen","聚在一起","","继续"),/无实质关联/);
  for (const quote of ["分母是五","我先喝口水","我觉得可以","这个比较难","我还没掌握"])
    await assert.rejects(answerReport("government spending","government spending","government spending",quote,"","对。"),/学生/);
});

test("相邻子环节可合写，休息、错科和超时不能借用邻段",async()=>{
  const call = (first:string, name:string, boundary:number, reply:string, pause=0, split=false) => {
    const rows = [
      {kind:first ? "讲题":"练习",start:"0:00",end:fmt(boundary),title:first || "自主练习",focus:first},
      ...(pause ? [{kind:"课间休息",start:fmt(boundary),end:fmt(boundary+pause)}] : []),
      {kind:"讲题",start:fmt(boundary+pause),end:"5:00",focus:"ratio"},
    ];
    const source=`[老师 0:00-0:05] ${first || "继续练习"}\n[学生 0:18-0:19] ${reply}\n[老师 ${fmt(boundary+pause)}-4:59] ratio 公比为五`;
    const archive=L.parseArchive(JSON.stringify({segments:rows}),source);
    if (split) archive.parts = [0,boundary].map((start,i)=>({
      start, end:i ? 300 : boundary, sourceStart:start, lessonId:String(i), clock0:0, plan:300,
    }));
    const data=good();
    data.parentSummary=first+" ratio";
    data.report.content=[data.parentSummary];
    Object.assign(data.report.mastery[0],{name,time:"00:18",status:"基本掌握",quote:reply});
    return L.writeSummary(async()=>JSON.stringify(data),meta,archive,prompts,split ? [source,source] : [source]);
  };
  await call("geometric sequence","geometric sequence 求 ratio",60,"geometric sequence");
  await call("","ratio",138,"公比为五");
  await call("倍数","ratio",21,"公比为五");
  await assert.rejects(call("","ratio",139,"公比为五"),/环节主题/);
  await assert.rejects(call("倍数","ratio",34,"公比为五"),/环节主题/);
  await assert.rejects(call("条件概率","ratio",21,"公比为五"),/环节主题/);
  await assert.rejects(call("geometric sequence","geometric sequence 求 ratio",60,"geometric sequence",0,true),/环节主题/);
  await assert.rejects(call("geometric sequence","geometric sequence 求 ratio",60,"geometric sequence",5),/环节主题/);
});

test("原话忽略标点，偏差两秒仅可回填唯一学生起点",async()=>{
  const call=(time:string,extra="")=>{
    const source="[老师 0:00-0:10] oxygen\n[学生 0:18-0:19] 剩下的，oxygen"+extra;
    const archive=L.parseArchive(JSON.stringify({segments:[{kind:"讲题",focus:"oxygen",start:"0:00",end:"1:00"}]}),source);
    const data=good();
    data.parentSummary="oxygen";
    data.report.content=["oxygen"];
    Object.assign(data.report.mastery[0],{name:"oxygen",time,status:"基本掌握",quote:"剩下的 oxygen。"});
    return L.writeSummary(async()=>JSON.stringify(data),meta,archive,prompts,[source]);
  };
  const extra="\n[学生 0:20-0:21] 剩下的 oxygen.";
  assert.equal((await call("0:16")).report.mastery[0].time,18);
  assert.equal((await call("0:18",extra)).report.mastery[0].time,18);
  await assert.rejects(call("0:19",extra),/时间无效|唯一/);
  await assert.rejects(call("0:15"),/时间无效/);
});

test("口头犹豫后完整作答和孤立问号可通过，截去否认或疑问不可通过",async()=>{
  const definition="就是随着你的产量就是变化，它这个也会变。";
  const call=(reply:string,quote=definition,status="基本掌握")=>{
    const source="[老师 0:00-0:10] Variable cost 是什么东西？\n[学生 0:18-0:22] "+reply;
    const archive=L.parseArchive(JSON.stringify({segments:[{kind:"讲题",focus:"Variable cost",start:"0:00",end:"1:00"}]}),source);
    const data=good();
    data.parentSummary="Variable cost";
    data.report.content=[data.parentSummary];
    Object.assign(data.report.mastery[0],{name:"Variable cost",time:"0:18",status,quote});
    return L.writeSummary(async()=>JSON.stringify(data),meta,archive,prompts,[source]);
  };
  await call("嗯，我还我不知道，"+definition);
  await call(definition.slice(0,-1)+"？");
  await assert.rejects(call("我还没掌握，"+definition),/未能作答/);
  await assert.rejects(call("为什么"+definition.slice(0,-1)+"？"),/未能作答/);
  await assert.rejects(call("我不知道，产量变化","产量变化"),/未能作答/);
  await assert.rejects(call("我不知道","我不知道","在提示下完成"),/未能作答/);
});

test("教师提问后允许直接回答术语，仍拦截无旁证的错科词",async()=>{
  await answerReport("Monetary policy","Monetary policy","Monetary policy 有哪些？","Interest rates.","","","","Monitor.Interest rates.");
  for (const reply of ["分母是五","分子是六","导数","积分"])
    await assert.rejects(answerReport("government spending","government spending","government spending 是什么？",reply),/无实质关联/);
});

test("仅兜底解析接受状态别名",()=>{
  for (const [alias,status] of [["在提示下完成","开始运用"],["在引导下回答","开始运用"],["初步掌握","开始运用"],["基本理解","开始运用"],["需巩固","需要巩固"],["待巩固","需要巩固"],["需要加强","需要巩固"],["待加强","需要巩固"],["未掌握","需要巩固"],["已学习","本课已学习"],["已讲解","本课已学习"]]) {
    const data=good();
    data.report.mastery[0].status=alias;
    const raw=JSON.stringify(data);
    assert.throws(()=>L.parseSummary(raw,[]),/status/);
    assert.equal(L.parseSummary(raw,[],undefined,{strict:false}).report.mastery[0].status,status);
  }
});

test("拆分术语的短变量须独立命中，密集窗至少三句教学信号",()=>{
  const focus="sin cos 与 x、y 对应";
  assert.equal(segment(["sin cos","x 坐标","y 坐标"],focus).line,1);
  assert.throws(()=>segment(["sin cos","x 坐标","yes"],focus),/原话未命中/);
  const parseWindow=(count:number,n:number)=>L.parseArchive(JSON.stringify({segments:[{kind:"课堂交流",start:"0:00",end:"10:00"}]}),
    Array.from({length:count},(_,i)=>`[老师 ${fmt(i*20)}-${fmt(i*20+10)}] ${i<n?"条件概率讲解":"聊聊周末"}`).join("\n"));
  parseWindow(25,2);
  assert.throws(()=>parseWindow(24,2),/十分钟窗/);
  assert.throws(()=>parseWindow(25,3),/十分钟窗/);
});

test("最终验收只降级少数弱引文，保留正文并逐项检查掌握断言",async()=>{
  const {archive,source}=exerciseArchive(topics);
  const data=good();
  data.report.mastery=topics.map((name,i)=>({name,status:"本课已学习",time:fmt(i*300),evidence:"老师讲解"}));
  const first=data.report.mastery[0];
  let calls=0;
  const run=(quote:string,reply=quote)=>{
    calls=0;
    Object.assign(first,{status:"基本掌握",quote,time:"00:18"});
    return L.writeSummary(async()=>{ calls++; return JSON.stringify(data); },meta,archive,prompts,
      [source.replace("\n","\n[学生 00:18-00:20] "+reply+"\n")]);
  };
  for (const quote of ["还有how","z 等于多少","我需要把我的resume给他吗"]) {
    const out=await run(quote);
    assert.equal(calls,2);
    assert.deepEqual(out.report.mastery[0],{name:topics[0],status:"本课已学习",evidence:"本课涉及「条件概率」"});
    assert.equal(out.parentSummary,data.parentSummary);
  }
  await assert.rejects(run("还有how","我没掌握，还有how"),/未能作答/);
  await assert.rejects(run("还有how","喝口水，还有how"),/日常/);
  data.report.performance="学生已掌握条件概率";
  await assert.rejects(run("还有how"),/逐项/);
  data.report.performance="听讲";
  Object.assign(data.report.mastery[1],{status:"开始运用"});
  await assert.rejects(run("还有how"),/学生/);
});

test("标准分钟时间可按唯一原句对齐五秒，推理确认尾词保留",async()=>{
  const quote="BN 不是有的吗？AB 也有的，AN 就可以写出来，对吧？";
  const source="[老师 24:20-24:33] BN 和 AB 的长度\n[学生 24:37-24:42] "+quote;
  const archive=L.parseArchive(JSON.stringify({segments:[{kind:"讲题",start:"24:20",end:"25:00",focus:"BN"}]}),source);
  const data=good();
  data.parentSummary="BN";
  data.report.content=["BN"];
  let calls=0;
  const run=(time:string,extra="")=>{
    Object.assign(data.report.mastery[0],{name:"BN",status:"基本掌握",time,quote});
    return L.writeSummary(async()=>{ calls++; return JSON.stringify(data); },meta,archive,prompts,[source+extra]);
  };
  for (const time of ["24:34","24:42"]) assert.equal((await run(time)).report.mastery[0].time,1477);
  assert.equal(calls,2);
  await assert.rejects(run("24:31"),/时间无效/);
  await assert.rejects(run("24:34","\n[学生 24:38-24:44] "+quote),/时间无效|唯一/);
  await answerReport("温度","温度变化计算","温度为多少","温度是八十");
  await answerReport("边长","设 X、Y 建立边长关系","边长 x 和 y","x 等于 y");
});

test("代入变量时回看六句四十五秒，混合表达式仅允许紧邻拆配",()=>{
  const rows=[{kind:"课堂交流",start:"0:00",end:"0:45"},{kind:"讲题",start:"0:45",end:"1:30",focus:"general equation"}];
  const parseRows=(gap:number,extra="")=>L.parseArchive(JSON.stringify({segments:rows}),
    `[老师 ${fmt(45-gap)}-0:11] general equation\n`+extra+
    Array.from({length:5},(_,i)=>`[老师 0:${20+i}-0:${21+i}] 继续\n`).join("")+"[老师 0:45-1:00] 代入 n=4,1,2");
  for (const gap of [35,45]) assert.equal(parseRows(gap).segments[1].line,1);
  assert.throws(()=>parseRows(35,"[老师 0:15-0:16] 继续\n"),/未命中/);
  const focus="sin cos 根号 x 方加 y 方";
  for (const speech of [["就是下面 sin cos 下面都是根号 x 方加 y 方"],["sin cos","下面都是根号 x 方加 y 方"]])
    assert.equal(segment(speech,focus).line,1);
  for (const mid of ["加我微信","再看一下"]) assert.throws(()=>segment(["sin cos",mid,"根号 x 方加 y 方"],focus),/未命中/);
});

test("短段说明可隔离 ASR 失配，不给未核验主题行号或必写资格",()=>{
  const run=(duration:number,detail:string)=>L.parseArchive(JSON.stringify({segments:[
    {kind:"讲题",start:"0:00",end:"5:00",focus:"税收"},
    {kind:"讲题",start:"5:00",end:fmt(300+duration),focus:"current account surplus",detail},
  ]}),"[老师 0:00-4:59] 税收\n[老师 5:00-5:55] current cus compar 进出口账户 选项 C 和 D");
  const detail="比较进出口账户的选项 C 和 D";
  const a=run(64,detail);
  assert.equal(a.segments[1].line,undefined);
  assert.equal(a.segments[1].focus,undefined);
  assert.deepEqual(requiredTopics(a).report,["税收"]);
  for (const [duration,text] of [[120,detail],[64,"打印"+detail],[64,"这部分没有可以核对的教学说明"]] as const)
    assert.throws(()=>run(duration,text),/未命中/);
});

test("教研描述允许追问和纠错，学生自问自答仅降级，明确否认硬拦截",async()=>{
  const {archive,source}=exerciseArchive(topics);
  const data=good();
  data.report.mastery=topics.map(name=>({name,status:"本课已学习",time:"00:18",evidence:"老师讲解"}));
  const run=(quote:string,evidence="老师问为什么，起初答错了，引导后纠正")=>{
    Object.assign(data.report.mastery[0],{status:"基本掌握",quote,evidence});
    return L.writeSummary(async()=>JSON.stringify(data),meta,archive,prompts,
      [source.replace("\n","\n[学生 00:18-00:20] "+quote+"\n")]);
  };
  assert.equal((await run("用条件概率")).report.mastery[0].status,"基本掌握");
  assert.equal((await run("是反面吗？不对，正面。")).report.mastery[0].status,"本课已学习");
  for (const quote of ["我还没掌握","这道题我没做出来","条件概率怎么算呢"])
    await assert.rejects(run(quote),/未能作答/);
  await assert.rejects(run("用条件概率","尚未掌握"),/未能作答/);
});

test("相关段唯一陈述可校准三十秒，跨段只降级且正文不得声称掌握",async()=>{
  const {archive,source}=exerciseArchive(topics);
  const data=good();
  data.report.mastery=topics.map(name=>({name,status:"本课已学习",time:"00:00",evidence:"老师讲解"}));
  const run=(time:string,extra="")=>{
    Object.assign(data.report.mastery[0],{status:"基本掌握",time,quote:"用条件概率"});
    return L.writeSummary(async()=>JSON.stringify(data),meta,archive,prompts,
      [source.replace("\n","\n[学生 00:18-00:20] 用条件概率"+extra+"\n")]);
  };
  for (const time of ["00:37","00:48"]) assert.equal((await run(time)).report.mastery[0].time,18);
  await assert.rejects(run("00:49"),/时间无效/);
  await assert.rejects(run("00:37","\n[学生 00:22-00:23] 用条件概率"),/时间无效/);
  const call=()=>{
    Object.assign(data.report.mastery[0],{status:"基本掌握",time:"06:00",quote:"分母是五"});
    return L.writeSummary(async()=>JSON.stringify(data),meta,archive,prompts,
      [source.replace("[老师 10:00","[学生 06:00-06:03] 分母是五\n[老师 10:00")]);
  };
  const out=await call();
  assert.deepEqual(out.report.mastery[0],{name:topics[0],status:"本课已学习",evidence:"本课涉及「条件概率」"});
  assert.equal(out.parentSummary,data.parentSummary);
  data.report.performance="学生已掌握条件概率";
  await assert.rejects(call(),/逐项/);
});

test("必写主题按源课优先选正课，纯规划课保留规划主题",()=>{
  const {archive}=exerciseArchive(["Topic Three","Topic Two"],undefined,600);
  archive.segments[0].kind="学习规划";
  assert.deepEqual(requiredTopics(archive),{parent:["Topic Two"],report:["Topic Two"]});
  archive.segments[1].kind="学习规划";
  assert.deepEqual(requiredTopics(archive).report,["Topic Three","Topic Two"]);
});

test("温度变化量和二元方程代入消元可作教研描述",async()=>{
  await answerReport("温度","温度变化量","温度是多少","温度是八十");
  await answerReport("X plus Y","X plus Y 二元方程与代入消元","X plus Y","X 等于 Y");
});

test("多句原话可隔离不足五分钟的 ASR 失配，五分钟及打印段仍拦截",()=>{
  const run=(duration:number,detail="比较直角三角形的边长和角度")=>L.parseArchive(JSON.stringify({segments:[
    {kind:"讲题",start:"0:00",end:"5:00",focus:"税收"},
    {kind:"讲题",start:"5:00",end:fmt(300+duration),focus:"general equation",detail},
  ]}),"[老师 0:00-4:59] 税收\n[老师 5:00-5:55] 直角三角形\n[老师 6:00-6:20] 看这个直角三角形");
  for (const duration of [138,286,299]) {
    const a=run(duration);
    assert.equal(a.segments[1].line,undefined);
    assert.deepEqual(requiredTopics(a).report,["税收"]);
  }
  assert.throws(()=>run(300),/未命中/);
  assert.throws(()=>run(286,"打印直角三角形练习文件"),/未命中/);
});

test("二稿漏主题不能用被拒首稿拼接出互相矛盾的结论", async () => {
  for (const cause of ["知识点", "评分", "隐私"]) {
    const first = good();
    first.parentSummary += "学生十道题全部答对。";
    if (cause === "知识点") first.report.mastery[0].status = "基本掌握";
    if (cause === "评分") first.parentSummary += "正确率100%。";
    if (cause === "隐私") first.parentSummary += "联系 teacher@example.com";
    const second = good();
    second.parentSummary = "练习了条件概率。";
    second.report.performance = "学生十道题全部答错。";
    let calls = 0;
    const result = L.writeSummary(async () => JSON.stringify(++calls === 1 ? first : second), meta, parse(), prompts, [transcript]);
    await assert.rejects(result, /家长总结正文缺少/);
    assert.equal(calls, 2);
  }
});

test("写作额度用尽后续跑保留最终校验分类，不泄露原文，不再次请求", async () => {
  for (const [last, expected] of [
    [JSON.stringify({...good(), parentSummary:"练习条件概率。"}), /家长总结缺少教学主题/],
    [JSON.stringify({...good(), parentSummary:"联系 teacher@example.com"}), /私事或联系方式/],
    ['{"bad":sensitive}', /JSON/],
  ] as const) {
    let saved!: RunState, calls = 0;
    const run = new ReportRun("final", null, async s => { saved = structuredClone(s); });
    const model = async () => ++calls === 1 ? JSON.stringify({...good(), parentSummary:"正确率90%。"}) : last;
    await assert.rejects(writeReport(meta,parse(),prompts,model,[transcript],run));
    assert.equal(saved.tries.writing,2);
    assert.equal(saved.writingRetry,undefined);
    assert.doesNotMatch(JSON.stringify(saved),/teacher@|sensitive|正态分布|首次输出/);
    await assert.rejects(writeReport(meta,parse(),prompts,model,[transcript],new ReportRun("final",saved)),
      e => e instanceof ReviewRequired && expected.test(e.message));
    assert.equal(calls,2);
  }
});

test("写作二次请求超时或网关返回非 JSON 时记录实际错误，不能回退到无效首稿", async t => {
  const {chat} = await import("../functions/classroom-api/index");
  t.mock.method(console,"warn",()=>{});
  const previous = { ...process.env };
  Object.assign(process.env,{AI_BASE_URL:"https://ai.invalid",AI_API_KEY:"fake",AI_MODEL:"fake"});
  t.after(()=>{ for (const k of ["AI_BASE_URL","AI_API_KEY","AI_MODEL"]) {
    if (previous[k] == null) delete process.env[k]; else process.env[k] = previous[k];
  }});
  for (const [status, code] of [[0,"TIMEOUT"], [451,"HTTP_451"], [200,"INVALID_RESPONSE"]] as const) {
    const fake = t.mock.method(globalThis,"fetch",async () => {
      if (!status) throw new DOMException("secret","TimeoutError");
      return new Response("<body>secret</body>", {status});
    });
    let calls = 0;
    const run = new ReportRun();
    await assert.rejects(run.write(meta,parse(),prompts,async (...args) =>
      ++calls === 1 ? '{"bad":secret}' : chat(...args), [transcript]), ReviewRequired);
    assert.equal(run.state.issues?.writing.code,code);
    assert.equal(calls,2);
    assert.doesNotMatch(JSON.stringify(run.state),/secret/);
    fake.mock.restore();
  }
});

test("抽档案区分当堂练习、课后作业和老师承诺发题，纠错时也保留约束", () => {
  for (const retry of ["", "核对环节时间"]) {
    const prompt = L.archivePrompt("合成课堂记录", "自定义规则", retry);
    assert.match(prompt, /当堂练习.*明确要求课后/);
    assert.match(prompt, /老师答应课后发题.*课后约定/);
    assert.match(prompt, /不推断题量或截止时间/);
  }
});

test("最小公倍数的明确整数结论与题目不符时拒绝，保留方法、正确答案和纠错叙述", async () => {
  for (const text of ["求12、18、20的 lowest common multiple，先分解质因数，再列举 multiples 找到首个共同倍数120。", "6和8的最小公倍数是48。"]) {
    const d = good();
    d.report.content.push(text);
    await assert.rejects(write(d), /最小公倍数/);
  }
  const d = good();
  d.parentSummary += "12、18、20的最小公倍数是180。6和8的最小公倍数先误写成48，后改为24。练习列举倍数。";
  await write(d);
});
