import type { QuizRank } from './homeMilestones';

type Props = {
  rank: QuizRank;
  size?: number;
  progress?: number;
};

/** Decorative artwork. Callers provide the material name and unlock count. */
export function RankBadge({ rank, size = 120, progress }: Props) {
  const inset = size < 100 ? 1 : 15;
  return (
    <svg className={`rank-badge rank-badge-${rank.key}`} viewBox="0 0 120 120" width={size} height={size} aria-hidden="true">
      {progress !== undefined && (
        <g fill="none" strokeWidth="3.5">
          <circle className="rank-badge-track" cx="60" cy="60" r="56" />
          <circle className="rank-badge-ring" cx="60" cy="60" r="56" stroke={rank.color}
            pathLength="1" strokeDasharray="1" strokeDashoffset={1 - progress}
            strokeLinecap="round" transform="rotate(-90 60 60)" />
        </g>
      )}
      <image href={rank.image} x={inset} y={inset} width={120 - inset * 2} height={120 - inset * 2} />
      {progress !== undefined && rank.min > 0 && (
        <path className="rank-badge-twinkle" fill="white" d="M87 18Q88 29 97 30Q88 31 87 42Q86 31 77 30Q86 29 87 18" />
      )}
    </svg>
  );
}
