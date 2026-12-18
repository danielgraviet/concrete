import { useRef } from 'react';
import { Callout, Spinner } from '@radix-ui/themes';
import { BrandLogo } from '../../branding/BrandLogo';
import { settingsStore } from '../../settings';
import type { WebSessionMode } from '../../backend/web/session';
import { LandingSandbox } from './LandingSandbox';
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
  const editorRef = useRef<HTMLTextAreaElement | null>(null);
  const logo = settingsStore.get().brandLogo;

  const focusPlayground = () => {
    editorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    setTimeout(() => editorRef.current?.focus(), 250);
  };

  return (
    <div className="cl-page">
      <div className="cl-inner">
        <header className="cl-nav">
          <a className="cl-wordmark" href="/">
            <BrandLogo logo={logo} className="cl-logo" />
            <span>Concrete</span>
          </a>
          <nav className="cl-nav-links" aria-label="Primary">
            <a href="/health">Status</a>
            <a href="https://github.com/danielgraviet/concrete/releases/latest" target="_blank" rel="noreferrer">
              Desktop app
            </a>
            <button type="button" className="cl-nav-cta" onClick={onSignIn} disabled={signingIn}>
              Sign in
            </button>
          </nav>
        </header>

        <main>
          <section className="cl-hero">
            <div className="cl-hero-copy">
              <div className="cl-eyebrow">MARKDOWN · FSRS · QUIZZES · MCP</div>
              <h1 className="cl-headline">
                <span>Notes that</span>
                <span>test you</span>
                <span className="accent">back.</span>
              </h1>
              <p className="cl-lede">
                Write plain Markdown with inline flashcards, linked concepts, and quizzes. Review on web or phone with spaced repetition — and connect your vault to ChatGPT, Claude, or Codex.
              </p>

              <div className="cl-cta-group">
                <button type="button" className="cl-google-btn" onClick={onSignIn} disabled={signingIn}>
                  {signingIn ? <Spinner size="1" /> : <GoogleMark />}
                  <span>{signingIn ? 'Signing in…' : 'Continue with Google'}</span>
                  <span className="cl-arrow" aria-hidden="true">→</span>
                </button>
                <button type="button" className="cl-text-action" onClick={focusPlayground}>
                  Try the live parser
                </button>
              </div>

              <div className="cl-micro">
                Syncs across web &amp; mobile · Plain .md files you own · Free to start
              </div>

              {mode === 'demo' ? (
                <div className="cl-demo-note">
                  Local demo mode: Firebase is not configured, so signing in opens an in-memory workspace.
                </div>
              ) : null}

              {error ? (
                <div className="cl-error">
                  <Callout.Root color="red" size="1" role="alert">
                    <Callout.Text>{error}</Callout.Text>
                  </Callout.Root>
                </div>
              ) : null}
            </div>

            <LandingSandbox editorRef={editorRef} />
          </section>

          <section className="cl-pillars" aria-label="How Concrete works">
            <article className="cl-pillar">
              <span className="cl-pillar-num">01</span>
              <h2>Plain Markdown, zero lock-in</h2>
              <p>
                Inline <code>Q :: A</code> cards, <code>{'{{cloze}}'}</code> blanks, and <code>[[wikilinks]]</code> live directly inside regular <code>.md</code> notes. Import Obsidian or Notion vaults anytime.
              </p>
            </article>
            <article className="cl-pillar">
              <span className="cl-pillar-num">02</span>
              <h2>Spaced repetition that sticks</h2>
              <p>
                FSRS scheduling adapts intervals to your actual recall on desktop, web, and phone — paired with grounded quizzes, streaks, and missed-question enrollment.
              </p>
            </article>
            <article className="cl-pillar">
              <span className="cl-pillar-num">03</span>
              <h2>Built for any AI agent</h2>
              <p>
                Spot broken links, fragile cards, and unverified notes automatically. Expose your learning brief and signal log via Remote MCP, OpenAPI, or CLI.
              </p>
            </article>
          </section>
        </main>

        <footer className="cl-footer">
          <span>Concrete — Markdown notes and study</span>
          <div className="cl-footer-links">
            <a href="/health">System status</a>
            <a href="https://github.com/danielgraviet/concrete" target="_blank" rel="noreferrer">
              GitHub
            </a>
            <a href="https://github.com/danielgraviet/concrete/releases/latest" target="_blank" rel="noreferrer">
              Download desktop
            </a>
          </div>
        </footer>
      </div>
    </div>
  );
}
