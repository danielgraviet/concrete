import { useState } from 'react';
import { Callout, Spinner } from '@radix-ui/themes';
import { BrandLogo } from '../../branding/BrandLogo';
import { settingsStore } from '../../settings';
import type { WebSessionMode } from '../../backend/web/session';
import { LegalConsent } from '../legal';
import './landing.css';

function GoogleMark() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
      <path
        fill="#EA4335"
        d="M12 10.2v3.9h5.5c-.2 1.3-1.5 3.8-5.5 3.8-3.3 0-6-2.7-6-6s2.7-6 6-6c1.9 0 3.1.8 3.9 1.5l2.7-2.6C16.9 3.2 14.7 2.2 12 2.2 6.6 2.2 2.2 6.6 2.2 12s4.4 9.8 9.8 9.8c5.7 0 9.4-4 9.4-9.6 0-.6-.1-1.1-.2-1.6H12z"
      />
      <path
        fill="#4285F4"
        d="M21.4 12.2c0-.6-.1-1.1-.2-1.6H12v3.9h5.5c-.3 1.4-1.1 2.5-2.2 3.2l3.4 2.6c2-1.8 2.7-4.6 2.7-8.1z"
      />
      <path
        fill="#FBBC05"
        d="M6.4 14.3a5.9 5.9 0 0 1 0-4.6L3 7.1A9.8 9.8 0 0 0 3 16.9l3.4-2.6z"
      />
      <path
        fill="#34A853"
        d="M12 21.8c2.7 0 5-.9 6.7-2.4l-3.4-2.6c-.9.6-2 1-3.3 1-2.5 0-4.7-1.7-5.5-4L3 16.4A9.8 9.8 0 0 0 12 21.8z"
      />
    </svg>
  );
}

const PREVIEW_CARDS = [
  { before: 'The ', blank: 'posterior', after: ' is proportional to likelihood × prior.' },
  { before: 'Readers never block writers under ', blank: 'snapshot isolation', after: '.' },
  { before: 'Dijkstra needs ', blank: 'non-negative', after: ' edge weights.' },
];

export function LandingPage({
  mode,
  signingIn,
  error,
  onSignIn,
}: {
  mode: WebSessionMode;
  signingIn: boolean;
  error: string | null;
  onSignIn: () => void;
}) {
  const logo = settingsStore.get().brandLogo;
  const [index, setIndex] = useState(0);
  const [revealed, setRevealed] = useState(false);

  const card = PREVIEW_CARDS[index];

  const handleCardClick = () => {
    if (!revealed) {
      setRevealed(true);
    } else {
      setRevealed(false);
      setIndex((i) => (i + 1) % PREVIEW_CARDS.length);
    }
  };

  return (
    <div className="cl-screen">
      <main className="cl-center">
        <BrandLogo logo={logo} className="cl-logo" />

        <h1 className="cl-title">Notes that stick.</h1>

        <button
          type="button"
          className="cl-peek-card"
          onClick={handleCardClick}
          aria-label={revealed ? 'Next example card' : 'Reveal answer'}
        >
          <span className="cl-peek-text">
            {card.before}
            <span className={revealed ? 'cl-blank open' : 'cl-blank'}>
              {revealed ? card.blank : '······'}
            </span>
            {card.after}
          </span>
        </button>

        <button type="button" className="cl-google-btn" onClick={onSignIn} disabled={signingIn}>
          {signingIn ? <Spinner size="1" /> : <GoogleMark />}
          <span>{signingIn ? 'Signing in…' : 'Continue with Google'}</span>
        </button>

        <LegalConsent className="cl-legal" />

        {mode === 'demo' ? (
          <p className="cl-note">Demo mode — in-memory workspace.</p>
        ) : null}

        {error ? (
          <div className="cl-error">
            <Callout.Root color="red" size="1" role="alert">
              <Callout.Text>{error}</Callout.Text>
            </Callout.Root>
          </div>
        ) : null}
      </main>

      <footer className="cl-links">
        <a href="/health">Status</a>
        <a href="https://github.com/danielgraviet/concrete/releases/latest" target="_blank" rel="noreferrer">
          Desktop
        </a>
      </footer>
    </div>
  );
}
