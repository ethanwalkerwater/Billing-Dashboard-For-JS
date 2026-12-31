import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const at = (p: string) => fileURLToPath(new URL(p, import.meta.url));
// 挂在 /schedule/ 下。demo 模式把整套服务端放进浏览器，用编的数据跑，不连任何线上服务
export default defineConfig(({ mode }) => {
  const demo = mode === "demo";
  return {
    base: demo ? "./" : "/schedule/",
    plugins: [react(), ...(demo ? [singleFile()] : [])],
    // 正式包不带演示用的服务端和假数据
    resolve: { alias: { ...(demo ? {} : { "@/demo/seed": at("./src/demo/none.ts") }), "@": at("./src"), ...(demo ? { "node:crypto": at("./src/demo/crypto.ts") } : {}) } },
    server: { host: "127.0.0.1", port: 4192 },
    build: { outDir: demo ? "dist-demo" : "dist", emptyOutDir: true, assetsInlineLimit: demo ? 1e8 : 4096, cssCodeSplit: false, ...(demo ? { rollupOptions: { output: { inlineDynamicImports: true } } } : {}) },
  };
});

/** 演示打成一个 html，双击就能开；file:// 不能加载外部模块脚本 */
function singleFile() {
  return {
    name: "single-file", enforce: "post" as const,
    // 直接引用图标会让 Vite 把同一份品牌标志也移到外部文件。
    transformIndexHtml: { order: "pre" as const, handler: (html: string) => html.replace(/<link rel="icon"[^>]*>/, "") },
    generateBundle(_: unknown, bundle: Record<string, { type: string; code?: string; source?: string | Uint8Array }>) {
      const html = bundle["index.html"];
      let page = String(html.source);
      for (const [name, file] of Object.entries(bundle)) {
        if (file.type === "chunk") { page = page.replace(/<script type="module"[^>]*><\/script>/, () => ""); page = page.replace("</body>", () => `<script type="module">${file.code!.replace(/__VITE_PRELOAD__/g, "void 0").replace(/<\/script/g, "<\\/script")}</script></body>`); delete bundle[name]; }
        else if (name.endsWith(".css")) { page = page.replace(/<link rel="stylesheet"[^>]*>/, () => `<style>${String(file.source)}</style>`); delete bundle[name]; }
      }
      html.source = page;
    },
  };
}
