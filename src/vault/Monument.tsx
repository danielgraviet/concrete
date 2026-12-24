import { useState, type CSSProperties } from 'react';
import { ArrowRightIcon } from '@radix-ui/react-icons';
import { Button, Dialog, Flex } from '@radix-ui/themes';
import { QUIZ_RANKS, type QuizRank, type Progression } from './homeMilestones';
import { RankBadge } from './RankBadge';
import atlas from './monument.png';
import './monument.css';

type Key = QuizRank['key'];
type Rect = [x: number, y: number, width: number, height: number];

// Sprite bounds in the source sheet. The scene uses a separate 600 × 640 coordinate system.
const pieces: Record<Key, { name: string; crop: Rect }> = {
  sand: { name: 'Floating island', crop: [10, 75, 295, 206] },
  pebble: { name: 'Garden cairns', crop: [350, 110, 248, 154] },
  amber: { name: 'Path lanterns', crop: [705, 36, 155, 255] },
  glass: { name: 'Reflection pool', crop: [945, 96, 300, 155] },
  brick: { name: 'Temple steps', crop: [0, 427, 311, 136] },
  copper: { name: 'Ceremonial torches', crop: [403, 310, 137, 311] },
  concrete: { name: 'Raised altar', crop: [626, 430, 314, 122] },
  amethyst: { name: 'Crystal garden', crop: [988, 347, 241, 239] },
  granite: { name: 'Twin obelisks', crop: [76, 627, 160, 311] },
  jade: { name: 'Bonsai grove', crop: [316, 641, 307, 281] },
  marble: { name: 'Marble columns', crop: [699, 623, 166, 315] },
  ruby: { name: 'Crimson banners', crop: [982, 636, 233, 289] },
  obsidian: { name: 'Temple roof', crop: [0, 1030, 313, 153] },
  gold: { name: 'Laurel wreath', crop: [327, 972, 289, 258] },
  opal: { name: 'Oracle stone', crop: [662, 972, 246, 258] },
  diamond: { name: 'Celestial crown', crop: [949, 979, 293, 238] },
};

export function Monument({ stage, centerpiece = stage }: { stage: QuizRank; centerpiece?: QuizRank }) {
  const earned = (key: Key) => QUIZ_RANKS.some(tier => tier.key === key && tier.min <= stage.min);
  function place(key: Key, [x, y, width, height]: Rect, pair = false) {
    if (!earned(key)) return null;
    const sprite = (
      <svg x={x} y={y} width={width} height={height} viewBox={pieces[key].crop.join(' ')}
        preserveAspectRatio="none" overflow="hidden">
        <image href={atlas} width="1254" height="1254" />
      </svg>
    );
    return (
      <g data-material={key} className="monument-piece">
        {sprite}
        {pair && <g transform="translate(600 0) scale(-1 1)">{sprite}</g>}
      </g>
    );
  }

  const focus = earned(centerpiece.key) ? centerpiece : stage;
  const centerY = earned('concrete') ? 225 : earned('brick') ? 278 : 318;
  return (
    <svg className="monument" viewBox={earned('marble') ? '0 0 600 640' : '0 105 600 535'}
      role="img" aria-label={`${pieces[stage.key].name} · ${focus.name} centerpiece`}>
      {place('sand', [12, 286, 576, 346])}
      {place('jade', [9, 214, 168, 147], true)}
      {place('granite', [122, 157, 83, 191], true)}
      {place('brick', [155, 284, 290, 107])}
      {place('concrete', [188, 252, 224, 66])}
      {place('ruby', [139, 143, 68, 94], true)}
      {place('marble', [195, 137, 58, 154], true)}
      {place('obsidian', [169, 44, 262, 111])}
      {place('opal', [275, 84, 50, 52])}
      {place('diamond', [261, 1, 78, 64])}
      {place('gold', [235, 175, 130, 115])}
      {place('copper', [154, 249, 52, 127], true)}
      {place('glass', [218, 382, 164, 57])}
      {place('amethyst', [54, 294, 80, 84], true)}
      {place('pebble', [76, 354, 78, 49], true)}
      {place('amber', [184, 338, 44, 73], true)}
      <image className="monument-focus" href={focus.image} x="264" y={centerY - 36} width="72" height="72"
        style={{ '--aura': focus.color } as CSSProperties} />
    </svg>
  );
}

