import { lazy, Suspense, useState } from 'react';
import { Avatar, Button, Flex } from '@radix-ui/themes';
import type { CloudUser } from '../backend/cloud/AuthProvider';
import { getWebSession } from '../backend/web/session';

const MySharesDialog = lazy(() => import('./share/MySharesDialog').then((m) => ({ default: m.MySharesDialog })));

function initials(user: CloudUser): string {
  const source = user.displayName?.trim() || user.email?.trim() || '?';
  const parts = source.split(/[\s@._-]+/).filter(Boolean);
  return ((parts[0]?.[0] ?? '?') + (parts[1]?.[0] ?? '')).toUpperCase();
}

/**
 * Web-only Account settings section: profile, sign-out, and shared links.
 * Backups live in their own Backups tab; legal links stay in General.
 */
export function AccountSettingsSection() {
  const session = getWebSession();
  const user = session?.auth.currentUser() ?? null;
  const [signingOut, setSigningOut] = useState(false);
  const [sharesOpen, setSharesOpen] = useState(false);

  const handleSignOut = async () => {
    if (!session) return;
    setSigningOut(true);
    try {
      await session.signOut();
    } catch (err) {
      window.alert(err instanceof Error ? err.message : 'Could not sign out.');
      setSigningOut(false);
    }
  };

  return (
    <>
      <header className="mv-settings-page-head">
        <h2>Account</h2>
        <p>Your profile, sign-out controls, and shared links.</p>
      </header>

      <section className="mv-settings-card">
        <div className="mv-settings-card-head">
          <h3>Profile</h3>
        </div>
        <div className="mv-settings-row">
          <Flex align="center" gap="3" style={{ minWidth: 0 }}>
            <Avatar
              size="3"
              radius="full"
              src={user?.photoURL ?? undefined}
              fallback={user ? initials(user) : '?'}
            />
            <div className="mv-settings-row-copy">
              <strong>{user?.displayName || user?.email || 'Account'}</strong>
              {user?.email ? <span>{user.email}</span> : <span>Signed in to Concrete cloud.</span>}
            </div>
          </Flex>
          {session && user ? (
            <Button
              type="button"
              variant="soft"
              color="red"
              size="2"
              disabled={signingOut}
              onClick={() => void handleSignOut()}
            >
              {signingOut ? 'Signing out…' : 'Sign out'}
            </Button>
          ) : null}
        </div>
      </section>

      <section className="mv-settings-card">
        <div className="mv-settings-card-head">
          <h3>Sharing</h3>
        </div>
        <div className="mv-settings-row">
          <div className="mv-settings-row-copy">
            <strong>My shares</strong>
            <span>View and delete snapshot links you created.</span>
          </div>
          <Button type="button" variant="soft" color="gray" size="2" onClick={() => setSharesOpen(true)}>
            Manage shares
          </Button>
        </div>
      </section>

      {sharesOpen ? (
        <Suspense fallback={null}>
          <MySharesDialog open={sharesOpen} onOpenChange={setSharesOpen} />
        </Suspense>
      ) : null}
    </>
  );
}
