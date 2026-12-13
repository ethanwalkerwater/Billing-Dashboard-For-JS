import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// 和其他教务网站共用 app.jsjy.asia 的 CloudBase 静态托管，挂在 /st_plan/ 下（同域，飞书登录状态共用）。
export default defineConfig({
  base: "/st_plan/",
  plugins: [react()],
  server: { host: "0.0.0.0", port: 4186 },
  build: { outDir: "dist", emptyOutDir: true },
});
