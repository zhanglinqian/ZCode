import type { PairedDeviceTransport } from "@zcode/shared/paired-devices";
import { cn } from "@/components/lib/utils.js";

/**
 * 配对连接当前使用的承载（docs/paired-devices §7.1「连接方式的展示」）。
 *
 * 三种方式沿用同一对端点：LAN 是直线，P2P 是点到点的交叉弧线，中继在中间加转发节点。
 * 它是「方式」不是「状态」，所以用中性色，不借用成功/警告色。
 */
const TRANSPORT_ICON = {
  lan: (
    <>
      <rect x="2" y="8" width="6" height="8" rx="1.5" />
      <rect x="16" y="8" width="6" height="8" rx="1.5" />
      <path d="M8 12h8" />
    </>
  ),
  p2p: (
    <>
      <rect x="1" y="9" width="5" height="6" rx="1.5" />
      <rect x="18" y="9" width="5" height="6" rx="1.5" />
      <path d="M6 12h2M16 12h2M8 9.5c2.2-2 5.8-2 8 0M8 14.5c2.2 2 5.8 2 8 0" />
    </>
  ),
  relay: (
    <>
      <rect x="1" y="9" width="5" height="6" rx="1.5" />
      <rect x="18" y="9" width="5" height="6" rx="1.5" />
      <path d="M6 12h4.4M13.6 12H18" />
      <circle cx="12" cy="13" r="1.6" fill="currentColor" stroke="none" />
      <path d="M9.5 9.2a3.6 3.6 0 0 1 5 0M7.4 6.8a6.6 6.6 0 0 1 9.2 0" />
    </>
  ),
} as const satisfies Record<PairedDeviceTransport, React.ReactNode>;

export function PairedDeviceTransportIcon({
  transport,
  label,
  className,
}: {
  transport: PairedDeviceTransport;
  /** 无障碍名称与悬停标题。 */
  label: string;
  className?: string;
}) {
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      data-transport={transport}
      className={cn("inline-flex shrink-0 items-center text-muted-foreground", className)}
    >
      <svg
        aria-hidden="true"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        className="size-3.5"
      >
        {TRANSPORT_ICON[transport]}
      </svg>
    </span>
  );
}
