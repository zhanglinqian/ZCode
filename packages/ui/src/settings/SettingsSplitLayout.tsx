import type { ComponentProps, ReactNode } from "react";

type DivProps = ComponentProps<"div"> & Record<`data-${string}`, string | undefined>;

/**
 * 设置页「左侧导航 + 右侧详情」双栏外壳。
 * 模型设置与执行引擎共用同一套尺寸与滚动结构，避免各页复制 Tailwind 类后分叉。
 */
export function SettingsSplitLayout({
  navigation,
  children,
  panelProps,
  navigationProps,
  detailProps,
}: {
  navigation: ReactNode;
  children: ReactNode;
  panelProps?: DivProps;
  navigationProps?: DivProps;
  detailProps?: DivProps;
}) {
  return (
    <div className="overflow-clip rounded-xl border border-border bg-card">
      <div
        {...panelProps}
        className={`grid min-h-[36rem] grid-cols-[56px_minmax(0,1fr)] gap-0 md:grid-cols-[224px_minmax(0,1fr)] ${panelProps?.className ?? ""}`}
      >
        <div
          {...navigationProps}
          className={`min-w-0 border-r border-border ${navigationProps?.className ?? ""}`}
        >
          {navigation}
        </div>
        <div
          {...detailProps}
          className={`relative min-w-0 p-4 pb-20 sm:p-6 sm:pb-24 ${detailProps?.className ?? ""}`}
        >
          {children}
        </div>
      </div>
    </div>
  );
}
