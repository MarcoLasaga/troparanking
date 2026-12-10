import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowUpRight, Plus } from 'lucide-react';
import * as api from '@/lib/api';
import { useAuth } from '@/hooks/useAuth';
import { SiteHeader } from '@/components/layout/SiteHeader';
import { SetupNotice } from '@/components/layout/SetupNotice';
import { Button } from '@/components/ui/Button';
import { Spinner } from '@/components/ui/Spinner';
import { CreateBoardDialog } from '@/components/board/CreateBoardDialog';
import { toAppError } from '@/lib/errors';
import { timeAgo } from '@/lib/format';
import { isConfigured } from '@/lib/env';

export default function BoardsPage() {
  const { user, loading, error: authError } = useAuth();
  const [boards, setBoards] = useState<api.BoardSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    if (!user) return;
    api.listMyBoards(user.id).then(setBoards).catch((e) => setError(toAppError(e).message));
  }, [user]);

  return (
    <>
      <SiteHeader>
        <Button size="sm" variant="primary" icon={<Plus size={14} />} onClick={() => setCreating(true)}>
          <span aria-hidden="true" className="hidden sm:inline">New board</span>
          <span className="sr-only">New board</span>
        </Button>
      </SiteHeader>
      <main className="mx-auto max-w-3xl px-4 py-10 sm:px-6">
        {!isConfigured ? <SetupNotice /> : (
          <>
            <h1 className="mb-6 text-3xl font-semibold tracking-[-0.03em]">Your boards</h1>
            {(error || authError) && <p className="mb-4 text-sm text-danger">{error ?? authError}</p>}
            {loading || (!boards && !error && user) ? <Spinner /> : boards && boards.length === 0 ? (
              <div className="rounded-xl border border-dashed border-line p-10 text-center">
                <p className="text-sm text-muted">You are not on any boards yet.</p>
                <Button className="mt-4" variant="primary" onClick={() => setCreating(true)}>Create your first board</Button>
              </div>
            ) : (
              <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-surface">
                {boards?.map((b) => (
                  <li key={b.id}>
                    <Link to={`/b/${b.id}`} className="group flex items-center gap-4 px-4 py-3.5 transition-colors hover:bg-sunken">
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-[15px] font-medium">{b.name}</p>
                        <p className="truncate text-[13px] text-muted">{b.title}</p>
                      </div>
                      <span className="hidden text-xs capitalize text-muted sm:block">{b.role}</span>
                      <span className="hidden text-xs text-muted sm:block">{timeAgo(b.updated_at)}</span>
                      <ArrowUpRight size={16} className="text-muted transition-transform group-hover:-translate-y-0.5 group-hover:translate-x-0.5" />
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </main>
      <CreateBoardDialog open={creating} onClose={() => setCreating(false)} />
    </>
  );
}
