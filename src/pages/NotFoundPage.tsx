import { Link } from 'react-router-dom';
import { SiteHeader } from '@/components/layout/SiteHeader';
import { Button } from '@/components/ui/Button';

export default function NotFoundPage() {
  return (
    <>
      <SiteHeader />
      <main className="mx-auto flex min-h-[60dvh] max-w-lg flex-col items-start justify-center gap-4 px-6">
        <p className="text-sm text-muted">404</p>
        <h1 className="text-4xl font-semibold tracking-[-0.03em]">This page ranks last.</h1>
        <p className="text-muted">The page you are looking for does not exist.</p>
        <Link to="/"><Button variant="primary">Back to RANKED</Button></Link>
      </main>
    </>
  );
}
