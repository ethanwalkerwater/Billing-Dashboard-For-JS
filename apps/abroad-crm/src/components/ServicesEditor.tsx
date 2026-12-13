import { Check, Minus, Plus } from "lucide-react";

import { SERVICES } from "@/lib";
import type { ServiceItem } from "@/lib";
import { cn } from "@/cn";

/** 原系统的服务勾选器：点选服务，带数量的服务用 − / + 调整 */
export function ServicesEditor({ value, onChange }: { value: ServiceItem[]; onChange: (items: ServiceItem[]) => void }) {
  const items = value;
  const isSelected = (key: string) => items.some((i) => i.type === key);
  const getQty = (key: string) => items.find((i) => i.type === key)?.qty ?? 1;
  const toggle = (key: string) => onChange(isSelected(key) ? items.filter((i) => i.type !== key) : [...items, { type: key, qty: 1 }]);
  const setQty = (key: string, qty: number) => onChange(items.map((i) => (i.type === key ? { ...i, qty: Math.max(1, Math.min(20, qty)) } : i)));
  return (
    <div className="flex flex-wrap gap-1.5">
      {SERVICES.map((def) => {
        const selected = isSelected(def.key);
        const qty = getQty(def.key);
        const hasQty = "qty" in def;
        return (
          <div key={def.key} className="flex items-stretch">
            <button
              type="button"
              onClick={() => toggle(def.key)}
              className={cn(
                "inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium border transition-colors",
                hasQty && selected ? "rounded-l" : "rounded",
                selected ? "bg-primary/10 text-primary border-primary/30" : "bg-background text-muted-foreground border-border hover:border-primary/30 hover:text-foreground",
              )}
            >
              {selected && <Check className="h-2.5 w-2.5 shrink-0" />}
              {def.label}
              {"note" in def && <span className="text-[9px] opacity-60">({def.note})</span>}
            </button>
            {hasQty && selected && (
              <div className="flex items-center border-t border-b border-r border-primary/30 rounded-r overflow-hidden">
                <button type="button" aria-label="减少" onClick={() => setQty(def.key, qty - 1)} className="px-1.5 py-1 text-primary hover:bg-primary/10 transition-colors"><Minus className="h-2.5 w-2.5" /></button>
                <span className="px-1.5 text-[11px] font-semibold text-primary min-w-[20px] text-center">×{qty}</span>
                <button type="button" aria-label="增加" onClick={() => setQty(def.key, qty + 1)} className="px-1.5 py-1 text-primary hover:bg-primary/10 transition-colors"><Plus className="h-2.5 w-2.5" /></button>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** 紧凑只读展示（列表行） */
export function ServicesDisplay({ value }: { value: ServiceItem[] | null | undefined }) {
  const items = value ?? [];
  if (items.length === 0) return <span className="text-muted-foreground text-[11px]">—</span>;
  return (
    <div className="flex flex-wrap gap-1">
      {items.map((item) => {
        const def = SERVICES.find((d) => d.key === item.type);
        return (
          <span key={item.type} className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-primary/8 text-primary text-[10px] font-medium border border-primary/15">
            {def?.label ?? item.type}
            {def && "qty" in def && item.qty > 1 && <span className="opacity-70">×{item.qty}</span>}
          </span>
        );
      })}
    </div>
  );
}
