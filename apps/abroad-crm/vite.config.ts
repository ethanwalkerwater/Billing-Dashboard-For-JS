import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv } from "vite";

// 和其他教务网站共用 app.jsjy.asia 的 CloudBase 静态托管，挂在 /abroad-crm/ 下（同域，飞书登录状态共用）。
export default defineConfig(({ command, mode }) => {
  // 少了前端环境变量，页面一打开就报错；构建时先拦下来，别把坏包传上去
  if (command === "build" && !loadEnv(mode, process.cwd(), "VITE_").VITE_CLOUDBASE_ENV_ID) {
    throw new Error("缺少 VITE_CLOUDBASE_ENV_ID：先 cp .env.example .env");
  }
  return {
  base: "/abroad-crm/",
  plugins: [react(), tailwindcss()],
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  server: { host: "0.0.0.0", port: 4187, proxy: { "/abroad-api": { target: "https://app.jsjy.asia", changeOrigin: true } } },
  build: { outDir: "dist", emptyOutDir: true },
  };
});
