import { STATUS_CONFIG } from "@/status";
import type { Stage } from "@/lib";
import { cn } from "@/cn";

export function StatusBadge({ status, className }: { status: string; className?: string }) {
  const cfg = STATUS_CONFIG[status as Stage];
  if (!cfg) return null;
  return (
    <span className={cn("status-pill", `status-${status.replace(/_/g, "-")}`, className)}>
      <span className="inline-block rounded-full shrink-0" style={{ width: 6, height: 6, backgroundColor: cfg.color }} />
      {cfg.label}
    </span>
  );
}
