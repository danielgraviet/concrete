import { lazy, Suspense, useState } from 'react';
import { Avatar, Button, Flex, Text } from '@radix-ui/themes';
import { ExternalLinkIcon } from '@radix-ui/react-icons';
import type { CloudUser } from '../backend/cloud/AuthProvider';
import { getWebSession } from '../backend/web/session';
import { setBackupAlert } from './backup/backupClient';
import { BackupsPanel } from './backup/BackupsDialog';
import { PRIVACY_POLICY_URL, TERMS_OF_SERVICE_URL } from './legal';

const MySharesDialog = lazy(() => import('./share/MySharesDialog').then((m) => ({ default: m.MySharesDialog })));

function initials(user: CloudUser): string {
  const source = user.displayName?.trim() || user.email?.trim() || '?';
  const parts = source.split(/[\s@._-]+/).filter(Boolean);
  return ((parts[0]?.[0] ?? '?') + (parts[1]?.[0] ?? '')).toUpperCase();
}

/**
 * Web-only Account settings section: holds everything previously inside the
 * top-right account dropdown (profile, Sign out, My shares, Backups, legal).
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
        <p>Your profile, cloud backups, shared links, and sign-out controls.</p>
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

      <section className="mv-settings-card mv-settings-card-padded">
        <Flex direction="column" gap="2" mb="3">
          <Text size="3" weight="bold">Backups</Text>
          <Text size="1" color="gray">
            Save a ZIP snapshot of all notes, folders, and flashcard data (.vault/). Automatic backups run once a day when you open the app.
          </Text>
        </Flex>
        <BackupsPanel active onBackupAlertChange={setBackupAlert} />
      </section>

      <section className="mv-settings-card">
        <div className="mv-settings-card-head">
          <h3>Sharing &amp; Legal</h3>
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
        <a
          className="mv-settings-link-row"
          href={TERMS_OF_SERVICE_URL}
          target="_blank"
          rel="noopener noreferrer"
        >
          <div className="mv-settings-row-copy">
            <strong>Terms of Service</strong>
            <span>Usage terms, account policies, and service conditions.</span>
          </div>
          <ExternalLinkIcon width={14} height={14} />
        </a>
        <a
          className="mv-settings-link-row"
          href={PRIVACY_POLICY_URL}
          target="_blank"
          rel="noopener noreferrer"
        >
          <div className="mv-settings-row-copy">
            <strong>Privacy Policy</strong>
            <span>How Concrete stores and handles your notes and account data.</span>
          </div>
          <ExternalLinkIcon width={14} height={14} />
        </a>
      </section>

      {sharesOpen ? (
        <Suspense fallback={null}>
          <MySharesDialog open={sharesOpen} onOpenChange={setSharesOpen} />
        </Suspense>
      ) : null}
    </>
  );
}
