// React Hook 顺序检查：组件或自定义 Hook 里，提前 return 之后不能再调用 useXxx（否则切换状态时整页白屏，第 23 轮踩过）。
// 用 TypeScript 自带的语法树扫描 src/，不引入 eslint。
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import ts from "typescript";

const walk = (d: string, out: string[] = []): string[] => {
  for (const f of readdirSync(d)) { const p = join(d, f); if (statSync(p).isDirectory()) walk(p, out); else if (/\.tsx?$/.test(f)) out.push(p); }
  return out;
};

test("组件和 Hook 里没有写在提前 return 之后的 useXxx 调用", () => {
  const problems: string[] = [];
  for (const file of walk(fileURLToPath(new URL("../src", import.meta.url)))) {
    const sf = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const check = (body: ts.Block, name: string) => {
      let returned = false;
      for (const st of body.statements) {
        const hooks: ts.CallExpression[] = [];
        const findHooks = (x: ts.Node) => { if (ts.isFunctionLike(x)) return; if (ts.isCallExpression(x) && /^use[A-Z]/.test(x.expression.getText(sf))) hooks.push(x); ts.forEachChild(x, findHooks); };
        findHooks(st);
        if (returned && hooks.length) problems.push(`${file}:${sf.getLineAndCharacterOfPosition(hooks[0].getStart(sf)).line + 1} ${name}`);
        let hasReturn = false;
        const findReturn = (x: ts.Node) => { if (ts.isFunctionLike(x)) return; if (ts.isReturnStatement(x)) hasReturn = true; ts.forEachChild(x, findReturn); };
        findReturn(st);
        if (hasReturn) returned = true;
      }
    };
    const visit = (n: ts.Node) => {
      if ((ts.isFunctionDeclaration(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n)) && n.body && ts.isBlock(n.body)) {
        const name = n.name?.getText(sf) ?? (ts.isVariableDeclaration(n.parent) ? n.parent.name.getText(sf) : "");
        if (/^[A-Z]|^use[A-Z]/.test(name)) check(n.body, name);
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  assert.deepEqual(problems, []);
});
