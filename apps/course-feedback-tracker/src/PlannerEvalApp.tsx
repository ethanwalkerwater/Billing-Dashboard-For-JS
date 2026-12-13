import { useEffect, useState } from "react";
import { LoginPage } from "./web/LoginPage";
import { PlannerEval } from "./web/PlannerEval";
import { auth, completeFeishuLogin } from "./web/cloudbase";

export function PlannerEvalApp() {
  const demo = import.meta.env.DEV && new URLSearchParams(location.search).get("ui") === "planner-eval";
  const [checking, setChecking] = useState(!demo);
  const [signedIn, setSignedIn] = useState(demo);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (demo) return;
    void (async () => {
      try {
        const returning = location.hash.includes("feishu_ticket=");
        const loginError = await completeFeishuLogin();
        const user = await auth.getCurrentUser() as { uid?: string; isAnonymous?: boolean } | null;
        const ok = !loginError && !user?.isAnonymous && Boolean(user?.uid?.startsWith("pe_"));
        // 飞书回跳成功却不是 pe_ 身份 = 线上 feedback-api 没有规划评价代码（2026-12-04 事故），别静默退回登录页
        setError(loginError ?? (returning && !ok ? "飞书登录成功，但服务端没有发规划评价身份，请联系系统管理员检查 feedback-api 版本。" : null));
        setSignedIn(ok);
      } catch {
        setError("登录状态读取失败，请重新登录。");
      } finally {
        setChecking(false);
      }
    })();
  }, [demo]);
  if (checking) return <p role="status" className="p-20 text-center text-sm text-muted-foreground">正在检查登录状态…</p>;
  if (!signedIn) return <LoginPage title="规划服务评价" description="用飞书账号登录规划评价" error={error} />;
  return <PlannerEval onSignOut={async () => { await auth.signOut(); setSignedIn(false); }} />;
}
