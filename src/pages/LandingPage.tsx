import { useState } from 'react';
import { ArrowDown, ArrowRight, Eye, Link2, MousePointer2, ShieldCheck, Users } from 'lucide-react';
import { SiteHeader } from '@/components/layout/SiteHeader';
import { Button } from '@/components/ui/Button';
import { Portrait, Avatar } from '@/components/ui/Portrait';
import { CreateBoardDialog } from '@/components/board/CreateBoardDialog';
import { inkFor } from '@/lib/colors';
import { Logo } from '@/components/ui/Logo';

const PREVIEW = [
  { n: 'S', l: 'LEGENDARY', c: '#E2B14B', p: ['Maya', 'Theo'] },
  { n: 'A', l: 'ELITE', c: '#8FC27A', p: ['Jun', 'Ari', 'Noor'] },
  { n: 'B', l: 'SOLID', c: '#5BB5A2', p: ['Leo', 'Sam'] },
  { n: 'C', l: 'MID', c: '#6C9BD1', p: ['Kai'] },
  { n: 'F', l: 'ABSOLUTE CHAOS', c: '#D4707A', p: ['Dex', 'Remy'] },
];

function TierPreview({ rows = PREVIEW, compact = false }: { rows?: typeof PREVIEW; compact?: boolean }) {
  return (
    <div className="space-y-1.5" aria-hidden="true">
      {rows.map((r) => (
        <div key={r.n} className="flex overflow-hidden rounded-md border border-line bg-surface">
          <div className={`flex shrink-0 flex-col items-center justify-center ${compact ? 'w-14 py-2' : 'w-20 py-3 sm:w-28'}`} style={{ background: r.c, color: inkFor(r.c) }}>
            <span className={`${compact ? 'text-xl' : 'text-2xl sm:text-3xl'} font-bold leading-none`}>{r.n}</span>
            {!compact && <span className="mt-1 hidden text-[10px] font-semibold sm:block">{r.l}</span>}
          </div>
          <div className="flex min-h-[64px] flex-1 items-center gap-2 p-2">
            {r.p.map((name) => (
              <div key={name} className={compact ? 'w-10' : 'w-11 sm:w-14'}>
                <div className="aspect-[4/5] overflow-hidden rounded ring-1 ring-black/10"><Portrait seed={name + r.n} /></div>
                <p className="mt-1 truncate text-center text-[10px] font-medium">{name}</p>
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

function IcebergPreview() {
  return (
    <svg viewBox="0 0 300 380" className="h-full w-full" role="img" aria-label="Iceberg with a visible peak above the waterline and deeper layers below">
      <defs>
        <linearGradient id="lp-sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#CDE9F6" /><stop offset="1" stopColor="#A9D8EE" /></linearGradient>
        <linearGradient id="lp-sea" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#6FC0E4" /><stop offset=".5" stopColor="#2A6FA3" /><stop offset="1" stopColor="#07172F" /></linearGradient>
        <linearGradient id="lp-ice" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#FFFFFF" /><stop offset=".5" stopColor="#CFE6F5" /><stop offset="1" stopColor="#5A86B2" /></linearGradient>
      </defs>
      <rect width="300" height="96" fill="url(#lp-sky)" />
      <rect y="96" width="300" height="284" fill="url(#lp-sea)" />
      <circle cx="254" cy="34" r="16" fill="#FFF3C4" opacity=".9" />
      <path d="M0 96 Q 19 90 38 96 T 76 96 T 114 96 T 152 96 T 190 96 T 228 96 T 266 96 T 304 96" fill="none" stroke="#fff" strokeOpacity=".7" strokeWidth="1.5" />
      <polygon points="150,22 128,76 124,98 176,98 172,72" fill="url(#lp-ice)" />
      <polygon points="150,22 172,72 176,98 150,98" fill="#9EC3DD" opacity=".55" />
      <polygon points="124,98 176,98 214,160 238,236 218,304 176,350 138,372 98,338 68,276 58,206 84,142" fill="url(#lp-ice)" opacity=".92" />
      <polygon points="176,98 214,160 238,236 218,304 176,350 160,300 168,200" fill="#0a2a52" opacity=".22" />
      {[['S', 66], ['A', 126], ['B', 196], ['C', 262], ['F', 334]].map(([t, y]) => (
        <g key={t as string}>
          <text x="12" y={y as number} fontSize="13" fontWeight="700" fill={(y as number) > 190 ? '#cfe6f5' : '#173a57'}>{t}</text>
          <line x1="28" y1={(y as number) - 4} x2="46" y2={(y as number) - 4} stroke="#fff" strokeOpacity=".35" />
        </g>
      ))}
      {[[110, 130], [150, 130], [190, 132], [96, 196], [136, 198], [176, 196], [214, 200], [120, 262], [160, 262], [138, 332]].map(([x, y], i) => (
        <circle key={i} cx={x} cy={y} r="11" fill="#E8F2F9" stroke="#fff" strokeOpacity=".7" strokeWidth="1.5" />
      ))}
    </svg>
  );
}

const STEPS = [
  { icon: Users, title: 'Create a board', body: 'Name it, set the question, and drop in pictures of your friends. Bulk upload turns thirty photos into thirty cards in a minute.' },
  { icon: Link2, title: 'Send the link', body: 'Invite friends as editors or viewers with a secure link. No accounts, no passwords, and you can revoke any link later.' },
  { icon: MousePointer2, title: 'Rank together', body: 'Everyone drags people between tiers on their own device. Changes show up live, and nothing is lost when the tab closes.' },
];

export default function LandingPage() {
  const [creating, setCreating] = useState(false);
  const scrollToExperience = () => document.getElementById('experience')?.scrollIntoView({ behavior: 'smooth' });

  return (
    <div>
      <SiteHeader>
        <Button size="sm" variant="primary" onClick={() => setCreating(true)} className="ml-1 hidden sm:inline-flex">Create a Board</Button>
      </SiteHeader>

      <main>
        <section className="mx-auto grid max-w-6xl items-center gap-10 px-4 pb-16 pt-12 sm:px-6 md:pt-20 lg:grid-cols-[1.05fr_1fr] lg:gap-14 lg:pb-24">
          <div>
            <p className="mb-5 text-xs font-medium tracking-[0.16em] text-muted">THE SOCIAL RANKING EXPERIENCE</p>
            <h1 className="text-[44px] font-semibold leading-[1.02] tracking-[-0.045em] sm:text-6xl lg:text-[68px]">
              Your friends.<br />Their rankings.<br />Your decision.
            </h1>
            <p className="mt-6 max-w-md text-[17px] leading-relaxed text-muted">
              Create your own ranking board, invite your friends, and discover where everyone really belongs.
            </p>
            <div className="mt-8 flex flex-wrap gap-3">
              <Button size="lg" variant="primary" icon={<ArrowRight size={17} />} onClick={() => setCreating(true)}>Create a Board</Button>
              <Button size="lg" icon={<ArrowDown size={16} />} onClick={scrollToExperience}>Explore the Experience</Button>
            </div>
            <p className="mt-6 text-sm italic text-muted">Everyone has a place. Some are just deeper than others.</p>
          </div>

          <div className="relative">
            <div className="rounded-2xl border border-line bg-surface p-3 shadow-pop sm:p-4">
              <div className="mb-3 flex items-center justify-between px-1">
                <p className="text-sm font-semibold tracking-tight">Who Has the Best Aura?</p>
                <span className="text-[11px] text-muted">Preview</span>
              </div>
              <TierPreview />
            </div>
          </div>
        </section>

        <section id="experience" className="scroll-mt-16 border-y border-line bg-surface">
          <div className="mx-auto max-w-6xl px-4 py-16 sm:px-6 md:py-24">
            <h2 className="max-w-xl text-3xl font-semibold tracking-[-0.03em] sm:text-4xl">From a group chat joke to a ranked verdict in three steps.</h2>
            <ol className="mt-12 grid gap-10 md:grid-cols-3">
              {STEPS.map((s, i) => (
                <li key={s.title}>
                  <div className="flex items-center gap-3">
                    <span className="text-sm tabular-nums text-muted">0{i + 1}</span>
                    <span className="h-px flex-1 bg-line" />
                    <s.icon size={18} className="text-muted" />
                  </div>
                  <h3 className="mt-5 text-lg font-semibold tracking-tight">{s.title}</h3>
                  <p className="mt-2 text-[15px] leading-relaxed text-muted">{s.body}</p>
                </li>
              ))}
            </ol>
          </div>
        </section>

        <section className="mx-auto max-w-6xl px-4 py-16 sm:px-6 md:py-24">
          <div className="max-w-xl">
            <h2 className="text-3xl font-semibold tracking-[-0.03em] sm:text-4xl">One ranking, two ways to see it.</h2>
            <p className="mt-4 text-[15px] leading-relaxed text-muted">
              Classic is the tier list you know. Iceberg turns the very same data into a descent: the best sit in the sunlight, the rest sink into the dark. Move someone in either view and the other updates.
            </p>
          </div>
          <div className="mt-10 grid gap-5 md:grid-cols-2">
            <div className="rounded-2xl border border-line bg-surface p-5">
              <p className="mb-4 text-sm font-semibold">Classic</p>
              <TierPreview rows={PREVIEW.slice(0, 4)} compact />
            </div>
            <div className="overflow-hidden rounded-2xl border border-line bg-surface p-5">
              <p className="mb-4 text-sm font-semibold">Iceberg</p>
              <div className="mx-auto aspect-[300/380] max-h-[420px] overflow-hidden rounded-lg"><IcebergPreview /></div>
            </div>
          </div>
        </section>

        <section className="border-t border-line bg-surface">
          <div className="mx-auto grid max-w-6xl items-center gap-12 px-4 py-16 sm:px-6 md:py-24 lg:grid-cols-2">
            <div>
              <h2 className="text-3xl font-semibold tracking-[-0.03em] sm:text-4xl">Everyone ranks at once.</h2>
              <p className="mt-4 max-w-md text-[15px] leading-relaxed text-muted">
                Boards live in a real database and sync over realtime connections. See who is online, watch cards move as friends drag them, and follow a cosmetic feed of recent changes.
              </p>
              <ul className="mt-8 space-y-4 text-[15px]">
                {[
                  [Users, 'Live presence shows who is on the board right now.'],
                  [ShieldCheck, 'Owner, editor and viewer roles enforced in the database.'],
                  [Eye, 'Read-only links for friends who just want to watch.'],
                ].map(([Icon, text]) => {
                  const I = Icon as typeof Users;
                  return <li key={text as string} className="flex items-start gap-3"><I size={18} className="mt-0.5 shrink-0 text-muted" />{text as string}</li>;
                })}
              </ul>
            </div>
            <div className="rounded-2xl border border-line bg-bg p-4 sm:p-5" aria-hidden="true">
              <div className="mb-4 flex items-center justify-between">
                <div className="flex -space-x-1.5">
                  {['Maya', 'Jun', 'Ari', 'Leo'].map((n) => <Avatar key={n} name={n} userId={n} size={28} />)}
                </div>
                <span className="text-xs text-muted">4 online - Example</span>
              </div>
              <ul className="divide-y divide-line rounded-lg border border-line bg-surface text-[13px]">
                {[
                  ['Maya', 'moved Theo into S tier', 'just now'],
                  ['Jun', 'added 6 friends', '2m ago'],
                  ['Ari', 'renamed tier D to MID-ISH', '5m ago'],
                  ['Leo', 'changed the title to "Who Has the Best Aura?"', '12m ago'],
                ].map(([a, t, w]) => (
                  <li key={t} className="px-3.5 py-3"><p><span className="font-semibold">{a}</span> {t}</p><p className="mt-0.5 text-[11px] text-muted">{w}</p></li>
                ))}
              </ul>
            </div>
          </div>
        </section>

        <section className="mx-auto max-w-6xl px-4 py-20 text-center sm:px-6 md:py-28">
          <h2 className="mx-auto max-w-2xl text-4xl font-semibold leading-[1.05] tracking-[-0.04em] sm:text-5xl">Time to find out who is actually S tier.</h2>
          <div className="mt-8 flex justify-center"><Button size="lg" variant="primary" icon={<ArrowRight size={17} />} onClick={() => setCreating(true)}>Create a Board</Button></div>
        </section>
      </main>

      <footer className="border-t border-line">
        <div className="mx-auto flex max-w-6xl items-center justify-between px-4 py-6 text-xs text-muted sm:px-6">
          <Logo /><span>Everyone has a place.</span>
        </div>
      </footer>
      <CreateBoardDialog open={creating} onClose={() => setCreating(false)} />
    </div>
  );
}
