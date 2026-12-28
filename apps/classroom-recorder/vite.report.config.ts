import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

// 完整报告网页 + 后台 + 工作台：静态托管到 https://app.jsjy.asia/classroom/report.html、/classroom/admin/、/classroom/workbench/，数据走同域 /classroom-api
// admin.html 是旧地址，只做跳转
// sw.js 要放在 /classroom/ 根下才管得到后台和工作台；/work/ 那份由 deploy:web 复制。/classroom/ 本身没有页面，跳到后台
const rootFiles = {
  name: 'classroom-root-files',
  generateBundle(this: { emitFile(file: { type: 'asset'; fileName: string; source: string }): void }) {
    this.emitFile({ type: 'asset', fileName: 'sw.js', source: readFileSync(new URL('src/web/sw.js', import.meta.url), 'utf8') });
    this.emitFile({ type: 'asset', fileName: 'index.html', source: '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="robots" content="noindex"><title>菁仕课堂后台</title><script>location.replace("/classroom/admin/" + location.hash)</script><a href="/classroom/admin/">打开菁仕课堂后台</a></html>\n' });
  },
};

export default defineConfig({
  base: './',
  plugins: [rootFiles],
  build: {
    target: 'es2022',
    outDir: 'dist-report',
    emptyOutDir: true,
    rollupOptions: { input: { report: fileURLToPath(new URL('report.html', import.meta.url)), admin: fileURLToPath(new URL('admin/index.html', import.meta.url)), workbench: fileURLToPath(new URL('workbench/index.html', import.meta.url)), form: fileURLToPath(new URL('workbench/form.html', import.meta.url)), adminOld: fileURLToPath(new URL('admin.html', import.meta.url)) } },
  },
});
