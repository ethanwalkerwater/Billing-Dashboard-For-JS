/** 只进演示包：演示把整套服务端放进小程序里跑，这几样小程序没有 */
const g = globalThis as any;
g.structuredClone ??= (v: unknown) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
g.URLSearchParams ??= class { list: [string, string][]; constructor(q = "") { this.list = (q || "").split("&").filter(Boolean).map((x) => x.split("=").map(decodeURIComponent) as [string, string]); } [Symbol.iterator]() { return this.list[Symbol.iterator](); } };
export {};
