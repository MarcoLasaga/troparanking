export function LogoMark({ size = 22 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect x="2" y="3.5" width="20" height="4" rx="1" fill="currentColor" />
      <rect x="2" y="10" width="14" height="4" rx="1" fill="currentColor" opacity=".7" />
      <rect x="2" y="16.5" width="8" height="4" rx="1" fill="currentColor" opacity=".4" />
    </svg>
  );
}

export function Logo({ compact = false }: { compact?: boolean }) {
  return (
    <span className="inline-flex items-center gap-2 text-fg">
      <LogoMark />
      {!compact && <span className="text-[15px] font-semibold tracking-[0.02em]">RANKED</span>}
    </span>
  );
}
