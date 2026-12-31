import test from "node:test";
import assert from "node:assert/strict";
import * as L from "../src/server/logic";
import { timedLines } from "../src/transcript-coverage";
import { extractArchive } from "../functions/classroom-api/index";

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
  }), /待核对/);
  assert.deepEqual([calls,peak],[4,4]);
});

test("定向修复只更新漏写的一份，校验清理后的可见内容", async () => {
  for (const field of ["parentSummary", "report"] as const) {
    const broken = good();
    if (field === "parentSummary") broken.parentSummary = "今天只练习了打印。";
    else broken.report.content = ["打印"];
    let calls = 0;
    const out = await L.writeSummary(async m => {
      if (++calls === 1) return JSON.stringify(broken);
      assert.ok(m.at(-1)!.content.includes("只返回含 " + field));
      return JSON.stringify({ parentSummary: "篡改", report: {}, [field]: good()[field] });
    }, meta, parse(), prompts, [transcript]);
    assert.equal(out.parentSummary, good().parentSummary);
    assert.deepEqual(out.report.content, good().report.content);
    assert.equal(calls, 2);
  }
});
test("同秒师生发言按原词区分，应声和教师示范均不能证明学生独立完成", async () => {
  const source = transcript.replace("条件概率例题讲解", "条件概率例题讲解\n[学生 66:48-66:49] 分母是五\n[学生 66:48-66:50] 嗯");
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
test("跨续跑只补未完成块，切模型和修复共享两个额外请求", async () => {
  const { ReportRun, NeedMoreTime } = await import("../functions/classroom-api/report-run");
  let saved: import("../functions/classroom-api/report-run").RunState | undefined;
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
  const save = async (s: import("../functions/classroom-api/report-run").RunState) => { saved=structuredClone(s); };
  await assert.rejects(new ReportRun("one",null,save,()=>calls ? 0 : 120000).extract(transcript,prompts,extract),NeedMoreTime);
  assert.equal(Object.keys(saved!.blocks).length,3);
  const run = new ReportRun("one",saved,save);
  await run.extract(transcript,prompts,extract);
  assert.equal(calls,5);
  const model = run.model("writing",async()=>{ if (++calls===6) throw Error("503"); return "ok"; });
  await model([]);
  const chapter = new ReportRun("one",saved,save).model("chapters",async()=> { calls++; throw Error("429"); });
  await assert.rejects(chapter([]),/预算/);
  assert.equal(calls,8);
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
  const source = "[老师 00:00-00:10] 条件概率\n[学生 00:12-00:20] 分母是五\n[老师 10:00-19:59] 力矩讲解";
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

test("四块健康路径共六次，坏一块共七次，归章不重写正文", async () => {
  const {ReportRun} = await import("../functions/classroom-api/report-run");
  const {writeReport} = await import("../functions/classroom-api/index");
  for (const bad of [false,true]) {
    let requests=0, writing=0, chapters=0, n=0;
    const run=new ReportRun();
    const model:L.Chat=async m=>{
      requests++;
      const prompt=m[0].content;
      if (prompt.includes("切成环节")) {
        if (bad && requests===2) return "{}";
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
        return JSON.stringify({chapters:Array.from({length:8},(_,i)=>({
          from:Math.floor(i*n/8),to:Math.floor((i+1)*n/8)-1,cat:"例题精讲",title:"讲解例题",point:"条件概率",
        }))});
      }
      writing++;
      return JSON.stringify(good());
    };
    const a=await run.extract(transcript,prompts,model);
    n=a.segments.length;
    const out=await writeReport(meta,a,prompts,model,[transcript],run);
    assert.equal(out.parentSummary,good().parentSummary);
    assert.deepEqual([requests,writing,chapters],[bad?7:6,1,1]);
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
