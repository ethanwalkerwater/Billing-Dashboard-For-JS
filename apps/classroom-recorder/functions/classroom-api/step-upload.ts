import { once } from "node:events";
import http from "node:http";
import https from "node:https";
import { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";

function storageError(type: string | number) {
  return new Response(JSON.stringify({ error: { type: `storage_${type}` } }), { status: 502 });
}

export async function uploadStep(
  url: string, { start, end }: { start: number; end: number }, signal: AbortSignal,
  endpoint: string, key: string, input: unknown,
): Promise<Response> {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= end)
    throw new RangeError("Invalid audio range");
  signal.throwIfAborted();
  const target = new URL(endpoint);
  const transport = target.protocol === "https:" ? https : http;
  const prefix = '{"audio":{"data":"';
  const suffix = JSON.stringify({ audio: { data: "", input } }).slice(prefix.length);
  const want = end - start;
  const length = prefix.length + 4 * Math.ceil(want / 3) + Buffer.byteLength(suffix);
  let source = new URL(url);
  let audio: http.IncomingMessage;
  for (let hops = 0; ; hops++) {
    audio = await new Promise<http.IncomingMessage>((resolve, reject) => {
      const client = source.protocol === "https:" ? https : http;
      client.get(source, { signal, headers: { range: `bytes=${start}-${end - 1}`, "accept-encoding": "identity" } }, resolve).on("error", reject);
    });
    if (![301, 302, 303, 307, 308].includes(audio.statusCode!) || !audio.headers.location || hops === 3) break;
    audio.destroy();
    const next = new URL(audio.headers.location, source);
    if (source.protocol === "https:" && next.protocol !== "https:") return storageError("redirect");
    source = next;
  }
  const range = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(audio.headers["content-range"] ?? "");
  if (audio.statusCode !== 206 || !range || Number(range[1]) !== start || Number(range[2]) !== end - 1 ||
      (range[3] !== "*" && Number(range[3]) < end) || (audio.headers["content-encoding"] ?? "identity") !== "identity") {
    audio.destroy();
    return storageError(audio.statusCode ?? 0);
  }

  const stop = new AbortController();
  try {
    return await new Promise<Response>((resolve, reject) => {
      const req = transport.request(target, { method: "POST", signal, headers: {
        authorization: `Bearer ${key}`, "content-type": "application/json", "content-length": length,
        accept: "text/event-stream", "accept-encoding": "identity",
      } });
      req.on("error", reject);
      // 写端阻塞时没有挂起的 read，也要及时处理存储断连。
      audio.on("error", fail);
      req.on("close", () => reject(new Error("Step connection closed before response")));
      req.on("response", (res) => {
        const status = res.statusCode!;
        if (status < 200 || status > 599) return fail(new Error(`Invalid Step status: ${status}`));
        // 提前拒绝时保留错误正文；未校验完音频就返回成功不能当作识别结果。
        if (!req.writableEnded && status < 300) {
          return fail(new Error("Step responded before upload completed"));
        }
        if (!req.writableEnded) res.once("close", () => req.destroy());
        const empty = [204, 205, 304].includes(status);
        if (empty) res.resume();
        resolve(new Response(empty ? null : Readable.toWeb(res) as ReadableStream<Uint8Array>, { status }));
      });

      async function send() {
        const base64 = new StringDecoder("base64");
        let got = 0;
        req.write(prefix);
        for await (const value of audio) {
          if (stop.signal.aborted) return;
          got += value.length;
          if (got > want) return mismatch("long");
          if (!req.write(base64.write(value))) await once(req, "drain", { signal: stop.signal });
        }
        if (got !== want) return mismatch("short");
        req.end(base64.end() + suffix);
      }
      function mismatch(type: string) {
        resolve(storageError(type));
        req.destroy();
      }
      function fail(error: unknown) {
        if (stop.signal.aborted) return;
        reject(error);
        req.destroy();
      }
      send().catch(fail);
    });
  } finally {
    stop.abort();
    audio.destroy();
  }
}
