import { useMemo, useState } from 'react';
import { Button, ContextMenu, IconButton, Text } from '@radix-ui/themes';
import { Cross1Icon, PlusIcon } from '@radix-ui/react-icons';
import { ALL_DECK, deckFilter, deckKey, listDecks, type Deck } from './decks';
import { queueCounts, type QueueCounts } from './ReviewSession';
import { studyDayEnd } from './studyDay';
import type { ReviewSystem } from './useReviewSystem';
import { shortcutWithShift } from '../platform';

function CountPills({ counts }: { counts: QueueCounts }) {
  return (
    <span className="srs-counts srs-counts-sm">
      <span className="srs-count-new" title="New">{counts.newCount}</span>
      <span className="srs-count-learning" title="Learning">{counts.learning}</span>
      <span className="srs-count-review" title="To review">{counts.review}</span>
    </span>
  );
}

type Props = {
  system: ReviewSystem;
  onStart: (deck: Deck) => void;
  /** Closes the sidebar. Omit to hide the heading row (e.g. inside the mobile shell's Review tab). */
  onClose?: () => void;
  onCreate?: () => void;
  /** Adds "Share deck…" to each deck's context menu (web only). */
  onShare?: (deck: Deck) => void;
};

/** Deck list: all cards, then every folder that has cards. */
export function ReviewSidebar({ system, onStart, onClose, onCreate, onShare }: Props) {
  const [openFolders, setOpenFolders] = useState<Set<string>>(() => new Set());
  const { cards, store, settings, revision } = system;

  const rows = useMemo(() => {
    const now = Date.now();
    return [ALL_DECK, ...listDecks(cards)].map((deck) => {
      const inDeck = cards.filter(deckFilter(deck));
      return { deck, total: inDeck.length, counts: queueCounts(inDeck, store, settings, now) };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- revision covers card/store changes
  }, [cards, store, settings, revision]);

  const stats = useMemo(() => {
    const now = Date.now();
    const today = store.today(now);
    const forecast = store.forecast(cards, studyDayEnd(now), 8);
    return { today, tomorrow: forecast[1] ?? 0, week: forecast.slice(1).reduce((a, b) => a + b, 0) };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- revision covers store changes
  }, [cards, store, revision]);

  const retention = stats.today.reviews - stats.today.newSeen > 0
    ? Math.round((1 - stats.today.again / Math.max(1, stats.today.reviews)) * 100)
    : null;

  return (
    <>
      {onClose ? (
        <div className="sidebar-heading">
          <Text size="1" color="gray" weight="bold">
            REVIEW
          </Text>
          <IconButton type="button" size="1" variant="ghost" color="gray" aria-label="Collapse sidebar" onClick={onClose}>
            <Cross1Icon />
          </IconButton>
        </div>
      ) : null}
      <div className="srs-sidebar">
        {onCreate ? <Button size="2" highContrast onClick={onCreate}><PlusIcon /> Create flashcard</Button> : null}
        {cards.length === 0 ? (
          <div className="srs-empty">
            <strong>No cards yet</strong>
            <p>{onCreate ? 'Use Create flashcard to add a card, or write cards in a note:' : 'Write cards in any note:'}</p>
            <code>Question :: Answer</code>
            <code>Term ::: Definition</code>
            <code>{'The {{answer}} is hidden'}</code>
            <code>?mcq … - [x] option</code>
            <p>
              Or select text and press <kbd>{shortcutWithShift('C')}</kbd> to make a blank, or <kbd>{shortcutWithShift('K')}</kbd> to start a card.
            </p>
          </div>
        ) : (
          <div className="srs-decks">
            {rows.filter(({ deck }) => deck.kind === 'all').map(({ deck, total, counts }) => {
              const waiting = counts.newCount + counts.learning + counts.review;
              const row = (
                <button
                  key={deckKey(deck)}
                  type="button"
                  className={`srs-deck ${deck.kind === 'all' ? 'srs-deck-all' : ''} ${waiting ? '' : 'srs-deck-idle'}`}
                  title={`${total} card${total === 1 ? '' : 's'}`}
                  onClick={() => onStart(deck)}
                >
                  <span className="srs-deck-label">{deck.label}</span>
                  <CountPills counts={counts} />
                </button>
              );
              if (!onShare || total === 0) return row;
              return (
                <ContextMenu.Root key={deckKey(deck)}>
                  <ContextMenu.Trigger>{row}</ContextMenu.Trigger>
                  <ContextMenu.Content size="1" variant="soft">
                    <ContextMenu.Item onSelect={() => onShare(deck)}>Share deck…</ContextMenu.Item>
                  </ContextMenu.Content>
                </ContextMenu.Root>
              );
            })}
            {rows.filter(({ deck }) => deck.kind === 'folder').map(({ deck, total, counts }) => {
              if (deck.kind !== 'folder') return null;
              const parent = deck.folder.includes('/') ? deck.folder.slice(0, deck.folder.lastIndexOf('/')) : '';
              const visible = !parent || openFolders.has(parent);
              if (!visible) return null;
              const hasChildren = rows.some(({ deck: candidate }) => candidate.kind === 'folder' && candidate.folder.startsWith(`${deck.folder}/`) && !candidate.folder.slice(deck.folder.length + 1).includes('/'));
              const waiting = counts.newCount + counts.learning + counts.review;
              const row = (
                <div className="srs-deck-row" key={deckKey(deck)} style={{ paddingLeft: deck.folder.split('/').length > 1 ? 12 : 0 }}>
                  {hasChildren ? <button type="button" className="srs-folder-toggle" aria-label={`${openFolders.has(deck.folder) ? 'Collapse' : 'Expand'} ${deck.label}`} onClick={() => setOpenFolders((current) => { const next = new Set(current); if (next.has(deck.folder)) next.delete(deck.folder); else next.add(deck.folder); return next; })}>{openFolders.has(deck.folder) ? '▾' : '▸'}</button> : <span className="srs-folder-toggle-placeholder" />}
                  <button type="button" className={`srs-deck ${waiting ? '' : 'srs-deck-idle'}`} title={`${total} card${total === 1 ? '' : 's'}`} onClick={() => onStart(deck)}>
                    <span className="srs-deck-label">{deck.label.split('/').pop()}</span><CountPills counts={counts} />
                  </button>
                </div>
              );
              if (!onShare || total === 0) return row;
              return <ContextMenu.Root key={deckKey(deck)}><ContextMenu.Trigger>{row}</ContextMenu.Trigger><ContextMenu.Content size="1" variant="soft"><ContextMenu.Item onSelect={() => onShare(deck)}>Share deck…</ContextMenu.Item></ContextMenu.Content></ContextMenu.Root>;
            })}
          </div>
        )}
        <div className="srs-stats">
          <div>
            <span>Today</span>
            <strong>{stats.today.reviews}</strong>
            <small>{retention !== null ? `${retention}% recalled` : 'reviews'}</small>
          </div>
          <div>
            <span>Tomorrow</span>
            <strong>{stats.tomorrow}</strong>
            <small>due</small>
          </div>
          <div>
            <span>Next 7 days</span>
            <strong>{stats.week}</strong>
            <small>due</small>
          </div>
        </div>
        <p className="srs-legend">
          <span className="srs-count-new">new</span> · <span className="srs-count-learning">learning</span> ·{' '}
          <span className="srs-count-review">review</span>
        </p>
      </div>
    </>
  );
}
