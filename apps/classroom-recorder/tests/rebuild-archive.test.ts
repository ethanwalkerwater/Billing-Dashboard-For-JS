import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

// 在隔离进程调用实际 CLI。文件与数据库都在进程内模拟，不加载密钥、不联网。
test("历史重建实际入口按试跑版本提交，冲突或旧结果不写，手改总结与链接保持原值", () => {
  const script = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import assert from "node:assert/strict";
    import {createHash} from "node:crypto";
    const before={version:11,rules:"规则",parent:"总结",report:"- homework：作业",meeting:"会议"};
    const after={...before,version:12,report:"- review：复习方法，1–2 句"};
    const promptHash=createHash("sha256").update(JSON.stringify([after.rules,after.parent,after.report,after.meeting])).digest("hex");
    const oldRead=fs.readFileSync;
    const data={ok:true,row:{_id:"recA"},contentRevision:7,audioVersion:3,generatedVersion:12,promptHash,archive:{rules:3},reportData:{report:{topic:"数学"}}};
    fs.readFileSync=(file,...args)=>{
      if(String(file).endsWith("/server.env"))return "";
      if(String(file).endsWith("/recA.json"))return JSON.stringify(data);
      if(String(file).endsWith("/recB.json"))return JSON.stringify({...data,row:{_id:"recB"},contentRevision:6});
      if(String(file).endsWith("/changed.json"))return JSON.stringify({...data,promptHash:"changed"});
      if(String(file).endsWith("/legacy.json"))return JSON.stringify({...data,generatedVersion:undefined});
      return oldRead(file,...args);
    };
    const oldList=fs.readdirSync;
    fs.readdirSync=(path,...args)=>String(path).endsWith("/outputs/classroom-rebuild")?["recA.json","recB.json","legacy.json","changed.json"]:oldList(path,...args);
    const mode=process.argv[1];
    if(mode==="trial"){
      const mkdir=fs.mkdirSync;
      fs.mkdirSync=(path,...args)=>String(path).endsWith("/outputs/classroom-rebuild")?undefined:mkdir(path,...args);
      fs.writeFileSync=(file,raw)=>{
        assert.ok(String(file).endsWith("/recA.json"));
        const result=JSON.parse(raw);
        assert.equal(result.generatedVersion,12);
        assert.equal(result.promptHash,promptHash);
        console.log("试跑版本正确");
        process.exit(0);
      };
    }
    syncBuiltinESMExports();
    let calls=0;
    globalThis.fetch=async (url,init)=>{
      if(mode==="trial"||mode==="--publish-prompts"){
        if(url.includes("classroom_prompts?"))return Response.json([before]);
        if(init.method==="POST"){
          const [{createdAt,createdBy,...row}]=JSON.parse(init.body);
          assert.deepEqual(row,after);
          calls++;
          return Response.json([]);
        }
        return Response.json(url.includes("select=_id,student")?[data.row]:[]);
      }
      if(url.includes("classroom_prompts?")){assert.match(url,/version=in[.][(]12[)]/);return Response.json([after]);}
      assert.equal(init.method,"PATCH");
      const q=new URL(url).searchParams;
      assert.equal(q.get("stage"),"eq.done");
      assert.equal(q.get("rawReport"),"is.null");
      assert.equal(q.get("audioVersion"),"eq.3");
      assert.equal(q.get("activeManualUploadId"),"is.null");
      assert.match(q.get("lockedUntil"),/^lt[.]\\d+$/);
      assert.equal(init.headers.prefer,"return=representation");
      const {updatedAt,...patch}=JSON.parse(init.body);
      assert.deepEqual(patch,{archive:data.archive,report:data.reportData.report,promptVersion:12});
      calls++;
      return Response.json(q.get("contentRevision")==="eq.7"?[{_id:"recA"}]:[]);
    };
    process.argv=["node","script",mode];
    process.on("exit",()=>assert.equal(calls,mode==="--write"?2:mode==="trial"?0:1));
    await import("./scripts/rebuild-archive.ts");
  `;
  const run=(mode:string)=>spawnSync(process.execPath,["--import","tsx","--input-type=module","-e",script,"--",mode],{encoding:"utf8"});
  const trial=run("trial");
  assert.equal(trial.status,0,trial.stderr);
  assert.match(trial.stdout,/试跑版本正确/);
  const publish=run("--publish-prompts");
  assert.equal(publish.status,0,publish.stderr);
  assert.match(publish.stdout,/已发布提示词 v12/);
  const r=run("--write");
  assert.equal(r.status,0,r.stderr);
  assert.match(r.stdout,/recA 已写库/);
  assert.match(r.stdout,/recB 课程已变化/);
  assert.match(r.stdout,/缺少生成时/);
  assert.match(r.stdout,/与试跑不一致/);
});