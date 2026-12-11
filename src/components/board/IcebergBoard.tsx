import { useMemo, useState, type CSSProperties, type RefObject } from 'react';
import { ChevronDown, ChevronUp, Inbox } from 'lucide-react';
import { useBoard } from '@/hooks/BoardContext';
import { useIsMobile } from '@/hooks/useMedia';
import { inkFor, lerpColor, seeded } from '@/lib/colors';
import { containerId, UNRANKED_CONTAINER, type Tier } from '@/types';
import { BoardDnd } from './BoardDnd';
import { DropZone } from './DropZone';
import { FriendCard } from './FriendCard';
import { ExportTitle } from './BoardHeader';

interface Props {
  exportRef: RefObject<HTMLDivElement>;
  onOpenFriend: (id: string) => void;
}

/* ------------------------------------------------------------------ geometry
 * The iceberg is one continuous silhouette. `profile(k)` gives its width (as a fraction of the
 * scene) at layer boundary k (0 = apex, 1 = waterline, n = bottom). Every layer clips its own slice
 * of that silhouette with a polygon whose top and bottom edges use the same boundary values, so the
 * layers join seamlessly no matter how tall each one grows.
 */
function profileFn(n: number, mobile: boolean) {
  const top = mobile ? 0.58 : 0.42;
  const waterline = mobile ? 0.8 : 0.56;
  const bulge = mobile ? 0.97 : 0.92;
  const lower = mobile ? 0.9 : 0.8;
  const bottom = mobile ? 0.66 : 0.5;
  const raw: Array<[number, number]> = [[0, top], [Math.min(1, 1 / n), waterline], [0.5, bulge], [0.8, lower], [1, bottom]];
  const pts = raw.sort((a, b) => a[0] - b[0]).filter((p, i, arr) => i === arr.length - 1 || arr[i + 1][0] !== p[0]);
  return (k: number) => {
    const u = Math.max(0, Math.min(1, k / n));
    for (let i = 0; i < pts.length - 1; i++) {
      const [u0, w0] = pts[i];
      const [u1, w1] = pts[i + 1];
      if (u >= u0 && u <= u1) return w0 + ((w1 - w0) * (u - u0)) / (u1 - u0 || 1);
    }
    return pts[pts.length - 1][1];
  };
}

const NOISE = 0.045;
const jitterL = (k: number) => (k === 0 ? 0 : (seeded(k * 7 + 1) - 0.5) * NOISE * 100);
const jitterR = (k: number) => (k === 0 ? 0 : (seeded(k * 7 + 2) - 0.5) * NOISE * 100);

interface Shape { clip: string; padL: number; padR: number; topL: number; topR: number; }

function layerShape(i: number, n: number, w: (k: number) => number): Shape {
  const edge = (k: number) => ({ l: 50 - w(k) * 50 + jitterL(k), r: 50 + w(k) * 50 + jitterR(k) });
  const t = edge(i);
  const b = edge(i + 1);
  const at = (y: number) => {
    const wob = (seeded(i * 13 + y) - 0.5) * 3.2;
    return { l: t.l + (b.l - t.l) * (y / 100) + wob, r: t.r + (b.r - t.r) * (y / 100) - wob };
  };
  const m1 = at(34);
  const m2 = at(68);
  const last = i === n - 1;
  const pts: Array<[number, number]> = [[t.l, 0], [m1.l, 34], [m2.l, 68]];
  if (last) {
    const span = b.r - b.l;
    pts.push([b.l, 90], [b.l + span * 0.24, 100], [b.l + span * 0.5, 94], [b.l + span * 0.74, 100], [b.r, 90]);
  } else {
    pts.push([b.l, 100], [b.r, 100]);
  }
  pts.push([m2.r, 68], [m1.r, 34], [t.r, 0]);
  const clip = `polygon(${pts.map(([x, y]) => `${x.toFixed(2)}% ${y}%`).join(', ')})`;
  const innerL = Math.max(t.l, m1.l, m2.l, b.l);
  const innerR = Math.min(t.r, m1.r, m2.r, b.r);
  return { clip, padL: innerL + 3, padR: 100 - innerR + 3, topL: t.l, topR: t.r };
}

