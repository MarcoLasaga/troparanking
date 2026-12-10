import { Link } from 'react-router-dom';
import { LogIn, LogOut } from 'lucide-react';
import { Logo } from '@/components/ui/Logo';
import { IconButton } from '@/components/ui/Button';
import { useAuth } from '@/hooks/useAuth';
import { isConfigured } from '@/lib/env';
import { ThemeToggle } from './ThemeToggle';

export function SiteHeader({ children }: { children?: React.ReactNode }) {
  const { user, isAnonymous, signOut } = useAuth();
  const linkClass =
    'rounded-md px-2 py-1.5 text-[12px] text-muted transition-colors hover:bg-sunken hover:text-fg sm:px-3 sm:text-[13px]';
  return (
    <header className="sticky top-0 z-30 border-b border-line bg-bg/85 backdrop-blur">
      <div className="mx-auto flex h-14 max-w-6xl items-center gap-2 px-3 sm:gap-4 sm:px-6">
        <Link to="/" aria-label="RANKED home"><Logo /></Link>
        <nav className="ml-auto flex min-w-0 items-center gap-0.5 sm:gap-1.5">
          <Link to="/boards" className={linkClass}>
            <span aria-hidden="true" className="sm:hidden">Boards</span>
            <span aria-hidden="true" className="hidden sm:inline">Your boards</span>
            <span className="sr-only">Your boards</span>
          </Link>
          {isConfigured && (!user || isAnonymous) && (
            <Link to="/signin" className={linkClass}>
              <LogIn size={16} className="sm:hidden" aria-hidden="true" />
              <span aria-hidden="true" className="hidden sm:inline">Sign in</span>
              <span className="sr-only">Sign in</span>
            </Link>
          )}
          {isConfigured && user && !isAnonymous && (
            <>
              <span className="hidden max-w-[160px] truncate text-xs text-muted sm:block" title={user.email ?? 'Signed in with Google'}>{user.email ?? 'Signed in'}</span>
              <IconButton label="Sign out" onClick={() => void signOut()}><LogOut size={16} /></IconButton>
            </>
          )}
          {children}
          <ThemeToggle />
        </nav>
      </div>
    </header>
  );
}
