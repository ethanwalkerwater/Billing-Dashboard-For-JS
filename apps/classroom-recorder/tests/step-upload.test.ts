import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { uploadStep } from "../functions/classroom-api/step-upload";

const input = { language: "中文", model: 'a"b' };

async function local(t: TestContext, handler: RequestListener) {
  const server = createServer(handler).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const host = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return (size: number, signal = AbortSignal.timeout(5000)) =>
    uploadStep(host + "/audio", { start: 7, end: 7 + size }, signal, host + "/step", "test", input);
}

test("跨块 base64、UTF-8 JSON、长度与原请求逐字节相同，首块在存储结束前发出", async t => {
  for (const size of [1, 2, 3, 131071, 131072, 131073]) {
    const data = Buffer.from(Array.from({ length: size }, (_, i) => i % 256));
    const expected = JSON.stringify({ audio: { data: data.toString("base64"), input } });
    let finish: (() => void) | undefined;
    const upload = await local(t, (req, res) => {
      if (req.url === "/audio") {
        assert.equal(req.headers.range, `bytes=7-${size + 6}`);
        res.writeHead(206, { "Content-Range": `bytes 7-${size + 6}/${size + 7}` });
        if (size < 4) return res.end(data);
        res.write(data.subarray(0, 1001));
        finish = () => res.end(data.subarray(1001));
        return;
      }
      assert.equal(req.method, "POST");
      assert.equal(req.headers.authorization, "Bearer test");
      assert.equal(req.headers.accept, "text/event-stream");
      assert.equal(req.headers["accept-encoding"], "identity");
      assert.equal(req.headers["content-type"], "application/json");
      assert.equal(req.headers["content-length"], String(Buffer.byteLength(expected)));
      const chunks: Buffer[] = [];
      req.on("data", chunk => {
        chunks.push(chunk);
        if (finish && Buffer.concat(chunks).length > 30) { finish(); finish = undefined; }
      });
      req.on("end", () => {
        assert.deepEqual(Buffer.concat(chunks), Buffer.from(expected));
        res.end("data: ok\n\n");
      });
    });
    assert.equal(await (await upload(size)).text(), "data: ok\n\n");
  }
});

test("拒绝非 206、错误范围和非法总长度，不启动 POST", async t => {
  for (const range of ["", "bytes 8-9/10", "bytes 7-8/10", "bytes 7-9/9", "bytes 7-9/10x"]) {
    const upload = await local(t, (req, res) => {
      assert.equal(req.url, "/audio");
      res.writeHead(range ? 206 : 200, { "Content-Range": range });
      res.write("ignored");
    });
    const r = await upload(3);
    assert.equal(r.status, 502);
    assert.deepEqual(await r.json(), { error: { type: range ? "storage_206" : "storage_200" } });
  }
});

test("少字节和末尾多字节都不会完成 POST", async t => {
  for (const type of ["short", "long"]) {
    const upload = await local(t, (req, res) => {
      if (req.url === "/audio") {
        res.writeHead(206, { "Content-Range": "bytes 7-9/*" });
        res.write(type === "short" ? "12" : "123");
        setTimeout(() => res.end(type === "short" ? "" : "4"), 20);
      } else req.resume().on("end", () => assert.fail("unexpected complete POST"));
    });
    const r = await upload(3);
    assert.equal(r.status, 502);
    assert.deepEqual(await r.json(), { error: { type: "storage_" + type } });
  }
});

for (const mode of ["abort", "disconnect", "early success", "early error", "source error"]) {
  test(`${mode} 释放两端连接`, { timeout: 4000 }, async t => {
    const controller = new AbortController();
    let sourceClosed: Promise<unknown>, stepClosed: Promise<unknown>, dropSource: () => void;
    const upload = await local(t, (req, res) => {
      if (req.url === "/audio") {
        sourceClosed = once(res, "close");
        dropSource = () => res.destroy();
        res.writeHead(206, { "Content-Range": "bytes 7-12/13" });
        res.write("abc");
        return;
      }
      stepClosed = once(res, "close");
      if (mode === "abort") controller.abort();
      if (mode === "disconnect") res.destroy();
      if (mode === "source error") dropSource();
      if (mode === "early success") res.end("ok");
      if (mode === "early error") {
        res.writeHead(429);
        res.write("slow ");
        setTimeout(() => res.end("down"), 30);
      }
    });
    const result = upload(6, controller.signal);
    if (mode === "early error") {
      const r = await result;
      assert.equal(r.status, 429);
      assert.equal(await r.text(), "slow down");
    } else await assert.rejects(result);
    await Promise.all([sourceClosed!, stepClosed!]);
  });
}

test("SSE 返回后仍能取消", { timeout: 3000 }, async t => {
  const controller = new AbortController();
  const upload = await local(t, (req, res) => {
    if (req.url === "/audio") res.writeHead(206, { "Content-Range": "bytes 7-9/10" }).end("abc");
    else req.resume().on("end", () => res.write("data: partial"));
  });
  const response = await upload(3, controller.signal);
  controller.abort();
  await assert.rejects(response.text());
});

test("阶跃不读请求时，背压传至存储，取消可中断 drain 等待", { timeout: 5000 }, async t => {
  const controller = new AbortController();
  const size = 64 * 1024 * 1024, chunk = Buffer.alloc(65536);
  let sent = 0;
  let sourceClosed: Promise<unknown>, stepClosed: Promise<unknown>;
  const upload = await local(t, (req, res) => {
    if (req.url === "/audio") {
      sourceClosed = once(res, "close");
      res.writeHead(206, { "Content-Range": `bytes 7-${size + 6}/*` });
      function write() {
        while (sent < size) {
          sent += chunk.length;
          if (!res.write(chunk)) return;
        }
        res.end();
      }
      res.on("drain", write);
      write();
    } else {
      stepClosed = once(res, "close");
      req.pause();
      setTimeout(() => {
        controller.abort();
        req.resume();
      }, 500);
    }
  });
  await assert.rejects(upload(size, controller.signal), { name: "AbortError" });
  assert.ok(sent > 0 && sent < size, `storage sent ${sent} bytes`);
  await Promise.all([sourceClosed!, stepClosed!]);
});

test("存储签名重定向保留 Range，阶跃凭据只发往识别端", async t => {
  const upload = await local(t, (req, res) => {
    if (req.url === "/step") return req.resume().on("end", () => res.end("ok"));
    assert.equal(req.headers.authorization, undefined);
    assert.equal(req.headers.range, "bytes=7-9");
    if (req.url === "/audio") return res.writeHead(302, { location: "/signed" }).end();
    res.writeHead(206, { "Content-Range": "bytes 7-9/10" }).end("abc");
  });
  assert.equal(await (await upload(3)).text(), "ok");
});
