import { Copy, Download, ExternalLink } from "lucide-react";
import QRCode from "qrcode";
import { useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { buildPlannerEvalFormUrl } from "@/domain/planner-form-url";
import type { PlannerEvalFormSide, PlannerEvalTask } from "../server/planner-eval/types";
import { downloadBlob } from "./qr";

export function PlannerEvalQrDialog({ task, side, onSideChange, onClose, parentBase, studentBase }: {
  task: PlannerEvalTask | null;
  side: PlannerEvalFormSide;
  onSideChange: (side: PlannerEvalFormSide) => void;
  onClose: () => void;
  parentBase: string;
  studentBase: string;
}) {
  const [qr, setQr] = useState<{ url: string; image: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const url = task ? buildPlannerEvalFormUrl({ baseUrl: side === "parent" ? parentBase : studentBase,
    plannerName: task.plannerName, studentName: task.studentName, evalMonth: task.evalMonth, side }) : "";
  const image = qr?.url === url ? qr.image : "";
  const label = side === "parent" ? "家长版" : "学生版";

  useEffect(() => {
    let active = true;
    setCopied(false);
    setError(null);
    if (url) {
      const modules = QRCode.create(url, { errorCorrectionLevel: "M" }).modules.size + 8;
      void QRCode.toDataURL(url, { errorCorrectionLevel: "M", margin: 4, scale: Math.max(4, Math.floor(640 / modules)) })
        .then((value) => { if (active) setQr({ url, image: value }); })
        .catch(() => { if (active) setError("二维码生成失败，请关闭后重试。"); });
    }
    return () => { active = false; };
  }, [url]);

  async function downloadCard() {
    if (!task || !image) return;
    try {
      const img = new Image();
      img.src = image;
      await img.decode();
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(720, img.width + 80);
      canvas.height = canvas.width + 270;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("当前浏览器无法生成图片");
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.textAlign = "center";
      ctx.fillStyle = "#18181b";
      ctx.font = '600 32px system-ui, "PingFang SC", sans-serif';
      ctx.fillText(`规划服务评价 · ${label}`, canvas.width / 2, 64);
      ctx.font = '28px system-ui, "PingFang SC", sans-serif';
      ctx.fillText(`规划老师：${task.plannerName}`, canvas.width / 2, 120, canvas.width - 64);
      ctx.fillText(`学生：${task.studentName}`, canvas.width / 2, 166, canvas.width - 64);
      ctx.font = '24px system-ui, "PingFang SC", sans-serif';
      ctx.fillText(`评价月份：${task.evalMonth}`, canvas.width / 2, 210);
      ctx.drawImage(img, (canvas.width - img.width) / 2, 240);
      ctx.fillText("菁仕教育", canvas.width / 2, canvas.height - 28);
      const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob((v) => v ? resolve(v) : reject(new Error("生成 PNG 失败")), "image/png"));
      const filename = `${task.studentName}-${task.plannerName}-${task.evalMonth}-${label}.png`.replace(/[\\/:*?"<>|]/g, "_");
      downloadBlob(blob, filename);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "下载失败，请重试");
    }
  }

  return <Dialog open={task != null} onOpenChange={(open) => !open && onClose()}>
    <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-md">
      <DialogHeader>
        <DialogTitle>发放评价问卷</DialogTitle>
        <DialogDescription>{task?.studentName} · {task?.plannerName} · {task?.evalMonth}</DialogDescription>
      </DialogHeader>
      <Tabs value={side} onValueChange={(value) => onSideChange(value as PlannerEvalFormSide)}>
        <TabsList className="grid w-full grid-cols-2">
          <TabsTrigger value="parent">家长版</TabsTrigger><TabsTrigger value="student">学生版</TabsTrigger>
        </TabsList>
      </Tabs>
      <div className="rounded-xl border bg-zinc-50 p-4 text-center">
        <p className="font-semibold">规划服务评价 · {label}</p>
        <p className="mt-2 text-sm text-zinc-700">规划老师：{task?.plannerName}</p>
        <p className="mt-1 text-sm text-zinc-700">学生：{task?.studentName}</p>
        {image ? <img src={image} alt={`${task?.studentName}评价${task?.plannerName}的${label}二维码`}
          className="mx-auto mt-3 h-auto w-full max-w-64" /> : <p role="status" className="py-16 text-sm">正在生成二维码…</p>}
        <p className="mt-2 text-xs text-zinc-600">已预填老师、学生和评价月份</p>
      </div>
      {error ? <p role="alert" className="text-sm text-orange-700">{error}</p> : null}
      <Button disabled={!image} onClick={() => void downloadCard()}><Download />下载二维码 PNG</Button>
      <div className="grid grid-cols-2 gap-2">
        <Button variant="outline" onClick={() => void navigator.clipboard.writeText(url).then(() => setCopied(true)).catch(() => setError("复制失败，请使用「打开问卷」。"))}>
          <Copy />{copied ? "已复制" : "复制链接"}
        </Button>
        <Button variant="outline" asChild><a href={url} target="_blank" rel="noreferrer"><ExternalLink />打开问卷</a></Button>
      </div>
    </DialogContent>
  </Dialog>;
}
