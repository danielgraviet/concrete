import { StrictMode, lazy, Suspense, type ComponentType, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import { AppTheme } from '../AppTheme';
import { initWebBackend } from '../backend/web/session';
import { isPhoneScreen } from '../mobile/detect';
import { AuthGate } from './AuthGate';
import { isHealthRoute } from './health/route';
import { parseShareRoute } from './share/route';
import { createShareController } from './share/shareController';
import type { RequestShare } from './share/types';

const MobileApp = lazy(() => import('../mobile/MobileApp').then((m) => ({ default: m.default })));
const AgentConsent = lazy(() => import('./AgentConsent'));
const HealthStatusPage = lazy(() => import('./health/HealthStatusPage').then((m) => ({ default: m.HealthStatusPage })));
const ShareViewer = lazy(() => import('./share/ShareViewer').then((m) => ({ default: m.ShareViewer })));
const ShareDialogHost = lazy(() => import('./share/ShareDialog').then((m) => ({ default: m.ShareDialogHost })));

export type WebAppProps = { accountSlot?: ReactNode; onShare?: RequestShare };

/** Web entry: set up the cloud backend, then render the app behind the auth gate. */
export async function startWeb(root: Root, App: ComponentType<WebAppProps>): Promise<void> {
  const session = await initWebBackend();

  if (window.location.pathname === '/connect') {
    root.render(<AppTheme><Suspense fallback={null}><AgentConsent session={session} /></Suspense></AppTheme>);
    return;
  }

  // Public system status page renders without the sign-in gate.
  if (isHealthRoute(window.location.pathname)) {
    root.render(
      <StrictMode>
        <AppTheme>
          <Suspense fallback={null}>
            <HealthStatusPage session={session} />
          </Suspense>
        </AppTheme>
      </StrictMode>,
    );
    return;
  }

  // Public share links render without the sign-in gate.
  const shareId = parseShareRoute(window.location.pathname);
  if (shareId) {
    root.render(
      <StrictMode>
        <AppTheme>
          <Suspense fallback={null}>
            <ShareViewer shareId={shareId} session={session} />
          </Suspense>
        </AppTheme>
      </StrictMode>,
    );
    return;
  }

  const shares = createShareController();
  // Phone browsers get the dedicated mobile shell; everything else the desktop app.
  const AppShell: ComponentType<WebAppProps> = isPhoneScreen() ? MobileApp : App;
  root.render(
    <StrictMode>
      <AppTheme>
        <AuthGate session={session}>
          {(account) => (
            <>
              <Suspense fallback={null}>
                <AppShell accountSlot={account} onShare={shares.open} />
              </Suspense>
              <Suspense fallback={null}>
                <ShareDialogHost controller={shares} />
              </Suspense>
            </>
          )}
        </AuthGate>
      </AppTheme>
    </StrictMode>,
  );
}
