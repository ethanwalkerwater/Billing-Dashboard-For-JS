import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

// 在隔离进程调用实际 CLI。文件与数据库都在进程内模拟，不加载密钥、不联网。
test("历史重建实际入口按试跑版本提交，冲突或旧结果不写，手改总结与链接保持原值", () => {
  const script = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import assert from "node:assert/strict";
    const oldRead=fs.readFileSync;
    const data={ok:true,row:{_id:"recA"},contentRevision:7,audioVersion:3,generatedVersion:11,archive:{rules:3},reportData:{report:{topic:"数学"}}};
    fs.readFileSync=(file,...args)=>{
      if(String(file).endsWith("/server.env"))return "";
      if(String(file).endsWith("/recA.json"))return JSON.stringify(data);
      if(String(file).endsWith("/recB.json"))return JSON.stringify({...data,row:{_id:"recB"},contentRevision:6});
      if(String(file).endsWith("/legacy.json"))return JSON.stringify({...data,generatedVersion:undefined});
      return oldRead(file,...args);
    };
    const oldList=fs.readdirSync;
    fs.readdirSync=(path,...args)=>String(path).endsWith("/outputs/classroom-rebuild")?["recA.json","recB.json","legacy.json"]:oldList(path,...args);
    syncBuiltinESMExports();
    let calls=0;
    globalThis.fetch=async (url,init)=>{
      if(url.includes("classroom_prompts?"))return Response.json([{version:99}]);
      assert.equal(init.method,"PATCH");
      const q=new URL(url).searchParams;
      assert.equal(q.get("stage"),"eq.done");
      assert.equal(q.get("rawReport"),"is.null");
      assert.equal(q.get("audioVersion"),"eq.3");
      assert.equal(q.get("activeManualUploadId"),"is.null");
      assert.match(q.get("lockedUntil"),/^lt[.]\\d+$/);
      assert.equal(init.headers.prefer,"return=representation");
      const {updatedAt,...patch}=JSON.parse(init.body);
      assert.deepEqual(patch,{archive:data.archive,report:data.reportData.report,promptVersion:11});
      calls++;
      return Response.json(q.get("contentRevision")==="eq.7"?[{_id:"recA"}]:[]);
    };
    process.argv=["node","script","--write"];
    process.on("exit",()=>assert.equal(calls,2));
    await import("./scripts/rebuild-archive.ts");
  `;
  const r=spawnSync(process.execPath,["--import","tsx","--input-type=module","-e",script],{encoding:"utf8"});
  assert.equal(r.status,0,r.stderr);
  assert.match(r.stdout,/recA 已写库/);
  assert.match(r.stdout,/recB 课程已变化/);
  assert.match(r.stdout,/缺少生成时/);
});