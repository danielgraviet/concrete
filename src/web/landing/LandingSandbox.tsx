import { useMemo, useState, type RefObject } from 'react';
import { DEMO_PRESETS, parseDemoMarkdown, renderClozeParts, type DemoPreset } from './demoData';
import type { ParsedNoteCard } from '../../learn/parseNoteCards';

type SandboxTab = 'note' | 'quiz' | 'gaps';
type ReviewRating = 'again' | 'good' | 'easy';

const RATING_INTERVAL: Record<ReviewRating, string> = {
  again: '10m',
  good: '4d',
  easy: '11d',
};

export function LandingSandbox({
  editorRef,
}: {
  editorRef?: RefObject<HTMLTextAreaElement | null>;
}) {
  const [presetId, setPresetId] = useState(DEMO_PRESETS[0].id);
  const [drafts, setDrafts] = useState<Record<string, string>>(() =>
    Object.fromEntries(DEMO_PRESETS.map((p) => [p.id, p.markdown])),
  );
  const [tab, setTab] = useState<SandboxTab>('note');
  const [cardIndex, setCardIndex] = useState(0);
  const [revealed, setRevealed] = useState(false);
  const [lastRating, setLastRating] = useState<ReviewRating | null>(null);
  const [quizChoice, setQuizChoice] = useState<number | null>(null);
  const [copiedMcp, setCopiedMcp] = useState(false);

  const preset: DemoPreset = DEMO_PRESETS.find((p) => p.id === presetId) ?? DEMO_PRESETS[0];
  const markdown = drafts[preset.id] ?? preset.markdown;
  const preview = useMemo(() => parseDemoMarkdown(markdown, preset.knownNotes), [markdown, preset.knownNotes]);

  const safeCardIndex = preview.cards.length > 0 ? cardIndex % preview.cards.length : 0;
  const activeCard: ParsedNoteCard | null = preview.cards[safeCardIndex] ?? null;

  const switchPreset = (id: string) => {
    setPresetId(id);
    setCardIndex(0);
    setRevealed(false);
    setLastRating(null);
    setQuizChoice(null);
  };

  const handleRate = (rating: ReviewRating) => {
    setLastRating(rating);
    if (preview.cards.length > 1) {
      setTimeout(() => {
        setCardIndex((i) => (i + 1) % preview.cards.length);
        setRevealed(false);
        setLastRating(null);
      }, 420);
    }
  };

  const copyMcp = () => {
    const snippet = 'concrete brief --markdown';
    navigator.clipboard?.writeText(snippet).catch(() => {});
    setCopiedMcp(true);
    setTimeout(() => setCopiedMcp(false), 1800);
  };

  return (
    <div className="cl-sandbox" aria-label="Interactive Concrete preview">
      {/* Window chrome + tabs */}
      <div className="cl-window-bar">
        <div className="cl-window-tabs" role="tablist" aria-label="Workspace preview modes">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'note'}
            className={tab === 'note' ? 'active' : ''}
            onClick={() => setTab('note')}
          >
            {preset.path}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'quiz'}
            className={tab === 'quiz' ? 'active' : ''}
            onClick={() => setTab('quiz')}
          >
            Quiz check
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'gaps'}
            className={tab === 'gaps' ? 'active' : ''}
            onClick={() => setTab('gaps')}
          >
            Gaps &amp; AI
          </button>
        </div>
        <span className="cl-live-badge">
          <span className="cl-live-dot" aria-hidden="true" />
          Live parser
        </span>
      </div>

      {/* Topic switcher */}
      <div className="cl-presets">
        <span className="cl-presets-label">Try a note:</span>
        {DEMO_PRESETS.map((p) => (
          <button
            key={p.id}
            type="button"
            className={`cl-preset-chip ${p.id === preset.id ? 'active' : ''}`}
            onClick={() => switchPreset(p.id)}
          >
            {p.label}
          </button>
        ))}
      </div>

      {tab === 'note' ? (
        <div className="cl-pane-note">
          <div className="cl-editor-shell">
            <div className="cl-pane-header">
              <span>Editable Markdown</span>
              <span className="cl-mono-muted">:: card · {'{{cloze}}'} · [[link]]</span>
            </div>
            <textarea
              ref={editorRef}
              className="cl-demo-textarea"
              value={markdown}
              spellCheck={false}
              aria-label="Editable Markdown note preview"
              onChange={(e) => {
                const value = e.target.value;
                setDrafts((prev) => ({ ...prev, [preset.id]: value }));
                setRevealed(false);
                setLastRating(null);
              }}
            />
            <div className="cl-links-strip">
              <span className="cl-mono-muted">Links:</span>
              {preview.links.length === 0 ? (
                <span className="cl-mono-muted">Add [[Topic]] to link notes</span>
              ) : (
                preview.links.map((link) => (
                  <span
                    key={link.target}
                    className={`cl-link-pill ${link.resolved ? 'resolved' : 'missing'}`}
                    title={link.resolved ? 'Resolved note in vault' : 'Unresolved wikilink — detected as a knowledge gap'}
                  >
                    {link.resolved ? '●' : '◌'} {link.target}
                    {!link.resolved && <em>gap</em>}
                  </span>
                ))
              )}
            </div>
          </div>

          <div className="cl-card-shell">
            <div className="cl-pane-header">
              <span>
                {preview.cards.length} flashcard{preview.cards.length === 1 ? '' : 's'} parsed
              </span>
              {preview.cards.length > 1 && (
                <button
                  type="button"
                  className="cl-cycle-btn"
                  onClick={() => {
                    setCardIndex((i) => (i + 1) % preview.cards.length);
                    setRevealed(false);
                    setLastRating(null);
                  }}
                >
                  Card {safeCardIndex + 1}/{preview.cards.length} →
                </button>
              )}
            </div>

            {activeCard ? (
              <div className="cl-flashcard">
                <div className="cl-flashcard-kind">
                  {activeCard.kind === 'cloze' ? 'CLOZE RECALL' : activeCard.kind === 'mcq' ? 'MULTIPLE CHOICE' : 'Q & A CARD'}
                </div>
                <div className="cl-flashcard-body">
                  {activeCard.kind === 'basic' && (
                    <>
                      <p className="cl-card-front">{activeCard.front}</p>
                      {revealed ? (
                        <p className="cl-card-back">{activeCard.back}</p>
                      ) : null}
                    </>
                  )}
                  {activeCard.kind === 'cloze' && (
                    <p className="cl-card-front">
                      {renderClozeParts(activeCard.text).map((part, idx) =>
                        part.isBlank ? (
                          <span key={idx} className={`cl-cloze ${revealed ? 'open' : ''}`}>
                            {revealed ? part.value : part.hint ? `[${part.hint}]` : '[ … ]'}
                          </span>
                        ) : (
                          <span key={idx}>{part.value}</span>
                        ),
                      )}
                    </p>
                  )}
                  {activeCard.kind === 'mcq' && (
                    <p className="cl-card-front">{activeCard.prompt}</p>
                  )}
                </div>

                {!revealed ? (
                  <button type="button" className="cl-reveal-btn" onClick={() => setRevealed(true)}>
                    Show answer
                  </button>
                ) : (
                  <div className="cl-rate-row">
                    {(['again', 'good', 'easy'] as ReviewRating[]).map((r) => (
                      <button
                        key={r}
                        type="button"
                        className={`cl-rate-btn ${r} ${lastRating === r ? 'selected' : ''}`}
                        onClick={() => handleRate(r)}
                      >
                        <strong>{r[0].toUpperCase() + r.slice(1)}</strong>
                        <span>{RATING_INTERVAL[r]}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            ) : (
              <div className="cl-flashcard-empty">
                Type <code>Question :: Answer</code> or wrap a word in <code>{'{{braces}}'}</code> to mint a flashcard live.
              </div>
            )}
          </div>
        </div>
      ) : null}

      {tab === 'quiz' ? (
        <div className="cl-pane-quiz">
          <div className="cl-pane-header">
            <span>Generated from {preset.path}</span>
            <span className="cl-mono-muted">Retrieval check</span>
          </div>
          <p className="cl-quiz-prompt">{preset.quiz.prompt}</p>
          <div className="cl-quiz-options">
            {preset.quiz.options.map((opt, idx) => {
              const chosen = quizChoice === idx;
              const state = quizChoice === null ? '' : opt.correct ? 'correct' : chosen ? 'wrong' : 'dim';
              return (
                <button
                  key={opt.text}
                  type="button"
                  className={`cl-quiz-opt ${state}`}
                  onClick={() => setQuizChoice(idx)}
                >
                  <span className="cl-quiz-key">{String.fromCharCode(65 + idx)}</span>
                  <span>{opt.text}</span>
                </button>
              );
            })}
          </div>
          {quizChoice !== null ? (
            <div className={`cl-quiz-explain ${preset.quiz.options[quizChoice]?.correct ? 'correct' : 'wrong'}`}>
              <strong>{preset.quiz.options[quizChoice]?.correct ? 'Correct.' : 'Not quite.'}</strong>{' '}
              {preset.quiz.explanation}
            </div>
          ) : (
            <div className="cl-quiz-hint">Pick an answer to check understanding — missed questions feed back into review.</div>
          )}
        </div>
      ) : null}

      {tab === 'gaps' ? (
        <div className="cl-pane-gaps">
          <div className="cl-pane-header">
            <span>Learning Brief &amp; Cross-Agent MCP</span>
            <span className="cl-mono-muted">ChatGPT · Claude · Codex · Devin</span>
          </div>
          <div className="cl-gap-card">
            <div className="cl-gap-top">
              <span className={`cl-gap-tag ${preset.gapHint.category}`}>{preset.gapHint.category.toUpperCase()}</span>
              <strong>{preset.gapHint.topic}</strong>
            </div>
            <p>{preset.gapHint.reason}</p>
            <div className="cl-gap-next">Next: {preset.gapHint.next}</div>
          </div>
          <div className="cl-mcp-box">
            <div className="cl-mcp-row">
              <code>POST /mcp</code>
              <span>Streamable HTTP · OAuth 2.1 + PKCE</span>
            </div>
            <div className="cl-mcp-row">
              <code>GET /v1/brief</code>
              <span>Compact mastery &amp; gap snapshot</span>
            </div>
            <div className="cl-mcp-row">
              <code>POST /v1/signals</code>
              <span>Any agent logs confusion back to your vault</span>
            </div>
            <button type="button" className="cl-copy-cli" onClick={copyMcp}>
              <code>$ concrete brief --markdown</code>
              <span>{copiedMcp ? 'Copied' : 'Copy'}</span>
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
