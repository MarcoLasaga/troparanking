import { Link } from 'react-router-dom';
import { LogOut } from 'lucide-react';
import { Logo } from '@/components/ui/Logo';
import { IconButton } from '@/components/ui/Button';
import { useAuth } from '@/hooks/useAuth';
import { isConfigured } from '@/lib/env';
import { ThemeToggle } from './ThemeToggle';

export function SiteHeader({ children }: { children?: React.ReactNode }) {
  const { user, isAnonymous, signOut } = useAuth();
  const linkClass = 'rounded-md px-3 py-1.5 text-[13px] text-muted transition-colors hover:bg-sunken hover:text-fg';
  return (
    <header className="sticky top-0 z-30 border-b border-line bg-bg/85 backdrop-blur">
      <div className="mx-auto flex h-14 max-w-6xl items-center gap-4 px-4 sm:px-6">
        <Link to="/" aria-label="RANKED home"><Logo /></Link>
        <nav className="ml-auto flex items-center gap-1.5">
          <Link to="/boards" className={linkClass}>Your boards</Link>
          {isConfigured && user && isAnonymous && <Link to="/signin" className={linkClass}>Sign in</Link>}
          {isConfigured && user && !isAnonymous && (
            <>
              <span className="hidden max-w-[160px] truncate text-xs text-muted sm:block" title={user.email ?? ''}>{user.email}</span>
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