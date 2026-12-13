import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

// 和其他模块共用同一个 CloudBase 静态托管，本站挂在 /blacklist/ 子目录下。
export default defineConfig({
  base: "/blacklist/",
  plugins: [react()],
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  server: { host: "0.0.0.0", port: 4188 },
  build: { outDir: "dist", emptyOutDir: true },
});
