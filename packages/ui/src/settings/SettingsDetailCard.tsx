import type { ComponentProps, ReactNode } from "react";

/** 设置详情区内嵌卡片的统一外观：与模型设置详情页一致的 surface 表面。 */
export const settingsDetailCardClassName =
  "space-y-3 rounded-xl border border-border bg-surface p-4";

export function SettingsDetailCard({
  children,
  className = "",
  ...props
}: ComponentProps<"section">) {
  return (
    <section {...props} className={`${settingsDetailCardClassName} ${className}`}>
      {children}
    </section>
  );
}

/** 详情卡片顶部：左侧标题 + 右侧操作。 */
export function SettingsDetailCardHeader({
  title,
  action,
}: {
  title: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="text-ui-base font-medium">{title}</h3>
      {action}
    </div>
  );
}
