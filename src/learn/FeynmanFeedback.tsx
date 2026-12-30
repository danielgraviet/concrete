import { QuizMarkdown } from '../quiz/QuizMarkdown';
import { clozeDisplaySegments } from './parseNoteCards';
import { referenceAnswer, type FeynmanCard, type FeynmanGrade } from './feynmanJudge';

export function FeynmanFeedback({ card, grade }: { card: FeynmanCard; grade: FeynmanGrade }) {
  const fallbackAnswer = card.kind === 'cloze'
    ? clozeDisplaySegments(card.text, card.group).map((segment) => segment.type === 'text' ? segment.value : segment.answer).join('')
    : referenceAnswer(card);
  return (
    <div className={`srs-feynman-feedback srs-feynman-${grade.verdict}`} role="status">
      <div className="srs-feynman-verdict-row">
        <span className="srs-feynman-badge">
          {grade.verdict === 'strong' ? 'Got it' : grade.verdict === 'partial' ? 'Almost there' : 'Keep building'}
        </span>
      </div>
      {grade.verdict !== 'strong' && !grade.offline && grade.missing ? (
        <p className="srs-feynman-detail"><strong>Add: </strong>{grade.missing}</p>
      ) : null}
      <div className="srs-feynman-model">
        <strong>Model answer</strong>
        <QuizMarkdown>{grade.modelAnswer || fallbackAnswer}</QuizMarkdown>
      </div>

    </div>
  );
}
