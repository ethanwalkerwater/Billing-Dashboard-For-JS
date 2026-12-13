import { useRef, useState } from "react";
import { Download, FileText, Loader2, Trash2, Upload } from "lucide-react";

import { Button } from "@/components/ui/button";
import { cn } from "@/cn";
import { shDate } from "@/lib";
import { fileSize, toast } from "@/ui";

export interface UploadedFile { id: string; name: string; size: number | null; created_at: string; uploaded_by?: string | null }

const MAX = 50 * 1024 * 1024;

/** 原系统的拖拽上传区 + 文件列表。上传由调用方做（签名直传），这里只负责选文件、拦 50 MB */
export function FileUploader({ files, onUpload, onOpen, onDelete, accept = "*/*", label = "上传文件" }: {
  files: UploadedFile[];
  onUpload: (files: File[]) => Promise<void>;
  onOpen: (id: string) => void;
  onDelete?: (file: UploadedFile) => void;
  accept?: string;
  label?: string;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [dragOver, setDragOver] = useState(false);

  const handleFiles = async (fileList: FileList | null) => {
    const list = [...(fileList ?? [])];
    if (!list.length) return;
    const big = list.filter((f) => f.size > MAX);
    if (big.length) return toast(`${big.map((f) => f.name).join("、")} 超过 50 MB，请压缩后再传`);
    if (list.length > 20) return toast("一次最多 20 个文件");
    setUploading(true);
    await onUpload(list);
    setUploading(false);
  };

  return (
    <div className="space-y-3">
      <div
        className={cn("border-2 border-dashed rounded-lg p-6 text-center cursor-pointer transition-colors", dragOver ? "border-primary bg-primary/5" : "border-border hover:border-primary/50 hover:bg-muted/30")}
        role="button"
        tabIndex={0}
        onClick={() => !uploading && inputRef.current?.click()}
        onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); inputRef.current?.click(); } }}
        onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => { e.preventDefault(); setDragOver(false); if (!uploading) void handleFiles(e.dataTransfer.files); }}
      >
        <input ref={inputRef} type="file" multiple accept={accept} className="hidden" onChange={(e) => { void handleFiles(e.target.files); e.target.value = ""; }} />
        {uploading ? (
          <div className="flex flex-col items-center gap-2 text-muted-foreground">
            <Loader2 className="h-8 w-8 animate-spin text-primary" />
            <span className="text-sm">上传中…</span>
          </div>
        ) : (
          <div className="flex flex-col items-center gap-2 text-muted-foreground">
            <Upload className="h-8 w-8 text-primary/60" />
            <span className="text-sm font-medium">{label}</span>
            <span className="text-xs">点击或拖拽文件到此处 · 单个文件不超过 50 MB</span>
          </div>
        )}
      </div>

      {files.length > 0 && (
        <div className="space-y-2">
          {files.map((f) => (
            <div key={f.id} className="flex items-center gap-3 p-3 rounded-lg border bg-card hover:bg-muted/20 transition-colors group">
              <FileText className="h-5 w-5 text-primary/60 shrink-0" />
              <div className="flex-1 min-w-0">
                <button type="button" className="block max-w-full text-left text-sm font-medium truncate hover:text-primary" onClick={() => onOpen(f.id)}>{f.name}</button>
                <p className="text-xs text-muted-foreground">
                  {[fileSize(f.size), f.uploaded_by ? (/链接|表单/.test(f.uploaded_by) ? "表单上传" : `${f.uploaded_by}上传`) : null, shDate(f.created_at)].filter(Boolean).join(" · ")}
                </p>
              </div>
              <div className="flex items-center gap-1 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
                <Button variant="ghost" size="icon" className="h-7 w-7" aria-label={`下载 ${f.name}`} onClick={() => onOpen(f.id)}><Download className="h-4 w-4" /></Button>
                {onDelete ? <Button variant="ghost" size="icon" className="h-7 w-7 text-destructive hover:text-destructive" aria-label={`删除 ${f.name}`} onClick={() => onDelete(f)}><Trash2 className="h-4 w-4" /></Button> : null}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
