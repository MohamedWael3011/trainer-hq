import { memo, useCallback, useState } from 'react';
import { Decision, type DecisionType } from '@shared/constants';
import type { AppStateType, ApprovalType, QuestionType } from '@shared/types';
import Sprite from '../Sprite/Sprite';
import { creatureName } from '../../lib/format';
import './styles.css';

type PropsType = {
  state: AppStateType;
  approval: ApprovalType;
  compact?: boolean;
};

type PicksType = Record<string, string[]>;

const OTHER = '__other__';

const answerFor = (picks: string[], other: string): string =>
  picks
    .map((pick) => (pick === OTHER ? other.trim() : pick))
    .filter(Boolean)
    .join(', ');

const Questions = ({ approval }: { approval: ApprovalType }) => {
  const questions = approval.questions ?? [];
  const [picks, setPicks] = useState<PicksType>({});
  const [others, setOthers] = useState<Record<string, string>>({});

  const toggle = useCallback((question: QuestionType, value: string) => {
    setPicks((current) => {
      const chosen = current[question.question] ?? [];
      if (!question.multiSelect) return { ...current, [question.question]: [value] };
      return { ...current, [question.question]: chosen.includes(value) ? chosen.filter((item) => item !== value) : [...chosen, value] };
    });
  }, []);

  const answers = Object.fromEntries(questions.map((question) => [question.question, answerFor(picks[question.question] ?? [], others[question.question] ?? '')]));
  const ready = questions.every((question) => answers[question.question]);

  const submit = useCallback(
    () => void window.hq.decideApproval({ id: approval.id, decision: Decision.ALLOW, answers }),
    [approval.id, answers],
  );
  const skip = useCallback(() => void window.hq.decideApproval({ id: approval.id, decision: Decision.DENY }), [approval.id]);

  return (
    <>
      {questions.map((question) => {
        const chosen = picks[question.question] ?? [];
        return (
          <fieldset key={question.question} className="question">
            {question.header && <span className="question-header">{question.header}</span>}
            <legend className="question-text selectable">{question.question}</legend>
            <div className="question-options">
              {question.options.map((option) => (
                <button
                  key={option.label}
                  type="button"
                  className={`question-option${chosen.includes(option.label) ? ' picked' : ''}`}
                  aria-pressed={chosen.includes(option.label)}
                  onClick={() => toggle(question, option.label)}
                >
                  <span className="question-label">{option.label}</span>
                  {option.description && <span className="question-description">{option.description}</span>}
                </button>
              ))}
              <label className={`question-option question-other${chosen.includes(OTHER) ? ' picked' : ''}`}>
                <span className="question-label">Other</span>
                <input
                  type="text"
                  placeholder="Your own answer"
                  value={others[question.question] ?? ''}
                  onFocus={() => !chosen.includes(OTHER) && toggle(question, OTHER)}
                  onChange={(event) => setOthers((current) => ({ ...current, [question.question]: event.target.value }))}
                  onKeyDown={(event) => event.key === 'Enter' && ready && submit()}
                />
              </label>
            </div>
            {question.multiSelect && <span className="question-hint">Pick any that apply.</span>}
          </fieldset>
        );
      })}
      <div className="approval-actions">
        <button className="btn primary sm" disabled={!ready} onClick={submit}>Send answer{questions.length > 1 ? 's' : ''}</button>
        <button className="btn sm ghost" onClick={skip}>Skip</button>
      </div>
    </>
  );
};

const ApprovalCard = ({ state, approval, compact = false }: PropsType) => {
  const decide = useCallback(
    (decision: DecisionType) => void window.hq.decideApproval({ id: approval.id, decision }),
    [approval.id],
  );
  const name = creatureName(state, approval.creatureId);
  return (
    <div className={`approval${compact ? ' approval-compact' : ''}`}>
      <Sprite state={state} id={approval.creatureId} className="approval-sprite" />
      <div className="approval-body">
        {approval.questions ? (
          <>
            <div className="approval-title">{name} has {approval.questions.length > 1 ? 'some questions' : 'a question'}</div>
            <Questions approval={approval} />
          </>
        ) : (
          <>
            <div className="approval-title">{name} wants to use {approval.toolName}</div>
            <code className="approval-summary selectable">{approval.summary}</code>
            <div className="approval-actions">
              <button className="btn primary sm" onClick={() => decide(Decision.ALLOW)}>Allow</button>
              <button className="btn sm" onClick={() => decide(Decision.ALLOW_QUEST)}>Allow for this quest</button>
              <button className="btn sm ghost danger" onClick={() => decide(Decision.DENY)}>Deny</button>
            </div>
          </>
        )}
      </div>
    </div>
  );
};

export default memo(ApprovalCard);
