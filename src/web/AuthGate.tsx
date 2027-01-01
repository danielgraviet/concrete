import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react';
import { Avatar, DropdownMenu, Flex, Spinner, Text } from '@radix-ui/themes';
import type { CloudUser } from '../backend/cloud/AuthProvider';
import type { WebSession } from '../backend/web/session';
import { getWebAccount } from '../backend/web/session';
import { runPageExitFlushes } from '../editor/pageExitFlush';
import { getBackupClient } from './backup/backupClient';
import { maybeRunAutoBackup } from './backup/backupRunner';
import { LandingPage } from './landing/LandingPage';
import posthog from '../posthog';
import { PRIVACY_POLICY_URL, TERMS_OF_SERVICE_URL } from './legal';
import './web.css';

const MySharesDialog = lazy(() => import('./share/MySharesDialog').then((m) => ({ default: m.MySharesDialog })));
const BackupsDialog = lazy(() => import('./backup/BackupsDialog').then((m) => ({ default: m.BackupsDialog })));

type AuthState = { status: 'restoring' } | { status: 'signed-out' } | { status: 'signed-in'; user: CloudUser };

function initials(user: CloudUser): string {
  const source = user.displayName?.trim() || user.email?.trim() || '?';
  const parts = source.split(/[\s@._-]+/).filter(Boolean);
  return ((parts[0]?.[0] ?? '?') + (parts[1]?.[0] ?? '')).toUpperCase();
}

function errorMessage(error: unknown): string {
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
  if (/popup-closed|cancelled-popup/.test(code)) return 'Sign-in was cancelled.';
  if (/popup-blocked/.test(code)) return 'Your browser blocked the sign-in popup. Allow popups for this site and try again.';
  if (/network/.test(code)) return 'Network error. Check your connection and try again.';
  return error instanceof Error ? error.message : 'Could not sign in.';
}

/**
 * Web-only gate: sign-in screen while signed out, a quiet loader while the
 * persisted session restores, and the app (with a cloud vault mounted for
 * the user) once signed in. `children` receives the account control to place
 * in the app chrome.
 */
export function AuthGate({
  session,
  children,
}: {
  session: WebSession;
  children: (account: ReactNode) => ReactNode;
}) {
  const [state, setState] = useState<AuthState>(() => {
    const user = session.auth.currentUser();
    if (user) session.attachUser(user);
    return user ? { status: 'signed-in', user } : { status: 'restoring' };
  });
  const [signingIn, setSigningIn] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // The uid last passed to PostHog, so reset() only runs on a real sign-out or
  // account switch, never on an initially anonymous page load.
  const identifiedUid = useRef<string | null>(null);

  useEffect(
    () =>
      session.auth.onChange((user) => {
        session.attachUser(user);
        if (posthog.__loaded) {
          if (user) {
            if (identifiedUid.current && identifiedUid.current !== user.uid) posthog.reset();
            // Firebase uid is the stable distinct id; email/name are person properties.
            if (identifiedUid.current !== user.uid) {
              posthog.identify(user.uid, {
                ...(user.email ? { email: user.email } : {}),
                ...(user.displayName ? { name: user.displayName } : {}),
              });
            }
            identifiedUid.current = user.uid;
          } else if (identifiedUid.current) {
            posthog.reset();
            identifiedUid.current = null;
          }
        }
        setState(user ? { status: 'signed-in', user } : { status: 'signed-out' });
      }),
    [session],
  );

  useEffect(() => session.onSaveError((path, err) => setSaveError(`Could not save "${path}": ${err.message}`)), [session]);

  useEffect(
    () =>
      session.onRecovered((copies) => {
        const names = copies.map((c) => `"${c.copyPath}"`).join(', ');
        setNotice(
          copies.length === 1
            ? `"${copies[0].path}" was changed elsewhere after your last unsaved edit, so that edit was saved as ${names}.`
            : `Some notes were changed elsewhere after your last unsaved edits, so those edits were saved as ${names}.`,
        );
      }),
    [session],
  );

  // Buffered writes are journaled to localStorage and replayed on the next
  // visit, so only warn before closing when something could not be journaled
  // (no localStorage, quota full, entry too large).
  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      runPageExitFlushes(); // pending editor autosave → vault (journaled) first
      if (!session.currentVault()?.hasUnjournaledWrites()) return;
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [session]);

  const signIn = async () => {
    setSigningIn(true);
    setError(null);
    try {
      await session.auth.signInWithGoogle();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSigningIn(false);
    }
  };

  if (state.status === 'restoring') {
    return (
      <div className="web-auth-screen" aria-busy="true">
        <Spinner size="3" />
      </div>
    );
  }

  if (state.status === 'signed-out') {
    return (
      <LandingPage
        mode={session.mode}
        signingIn={signingIn}
        error={error}
        onSignIn={() => void signIn()}
      />
    );
  }

  const account = <AccountMenu user={state.user} session={session} />;
  return (
    <>
      {saveError ? (
        <div className="web-save-error" role="alert">
          <span>{saveError}</span>
          <button type="button" onClick={() => setSaveError(null)} aria-label="Dismiss">
            ×
          </button>
        </div>
      ) : null}
      {notice && !saveError ? (
        <div className="web-save-error web-notice" role="status">
          <span>{notice}</span>
          <button type="button" onClick={() => setNotice(null)} aria-label="Dismiss">
            ×
          </button>
        </div>
      ) : null}
      {/* Remount the app per user so no state leaks between accounts. */}
      <div key={state.user.uid} style={{ display: 'contents' }}>
        {children(account)}
      </div>
    </>
  );
}

