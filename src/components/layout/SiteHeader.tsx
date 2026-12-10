import { Link } from 'react-router-dom';
import { LogIn, LogOut } from 'lucide-react';
import { Logo } from '@/components/ui/Logo';
import { Menu, MenuDivider, MenuItem } from '@/components/ui/Menu';
import { UserAvatar } from '@/components/ui/Portrait';
import { useAuth } from '@/hooks/useAuth';
import { isConfigured } from '@/lib/env';
import { ThemeToggle } from './ThemeToggle';

export function SiteHeader({ children }: { children?: React.ReactNode }) {
  const { user, isAnonymous, signOut } = useAuth();
  const meta = user?.user_metadata ?? {};
  const name =
    (typeof meta.full_name === 'string' && meta.full_name.trim()) ||
    (typeof meta.name === 'string' && meta.name.trim()) ||
    user?.email?.split('@')[0] ||
    'Account';
  const avatarUrl =
    (typeof meta.avatar_url === 'string' && meta.avatar_url) ||
    (typeof meta.picture === 'string' && meta.picture) ||
    undefined;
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
            <Menu
              width="w-60"
              trigger={({ open, toggle }) => (
                <button
                  type="button"
                  onClick={toggle}
                  aria-label={`Account menu for ${name}`}
                  aria-haspopup="menu"
                  aria-expanded={open}
                  title={name}
                  className={`shrink-0 rounded-full outline-none transition-shadow focus-visible:ring-2 focus-visible:ring-accent ${
                    open ? 'ring-2 ring-line' : 'hover:ring-2 hover:ring-line'
                  }`}
                >
                  <UserAvatar name={name} userId={user.id} src={avatarUrl} size={30} ring={false} />
                </button>
              )}
            >
              {(close) => (
                <>
                  <div className="flex items-center gap-2.5 px-2.5 py-2">
                    <UserAvatar name={name} userId={user.id} src={avatarUrl} size={32} ring={false} />
                    <div className="min-w-0">
                      <p className="truncate text-[13px] font-medium">{name}</p>
                      {user.email && <p className="truncate text-xs text-muted">{user.email}</p>}
                    </div>
                  </div>
                  <MenuDivider />
                  <MenuItem icon={<LogOut size={15} />} onClick={() => { close(); void signOut(); }}>
                    Sign out
                  </MenuItem>
                </>
              )}
            </Menu>
          )}
          {children}
          <ThemeToggle />
        </nav>
      </div>
    </header>
  );
}
