/**
 * 微信小程序构建：miniprogram/ → dist-mini/（用微信开发者工具打开 dist-mini）。
 *   node scripts/build-mini.mjs --demo   假数据，整套服务端跑在小程序里，不联网
 *   WX_APP_ID=wx… node scripts/build-mini.mjs   正式包
 */
import { build } from "esbuild";
import { cpSync, globSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = join(root, "miniprogram"), demo = process.argv.includes("--demo"), out = join(root, demo ? "dist-mini-demo" : "dist-mini");
const appid = process.env.WX_APP_ID || (demo ? "touristappid" : "");
if (!appid) { console.error("正式包要有小程序的 AppID：WX_APP_ID=wx… npm run build:mini；只看演示用 npm run demo:mini"); process.exit(1); }

// 只清文件不删目录：开发者工具正开着这个目录时，删目录会让它报错
mkdirSync(out, { recursive: true });
for (const f of globSync("**/*", { cwd: out })) if (statSync(join(out, f), { throwIfNoEntry: false })?.isFile() && f !== "project.private.config.json") rmSync(join(out, f));
cpSync(src, out, { recursive: true, filter: (f) => !/\.ts$/.test(f) });

await build({
  entryPoints: globSync("**/*.ts", { cwd: src }).filter((f) => /(^app|\/index)\.ts$/.test(f)).map((f) => join(src, f)),
  outdir: out, outbase: src, bundle: true, format: "cjs", platform: "neutral", target: "es2018", minify: !demo, legalComments: "none", logLevel: "warning",
  alias: { "node:crypto": join(root, "src/demo/crypto.ts") }, // 只有演示包带服务端
  define: { __DEMO__: String(demo), __API__: JSON.stringify(process.env.SCHEDULE_API || "https://app.jsjy.asia/schedule-api") },
  ...(demo ? { inject: [join(src, "shim.ts")] } : {}),
});

/** 图标和网页同一套（lucide），按用到的名字生成 */
const text = globSync("**/*.{wxml,ts}", { cwd: src }).map((f) => readFileSync(join(src, f), "utf8")).join("\n");
const KIND = { one: "user", group: "users", drill: "pencil-line", evening: "moon", exam: "flag", team: "presentation", duo: "messages-square", parent: "house", consult: "message-circle", block: "ban" };
const used = [...new Set([...text.matchAll(/(?<![\w-])i-([a-z][a-z-]+)/g)].map((m) => m[1]))];
const icons = fileURLToPath(import.meta.resolve("lucide-react")).replace(/\/dist\/.*$/, "/dist/esm/icons");
async function mask(name) {
  const node = (await import(join(icons, `${name}.mjs`))).__iconNode;
  if (!node) throw new Error(`图标 ${name} 读不到图形`);
  const body = node.map(([tag, a]) => `<${tag} ${Object.entries(a).filter(([k]) => k !== "key").map(([k, v]) => `${k}='${v}'`).join(" ")}/>`).join("");
  return `url("data:image/svg+xml,${encodeURIComponent(`<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='#000' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'>${body}</svg>`).replace(/'/g, "%27")}")`;
}
const css = [".i { display: inline-block; flex: none; width: 18px; height: 18px; background-color: currentColor; -webkit-mask-position: center; -webkit-mask-size: contain; -webkit-mask-repeat: no-repeat; }", ".i.s { width: 14px; height: 14px; }", ".i.l { width: 24px; height: 24px; }"];
for (const n of used) css.push(`.i-${n} { -webkit-mask-image: ${await mask(n)}; }`);
for (const [k, n] of Object.entries(KIND)) css.push(`.k-${k} { -webkit-mask-image: ${await mask(n)}; }`);
css.push(`.logo { background: url("data:image/svg+xml;base64,${readFileSync(join(root, "src/web/logo-blue.svg")).toString("base64")}") center / contain no-repeat; }`);
writeFileSync(join(out, "icons.wxss"), css.join("\n"));

writeFileSync(join(out, "project.config.json"), JSON.stringify({ appid, projectname: "schedule", compileType: "miniprogram", miniprogramRoot: "./", setting: { urlCheck: !demo, es6: false, enhance: false, minified: false, postcss: true } }, null, 2));
const size = globSync("**/*", { cwd: out }).reduce((n, f) => { const s = statSync(join(out, f)); return n + (s.isFile() ? s.size : 0); }, 0);
if (size > 2 * 1024 * 1024) { console.error(`包 ${(size / 1024 / 1024).toFixed(2)}MB，超过微信主包 2MB`); process.exit(1); }
console.log(`${relative(process.cwd(), out)} ${(size / 1024).toFixed(0)}KB，${used.length} 个图标`);