function AccountMenu({ user, session }: { user: CloudUser; session: WebSession }) {
  const [busy, setBusy] = useState(false);
  const [sharesOpen, setSharesOpen] = useState(false);
  const [backupsOpen, setBackupsOpen] = useState(false);
  const [backupAlert, setBackupAlert] = useState(false);
  const autoBackupRanFor = useRef<string | null>(null);

  // Client-triggered daily auto backup (once per signed-in session, delayed so
  // initial vault loading stays fast). Metadata check uses 1 D1 read and 0
  // Firestore reads when a backup already succeeded within the last 24h.
  useEffect(() => {
    if (session.mode !== 'firebase') return;
    const client = getBackupClient();
    if (!client) return;
    if (autoBackupRanFor.current === user.uid) return;
    autoBackupRanFor.current = user.uid;

    const timer = window.setTimeout(() => {
      const account = getWebAccount();
      if (!account?.user || account.user.uid !== user.uid) return;
      void maybeRunAutoBackup({ account, client }).then(
        (res) => {
          if (res.status === 'created' || res.reason === 'unchanged') setBackupAlert(false);
        },
        () => setBackupAlert(true),
      );
    }, 5000);
    return () => window.clearTimeout(timer);
  }, [session.mode, user.uid]);

  const signOut = async () => {
    setBusy(true);
    try {
      await session.signOut();
    } catch (err) {
      window.alert(err instanceof Error ? err.message : 'Could not sign out.');
      setBusy(false);
    }
  };
  return (
    <>
      <DropdownMenu.Root>
        <DropdownMenu.Trigger>
          <button type="button" className="web-account-trigger" aria-label="Account" disabled={busy}>
            <Avatar
              size="1"
              radius="full"
              src={user.photoURL ?? undefined}
              fallback={initials(user)}
              className="web-account-avatar"
            />
            <span>{user.displayName || user.email || 'Account'}</span>
          </button>
        </DropdownMenu.Trigger>
        <DropdownMenu.Content size="1" align="end">
          {user.email ? (
            <DropdownMenu.Label>
              <Flex direction="column">
                <Text size="1" color="gray">
                  {user.email}
                </Text>
              </Flex>
            </DropdownMenu.Label>
          ) : null}
          <DropdownMenu.Item onSelect={() => setSharesOpen(true)}>My shares</DropdownMenu.Item>
          <DropdownMenu.Item onSelect={() => setBackupsOpen(true)}>
            Backups
            {backupAlert ? <span className="backup-menu-dot" aria-label="Backup failed" /> : null}
          </DropdownMenu.Item>
          <DropdownMenu.Separator />
          <DropdownMenu.Item asChild>
            <a href={TERMS_OF_SERVICE_URL} target="_blank" rel="noopener noreferrer">
              Terms of Service
            </a>
          </DropdownMenu.Item>
          <DropdownMenu.Item asChild>
            <a href={PRIVACY_POLICY_URL} target="_blank" rel="noopener noreferrer">
              Privacy Policy
            </a>
          </DropdownMenu.Item>
          <DropdownMenu.Separator />
          <DropdownMenu.Item onSelect={() => void signOut()}>Sign out</DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Root>
      {sharesOpen ? (
        <Suspense fallback={null}>
          <MySharesDialog open={sharesOpen} onOpenChange={setSharesOpen} />
        </Suspense>
      ) : null}
      {backupsOpen ? (
        <Suspense fallback={null}>
          <BackupsDialog open={backupsOpen} onOpenChange={setBackupsOpen} onBackupAlertChange={setBackupAlert} />
        </Suspense>
      ) : null}
    </>
  );
}
