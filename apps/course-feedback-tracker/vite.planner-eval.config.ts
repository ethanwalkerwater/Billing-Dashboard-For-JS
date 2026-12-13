import { fileURLToPath } from "node:url";
import { defineConfig, mergeConfig } from "vite";
import feedbackConfig from "./vite.config";

export default mergeConfig(feedbackConfig, defineConfig({
  base: "/planner-eval/",
  plugins: [{
    name: "planner-eval-dev-entry",
    configureServer(server) {
      server.middlewares.use((request, _response, next) => {
        if (request.url && /^\/planner-eval\/(?:\?|$)/.test(request.url)) {
          request.url = request.url.replace("/planner-eval/", "/planner-eval/planner-eval.html");
        }
        next();
      });
    },
  }],
  server: { port: 4187, strictPort: true },
  build: {
    outDir: "dist-planner-eval",
    rollupOptions: { input: fileURLToPath(new URL("./planner-eval.html", import.meta.url)) },
  },
}));
