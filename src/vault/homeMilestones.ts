import sand from './materials/sand.png';
import pebble from './materials/pebble.png';
import amber from './materials/amber.png';
import glass from './materials/glass.png';
import brick from './materials/brick.png';
import copper from './materials/copper.png';
import concrete from './materials/concrete.png';
import amethyst from './materials/amethyst.png';
import granite from './materials/granite.png';
import jade from './materials/jade.png';
import marble from './materials/marble.png';
import ruby from './materials/ruby.png';
import obsidian from './materials/obsidian.png';
import gold from './materials/gold.png';
import opal from './materials/opal.png';
import diamond from './materials/diamond.png';

/** Streak flame stages and quiz-count ranks shown on the vault home screen. */

export type FlameStageKey = 'ember' | 'spark' | 'campfire' | 'bonfire' | 'bluecore' | 'inferno' | 'eternal';

export type FlameStage = {
  key: FlameStageKey;
  name: string;
  /** Minimum streak (in days) for this stage. */
  min: number;
  /** Overall flame size, 0–1. */
  scale: number;
  /** Flicker speed multiplier; lower is faster. */
  speed: number;
  embers: number;
  sparks?: boolean;
  halo?: boolean;
  /** Gradient stops, tip → base. */
  outer: [string, string];
  mid: [string, string];
  core: [string, string];
  glow: string;
  chip: string;
};

export const FLAME_STAGES: readonly FlameStage[] = [
  { key: 'ember', name: 'Cold ember', min: 0, scale: 0, speed: 1, embers: 0,
    outer: ['#555', '#555'], mid: ['#555', '#555'], core: ['#555', '#555'], glow: 'rgba(120, 120, 120, 0)', chip: '#9a9a9a' },
  { key: 'spark', name: 'Spark', min: 1, scale: 0.55, speed: 1.1, embers: 0,
    outer: ['#ff5a1f', '#ffb000'], mid: ['#ff9d2e', '#ffd166'], core: ['#fff1c1', '#fffbe8'], glow: 'rgba(255, 140, 0, 0.35)', chip: '#ff9d2e' },
  { key: 'campfire', name: 'Campfire', min: 3, scale: 0.7, speed: 1, embers: 2,
    outer: ['#ff4d1a', '#ffa600'], mid: ['#ff8a1f', '#ffd04d'], core: ['#fff1c1', '#ffffff'], glow: 'rgba(255, 120, 0, 0.45)', chip: '#ff8a1f' },
  { key: 'bonfire', name: 'Bonfire', min: 7, scale: 0.84, speed: 0.9, embers: 6,
    outer: ['#f0361d', '#ff9500'], mid: ['#ff7a1a', '#ffc93c'], core: ['#fff0b8', '#ffffff'], glow: 'rgba(255, 90, 0, 0.5)', chip: '#ff6a1a' },
  { key: 'bluecore', name: 'Blue core', min: 14, scale: 0.93, speed: 0.82, embers: 8,
    outer: ['#ff3d1f', '#ff8c00'], mid: ['#ffb020', '#ffe066'], core: ['#7cc4ff', '#e8f6ff'], glow: 'rgba(255, 110, 40, 0.55)', chip: '#5fb4ff' },
  { key: 'inferno', name: 'Inferno', min: 30, scale: 1, speed: 0.68, embers: 14, sparks: true,
    outer: ['#c3125b', '#ff4d1a'], mid: ['#ff5e1a', '#ffb020'], core: ['#a8d8ff', '#ffffff'], glow: 'rgba(240, 40, 80, 0.55)', chip: '#ff3d6e' },
  { key: 'eternal', name: 'Eternal flame', min: 100, scale: 1, speed: 0.85, embers: 12, halo: true,
    outer: ['#f59e00', '#ffd84d'], mid: ['#ffe27a', '#fff6c8'], core: ['#ffffff', '#ffffff'], glow: 'rgba(255, 200, 40, 0.65)', chip: '#f5b800' },
];

export const QUIZ_RANKS = [
  { key: 'sand', name: 'Sand', min: 0, color: '#e8ae50', image: sand },
  { key: 'pebble', name: 'Pebble', min: 1, color: '#7095bd', image: pebble },
  { key: 'amber', name: 'Amber', min: 3, color: '#f89416', image: amber },
  { key: 'glass', name: 'Sea glass', min: 5, color: '#38cabc', image: glass },
  { key: 'brick', name: 'Brick', min: 10, color: '#d96336', image: brick },
  { key: 'copper', name: 'Copper', min: 15, color: '#c97950', image: copper },
  { key: 'concrete', name: 'Concrete', min: 20, color: '#969886', image: concrete },
  { key: 'amethyst', name: 'Amethyst', min: 30, color: '#ad64ed', image: amethyst },
  { key: 'granite', name: 'Granite', min: 50, color: '#ce8d80', image: granite },
  { key: 'jade', name: 'Jade', min: 75, color: '#40bb83', image: jade },
  { key: 'marble', name: 'Marble', min: 100, color: '#d7b681', image: marble },
  { key: 'ruby', name: 'Ruby', min: 125, color: '#e32752', image: ruby },
  { key: 'obsidian', name: 'Obsidian', min: 200, color: '#834ade', image: obsidian },
  { key: 'gold', name: 'Gold', min: 500, color: '#efb122', image: gold },
  { key: 'opal', name: 'Opal', min: 750, color: '#ee95de', image: opal },
  { key: 'diamond', name: 'Diamond', min: 1000, color: '#59bcff', image: diamond },
] as const;

export type QuizRank = typeof QUIZ_RANKS[number];

function lastAtOrBelow<T extends { min: number }>(tiers: readonly T[], value: number): number {
  let index = 0;
  tiers.forEach((tier, i) => {
    if (value >= tier.min) index = i;
  });
  return index;
}

export type Progression<T> = {
  current: T;
  index: number;
  next: T | null;
  /** How many more are needed to reach `next`; 0 at the top tier. */
  remaining: number;
  /** 0–1 progress from `current` toward `next`; 1 at the top tier. */
  progress: number;
};

function progression<T extends { min: number }>(tiers: readonly T[], value: number): Progression<T> {
  const safe = Math.max(0, Math.floor(value));
  const index = lastAtOrBelow(tiers, safe);
  const current = tiers[index];
  const next = tiers[index + 1] ?? null;
  return {
    current,
    index,
    next,
    remaining: next ? next.min - safe : 0,
    progress: next ? (safe - current.min) / (next.min - current.min) : 1,
  };
}

export function flameProgress(streak: number): Progression<FlameStage> {
  return progression(FLAME_STAGES, streak);
}

export function rankProgress(quizCount: number): Progression<QuizRank> {
  return progression(QUIZ_RANKS, quizCount);
}

