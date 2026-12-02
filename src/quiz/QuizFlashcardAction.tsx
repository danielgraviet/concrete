import { useState } from 'react';

type Props = {
  questionId: string;
  onAdd: (questionId: string) => boolean;
  isAdded?: (questionId: string) => boolean;
};

/** "Add to flashcards?" for one quiz question: a button, then a check once it's in review. */
export function QuizFlashcardAction({ questionId, onAdd, isAdded }: Props) {
  const [added, setAdded] = useState(false);
  const [failed, setFailed] = useState(false);
  return (
    <div className="quiz-flashcard-action">
      <span>Add to flashcards?</span>
      {added || isAdded?.(questionId) ? (
        <span className="quiz-flashcard-added" role="status" aria-label="Added to flashcards" title="Added to flashcards">
          <svg viewBox="0 0 20 20" aria-hidden="true" focusable="false">
            <path d="m4.5 10.5 3.5 3.5 7.5-8" />
          </svg>
        </span>
      ) : (
        <>
          <button
            type="button"
            className="quiz-btn"
            onClick={() => {
              const ok = onAdd(questionId);
              setAdded(ok);
              setFailed(!ok);
            }}
          >
            Add
          </button>
          {failed ? (
            <span className="quiz-muted" role="alert">
              Couldn't add this question yet. Try again in a moment.
            </span>
          ) : null}
        </>
      )}
    </div>
  );
}
