import { createHash, createHmac, timingSafeEqual } from "node:crypto";

/** 登录凭证：内容 + 签名，核对它不用查库。账号的 ver 变了就作废（ver 在快照里） */
export interface Session { a: string; v: number; exp: number }
const b64 = (s: string | Buffer) => Buffer.from(s).toString("base64url");
const mac = (body: string, secret: string) => createHmac("sha256", secret).update(body).digest();

export function sign(s: Session, secret: string): string {
  const body = b64(JSON.stringify(s));
  return `${body}.${b64(mac(body, secret))}`;
}
export function verify(token: string, secret: string, now: number): Session | null {
  const [body, tag] = token.split(".");
  if (!body || !tag) return null;
  const got = Buffer.from(tag, "base64url"), want = mac(body, secret);
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  try {
    const s = JSON.parse(Buffer.from(body, "base64url").toString()) as Session;
    return s.exp > now ? s : null;
  } catch { return null; }
}
export const hash = (s: string) => createHash("sha256").update(s).digest("hex");
