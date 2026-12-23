import type { ReactNode } from "react";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";

/** 设置页导航行的选中/悬停外观，模型设置与执行引擎共用。 */
export function settingsNavigationItemClassName(selected: boolean) {
  return `relative box-border flex h-8 w-full items-center gap-2 rounded-lg border px-2 py-1 text-left text-ui-base font-medium transition-colors max-md:size-8 max-md:justify-center max-md:gap-0 max-md:px-0 ${
    selected
      ? "border-border-hover bg-card-selected text-foreground"
      : "border-transparent text-foreground hover:border-border-hover/60"
  } disabled:cursor-not-allowed disabled:opacity-60`;
}

/** 设置页侧栏分组容器。 */
export function SettingsNavigationPane({ children }: { children: ReactNode }) {
  return <aside className="px-1.5 py-3 md:px-2 md:py-2">{children}</aside>;
}

/** 设置页侧栏分组标题与列表。 */
export function SettingsNavigationGroup({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1">
      <div className="flex h-7 items-center px-2 py-1 max-md:hidden">
        <h3 className="text-ui-sm font-semibold text-foreground-subtlest">{title}</h3>
      </div>
      <div className="flex flex-col gap-1 max-md:items-center">{children}</div>
    </div>
  );
}

/**
 * 通用设置页导航项：图标 + 文本 + 可选尾随状态。
 * 模型设置页的拖拽排序行保持自己的 DOM 结构，但复用同一 appearance class。
 */
export function SettingsNavigationItem({
  label,
  selected,
  onSelect,
  icon,
  trailing,
  disabled,
  testId,
}: {
  label: string;
  selected: boolean;
  onSelect: () => void;
  icon?: ReactNode;
  trailing?: ReactNode;
  disabled?: boolean;
  testId?: string;
}) {
  return (
    <ControlHintTooltip title={label} side="right">
      <button
        type="button"
        disabled={disabled}
        aria-label={label}
        aria-selected={selected}
        data-state={selected ? "selected" : "idle"}
        data-testid={testId}
        onClick={onSelect}
        className={settingsNavigationItemClassName(selected)}
      >
        {icon ? <span className="flex shrink-0 items-center text-current">{icon}</span> : null}
        <span className="flex min-w-0 flex-1 items-center gap-1.5 max-md:sr-only">
          <span className="min-w-0 truncate">{label}</span>
        </span>
        {trailing}
      </button>
    </ControlHintTooltip>
  );
}