/* ------------------------------------------------------------------- colours */
const WATER_TOP = '#7CC8E8';
const WATER_BOTTOM = '#06162E';
const ICE_TOP = '#F4FBFF';
const ICE_BOTTOM = '#5B87B3';

function waterAt(f: number) { return lerpColor(WATER_TOP, WATER_BOTTOM, Math.min(1, Math.max(0, f))); }

function Bubbles({ seed, count = 7 }: { seed: number; count?: number }) {
  return (
    <div className="pointer-events-none absolute inset-0 overflow-hidden" aria-hidden="true" data-export-hide>
      {Array.from({ length: count }, (_, i) => {
        const size = 3 + seeded(seed * 17 + i) * 6;
        const style: CSSProperties = {
          left: `${4 + seeded(seed * 31 + i * 3) * 92}%`,
          bottom: `${seeded(seed * 5 + i) * 20}px`,
          width: size, height: size,
          animationDelay: `${seeded(seed * 11 + i) * 9}s`,
          animationDuration: `${7 + seeded(seed * 3 + i) * 6}s`,
        };
        return <span key={i} className="bubble absolute animate-rise rounded-full border border-white/40 bg-white/10" style={style} />;
      })}
    </div>
  );
}

function Peak({ w0, topL, topR }: { w0: number; topL: number; topR: number }) {
  // The base of the peak matches the top edge of the first layer exactly.
  const apex = 50 + (seeded(3) - 0.5) * 6;
  const base = `${topL.toFixed(2)},100 ${topR.toFixed(2)},100`;
  const spanL = topL + (apex - topL) * 0.34;
  const spanR = topR - (topR - apex) * 0.3;
  return (
    <svg className="block h-[88px] w-full sm:h-[128px]" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true" data-w={w0}>
      <defs>
        <linearGradient id="peakLight" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#FFFFFF" />
          <stop offset="1" stopColor="#DCEEF8" />
        </linearGradient>
        <linearGradient id="peakShade" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#C4DCEC" />
          <stop offset="1" stopColor="#E9F5FC" />
        </linearGradient>
      </defs>
      <polygon points={`${topL.toFixed(2)},100 ${spanL.toFixed(2)},48 ${apex.toFixed(2)},4 ${base.split(' ')[1]}`} fill="url(#peakLight)" />
      <polygon points={`${apex.toFixed(2)},4 ${spanR.toFixed(2)},40 ${topR.toFixed(2)},100 ${(apex - 2).toFixed(2)},100`} fill="url(#peakShade)" />
      <polyline points={`${spanL.toFixed(2)},48 ${(apex + 2).toFixed(2)},34 ${(apex - 1).toFixed(2)},100`} fill="none" stroke="#B5D2E4" strokeWidth="0.4" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

function Sky() {
  return (
    <div className="pointer-events-none absolute inset-0 overflow-hidden" aria-hidden="true">
      <div className="absolute -right-6 top-5 h-28 w-28 rounded-full" style={{ background: 'radial-gradient(circle, rgba(255,247,214,.95) 0%, rgba(255,240,190,.55) 38%, rgba(255,240,190,0) 70%)' }} />
      <div className="absolute left-[8%] top-10 h-3 w-24 rounded-full bg-white/60 blur-[2px]" />
      <div className="absolute left-[18%] top-[70px] h-2.5 w-16 rounded-full bg-white/50 blur-[2px]" />
    </div>
  );
}

function Waterline({ color }: { color: string }) {
  return (
    <div className="pointer-events-none absolute inset-x-0 top-0 z-[5] h-5 -translate-y-1/2 overflow-hidden" aria-hidden="true">
      <svg className="wave h-full w-[200%] animate-drift" viewBox="0 0 200 20" preserveAspectRatio="none">
        <path d="M0 10 Q 25 1 50 10 T 100 10 T 150 10 T 200 10 V20 H0 Z" fill={color} opacity=".92" />
        <path d="M0 10 Q 25 1 50 10 T 100 10 T 150 10 T 200 10" fill="none" stroke="rgba(255,255,255,.55)" strokeWidth="0.8" vectorEffect="non-scaling-stroke" />
      </svg>
    </div>
  );
}

const depthName = (i: number, n: number) => (i === 0 ? 'Surface' : i === n - 1 && n > 2 ? 'Abyss' : `${i * 40} m`);

export function IcebergBoard({ exportRef, onOpenFriend }: Props) {
  const { tiers, friendsByTier, canEdit } = useBoard();
  const mobile = useIsMobile();
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const n = tiers.length;
  const unranked = friendsByTier.get(null) ?? [];
  const toggle = (id: string) => setCollapsed((s) => { const x = new Set(s); x.has(id) ? x.delete(id) : x.add(id); return x; });

  const layers = useMemo(() => {
    const w = profileFn(Math.max(n, 1), mobile);
    return tiers.map((t, i) => {
      const f = n > 1 ? i / (n - 1) : 0;
      const waterF = n > 2 ? Math.max(0, (i - 1) / (n - 2)) : f;
      const iceTop = lerpColor(ICE_TOP, ICE_BOTTOM, Math.min(1, f * 0.95));
      const iceBottom = lerpColor(ICE_TOP, ICE_BOTTOM, Math.min(1, (i + 1) / n));
      return {
        tier: t, i,
        shape: layerShape(i, n, w),
        bgTop: i === 0 ? '#CDE9F6' : waterAt(waterF),
        bgBottom: i === 0 ? '#9FD3EC' : waterAt(Math.min(1, waterF + 1 / Math.max(1, n - 2))),
        iceTop, iceBottom,
        ink: inkFor(lerpColor(iceTop, iceBottom, 0.5)),
        waterline: waterAt(0),
      };
    });
  }, [tiers, n, mobile]);

  return (
    <BoardDnd overlaySize="sm">
      <div className="space-y-3">
        {/* Unranked tray stays within reach while scrolling the long scene */}
        <section
          data-export-hide
          aria-label="Not ranked"
          className="sticky top-[56px] z-30 rounded-lg border border-line bg-surface/95 backdrop-blur-sm md:top-[60px]"
        >
          <div className="flex items-center gap-2 px-3 pt-2 text-xs font-medium text-muted">
            <Inbox size={14} /> Not ranked <span className="text-muted/70">{unranked.length}</span>
          </div>
          <DropZone
            id={UNRANKED_CONTAINER}
            itemIds={unranked.map((f) => f.id)}
            hint="Everyone is ranked"
            className="flex min-h-[88px] flex-nowrap items-start gap-2 overflow-x-auto px-3 pb-2.5 pt-2 text-muted"
          >
            {unranked.map((f) => <FriendCard key={f.id} friend={f} size="sm" ink="rgb(var(--fg))" onOpen={onOpenFriend} />)}
          </DropZone>
        </section>

        <div ref={exportRef} className="overflow-hidden rounded-xl border border-line bg-bg">
          <div className="px-4 pt-3"><ExportTitle /></div>
          {n === 0 ? (
            <p className="p-8 text-center text-sm text-muted">Add a tier to start building the iceberg.</p>
          ) : (
            <div className="relative">
              {layers.map(({ tier, i, shape, bgTop, bgBottom, iceTop, iceBottom, ink, waterline }) => (
                <Layer
                  key={tier.id}
                  tier={tier} index={i} total={n} shape={shape}
                  bgTop={bgTop} bgBottom={bgBottom} iceTop={iceTop} iceBottom={iceBottom} ink={ink} waterline={waterline}
                  collapsed={collapsed.has(tier.id)} onToggle={() => toggle(tier.id)}
                  onOpenFriend={onOpenFriend} canEdit={canEdit}
                />
              ))}
            </div>
          )}
        </div>
      </div>
    </BoardDnd>
  );
}

interface LayerProps {
  tier: Tier; index: number; total: number; shape: Shape;
  bgTop: string; bgBottom: string; iceTop: string; iceBottom: string; ink: string; waterline: string;
  collapsed: boolean; onToggle: () => void; onOpenFriend: (id: string) => void; canEdit: boolean;
}

function Layer({
  tier, index, total, shape, bgTop, bgBottom, iceTop, iceBottom, ink, waterline, collapsed, onToggle, onOpenFriend,
}: LayerProps) {
  const { friendsByTier } = useBoard();
  const friends = friendsByTier.get(tier.id) ?? [];
  const underwater = index > 0;
  const muted = ink === '#FFFFFF' ? 'rgba(255,255,255,.72)' : 'rgba(23,23,23,.62)';

  return (
    <section
      data-tier-id={tier.id}
      aria-label={`${tier.name} layer ${tier.label}`}
      className="relative overflow-hidden"
      style={{ background: `linear-gradient(to bottom, ${bgTop}, ${bgBottom})` }}
    >
      {index === 0 && <Sky />}
      {index === 1 && <Waterline color={waterline} />}
      {underwater && index <= 2 && (
        <div
          className="pointer-events-none absolute inset-0 opacity-40"
          aria-hidden="true"
          style={{
            background: 'repeating-linear-gradient(104deg, rgba(255,255,255,0) 0 46px, rgba(255,255,255,.16) 70px, rgba(255,255,255,0) 104px)',
            maskImage: 'linear-gradient(to bottom, #000, transparent)',
            WebkitMaskImage: 'linear-gradient(to bottom, #000, transparent)',
          }}
        />
      )}
      {underwater && <Bubbles seed={index + 1} />}

      <span
        className="pointer-events-none absolute left-3 top-3 hidden text-[11px] font-medium md:block"
        style={{ color: underwater ? 'rgba(255,255,255,.65)' : 'rgba(10,50,80,.6)' }}
      >
        {depthName(index, total)}
      </span>

      {index === 0 && <Peak w0={0} topL={shape.topL} topR={shape.topR} />}

      <div className="relative mx-auto w-full max-w-[1100px]">
        <div
          className="relative"
          style={{
            clipPath: shape.clip,
            color: ink,
            background: [
              'linear-gradient(112deg, rgba(255,255,255,.34) 0%, rgba(255,255,255,0) 36%)',
              'linear-gradient(248deg, rgba(0,24,64,.16) 0%, rgba(0,24,64,0) 42%)',
              `linear-gradient(176deg, ${iceTop}, ${iceBottom})`,
            ].join(', '),
            paddingLeft: `${shape.padL}%`,
            paddingRight: `${shape.padR}%`,
            paddingTop: index === 0 ? 8 : 26,
            paddingBottom: 30,
            minHeight: collapsed ? 120 : 168,
          }}
        >
          <div className="pointer-events-none absolute inset-0 opacity-60 mix-blend-soft-light" style={{ backgroundImage: 'url(/assets/grain.svg)' }} aria-hidden="true" />
          <div className="relative flex items-center gap-2.5">
            <span className="text-2xl font-bold leading-none tracking-tight sm:text-3xl">{tier.name}</span>
            <span className="min-w-0 flex-1 truncate text-[11px] font-semibold leading-tight sm:text-xs" style={{ color: muted }}>
              {tier.label}
              <span className="ml-2 font-normal">{friends.length}</span>
            </span>
            <button
              type="button"
              data-export-hide
              onClick={onToggle}
              aria-expanded={!collapsed}
              aria-label={collapsed ? `Expand ${tier.name} layer` : `Collapse ${tier.name} layer`}
              title={collapsed ? 'Expand layer' : 'Collapse layer'}
              className="rounded-md p-1.5 transition-colors hover:bg-black/10"
              style={{ color: ink }}
            >
              {collapsed ? <ChevronDown size={16} /> : <ChevronUp size={16} />}
            </button>
          </div>
          <DropZone
            id={containerId(tier.id)}
            itemIds={friends.map((f) => f.id)}
            className={`relative mt-3 flex flex-wrap items-start justify-center ${collapsed ? 'gap-1.5' : 'gap-2.5'} min-h-[56px] rounded-md`}
            hint="Drop here"
          >
            {friends.map((f) => (
              <FriendCard key={f.id} friend={f} size={collapsed ? 'xs' : 'sm'} ink={ink} onOpen={onOpenFriend} />
            ))}
          </DropZone>
        </div>
      </div>
    </section>
  );
}
