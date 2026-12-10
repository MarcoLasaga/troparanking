import { useState } from 'react';
import { colorForId } from '@/lib/colors';

/** Local, neutral placeholder used when a friend has no picture yet. */
export function Portrait({ seed, className = '' }: { seed: string; className?: string }) {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 33 + seed.charCodeAt(i)) >>> 0;
  const hue = h % 360;
  return (
    <svg viewBox="0 0 100 125" preserveAspectRatio="xMidYMid slice" className={`block h-full w-full ${className}`} aria-hidden="true">
      <rect width="100" height="125" fill={`hsl(${hue} 16% 84%)`} />
      <circle cx="50" cy="47" r="18" fill={`hsl(${hue} 16% 66%)`} />
      <path d="M12 125c0-27 17-41 38-41s38 14 38 41z" fill={`hsl(${hue} 16% 66%)`} />
    </svg>
  );
}

export function Avatar({ name, userId, size = 28, ring = true }: { name: string; userId: string; size?: number; ring?: boolean }) {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const text = ((parts[0]?.[0] ?? '?') + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase();
  return (
    <span
      title={name}
      className={`inline-flex shrink-0 items-center justify-center rounded-full font-semibold text-[#171717] ${ring ? 'ring-2 ring-bg' : ''}`}
      style={{ width: size, height: size, background: colorForId(userId), fontSize: Math.max(9, size * 0.38) }}
    >
      {text}
    </span>
  );
}

/** Account avatar: falls back to initials when there is no profile picture. */
export function UserAvatar({ name, userId, src, size = 28, ring = true }: { name: string; userId: string; src?: string; size?: number; ring?: boolean }) {
  const [failed, setFailed] = useState(false);
  if (src && !failed) {
    return (
      <img
        src={src}
        alt=""
        referrerPolicy="no-referrer"
        onError={() => setFailed(true)}
        className={`block shrink-0 rounded-full object-cover ${ring ? 'ring-2 ring-bg' : ''}`}
        style={{ width: size, height: size }}
      />
    );
  }
  return <Avatar name={name} userId={userId} size={size} ring={ring} />;
}
