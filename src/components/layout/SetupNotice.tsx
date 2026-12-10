import { Database } from 'lucide-react';

export function SetupNotice() {
  return (
    <div className="mx-auto flex min-h-[60dvh] max-w-lg flex-col items-start justify-center gap-3 px-6 py-16">
      <Database size={22} className="text-muted" />
      <h1 className="text-2xl font-semibold tracking-tight">Connect Supabase to continue</h1>
      <p className="text-sm leading-relaxed text-muted">
        RANKED stores every board in your own Supabase project. Copy <code className="rounded bg-sunken px-1.5 py-0.5">.env.example</code> to{' '}
        <code className="rounded bg-sunken px-1.5 py-0.5">.env</code>, add your project URL and anon key, run the SQL in{' '}
        <code className="rounded bg-sunken px-1.5 py-0.5">supabase/setup.sql</code>, then restart <code className="rounded bg-sunken px-1.5 py-0.5">npm run dev</code>.
        The README walks through each step.
      </p>
    </div>
  );
}