export function MonumentCollection({ rank, vaultRoot }: { rank: Progression<QuizRank>; vaultRoot: string }) {
  const storageKey = 'concrete:monument:' + vaultRoot;
  const [favorite, setFavorite] = useState<string | null>(() => {
    try { return localStorage.getItem(storageKey); } catch { return null; }
  });
  const [preview, setPreview] = useState<number | null>(null);
  const stageIndex = Math.min(preview ?? rank.index, rank.index);
  const stage = QUIZ_RANKS[stageIndex];
  const selected = QUIZ_RANKS.find(tier => tier.key === favorite && tier.min <= rank.current.min);
  const showHistory = stage !== rank.current;
  function choose(tier: QuizRank) {
    const key = selected === tier ? null : tier.key;
    setFavorite(key);
    setPreview(null);
    try {
      if (key) localStorage.setItem(storageKey, key);
      else localStorage.removeItem(storageKey);
    } catch { /* Selection remains available while Home is mounted. */ }
  }

  return (
    <Dialog.Root onOpenChange={() => setPreview(null)}>
      <Dialog.Trigger>
        <button type="button" className="monument-card">
          <Monument stage={rank.current} centerpiece={selected} />
          <span>
            <strong>Your monument</strong>
            <span>{rank.next ? `${pieces[rank.next.key].name} at ${rank.next.min} ${rank.next.min === 1 ? 'quiz' : 'quizzes'}` : 'All pieces built'}</span>
          </span>
          <span>Collection · {rank.index}/{QUIZ_RANKS.length - 1} <ArrowRightIcon /></span>
        </button>
      </Dialog.Trigger>
      <Dialog.Content maxWidth="650px">
        <Flex justify="between" align="center" gap="2">
          <Dialog.Title mb="0">Your monument</Dialog.Title>
          <Dialog.Close><Button variant="soft" color="gray">Done</Button></Dialog.Close>
        </Flex>
        <Dialog.Description color="gray" size="2" mt="2">
          {rank.next ? `${rank.remaining} more ${rank.remaining === 1 ? 'quiz' : 'quizzes'} to add ${pieces[rank.next.key].name.toLowerCase()}.` : 'Your temple is complete!'}
        </Dialog.Description>
        <div className="monument-scene">
          <Monument stage={stage} centerpiece={showHistory ? stage : selected} />
          <div>
            <strong>{pieces[stage.key].name}</strong>
            <span>{stage.name} · {stage.min} {stage.min === 1 ? 'quiz' : 'quizzes'}</span>
            {rank.index > 0 && (
              <input type="range" min={0} max={rank.index} value={stageIndex}
                aria-label="Revisit earlier builds" aria-valuetext={`${stage.name}, ${pieces[stage.key].name}`}
                onChange={event => setPreview(event.currentTarget.valueAsNumber)} />
            )}
            {showHistory ? <button type="button" onClick={() => setPreview(null)}>Back to current</button>
              : rank.index > 0 && <span>Slide to revisit earlier builds</span>}
          </div>
        </div>
        <strong>Centerpiece · {(selected ?? rank.current).name}</strong>
        <p className="monument-help">{selected ? 'Select your pinned material again to follow your latest rank.' : 'Choose an earned material to keep it on display.'}</p>
        <ol className="material-collection">
          {QUIZ_RANKS.map(tier => {
            const locked = tier.min > rank.current.min;
            return (
              <li key={tier.key} aria-current={tier === (selected ?? rank.current) ? 'true' : undefined}
                className={tier === rank.next ? 'is-next' : locked ? 'is-locked' : ''}
                style={{ '--material': tier.color } as CSSProperties}>
                <button type="button" disabled={locked} aria-pressed={tier === selected} onClick={() => choose(tier)}>
                  <RankBadge rank={tier} size={54} />
                  <strong>{tier.name}</strong>
                  <span>{tier.min ? `${tier.min} ${tier.min === 1 ? 'quiz' : 'quizzes'}` : 'Starter'}</span>
                  <small>{tier === selected ? 'Pinned' : tier === rank.current ? 'Current' : tier === rank.next ? 'Up next' : locked ? 'Locked' : 'Collected'}</small>
                </button>
              </li>
            );
          })}
        </ol>
      </Dialog.Content>
    </Dialog.Root>
  );
}
