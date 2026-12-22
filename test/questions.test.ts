import { describe, expect, it } from 'vitest';
import { Decision } from '@shared/constants';
import { permissionPayload, readQuestions } from '../src/main/approvals';

const input = {
  questions: [
    { question: 'Which database?', header: 'DB', multiSelect: false, options: [{ label: 'Postgres', description: 'Hosted' }, { label: 'SQLite' }] },
  ],
};

describe('AskUserQuestion', () => {
  it('reads the questions only from AskUserQuestion', () => {
    expect(readQuestions('AskUserQuestion', input)).toEqual([
      { question: 'Which database?', header: 'DB', multiSelect: false, options: [{ label: 'Postgres', description: 'Hosted' }, { label: 'SQLite', description: undefined }] },
    ]);
    expect(readQuestions('Bash', input)).toBeUndefined();
    expect(readQuestions('AskUserQuestion', { questions: [] })).toBeUndefined();
  });

  it('sends the answers back in the allowed input', () => {
    const payload = permissionPayload(input, { decision: Decision.ALLOW, answers: { 'Which database?': 'Postgres' } }, true);
    expect(payload).toEqual({ behavior: 'allow', updatedInput: { ...input, answers: { 'Which database?': 'Postgres' } } });
  });

  it('tells Claude when the user skips', () => {
    expect(permissionPayload(input, { decision: Decision.DENY }, true)).toMatchObject({ behavior: 'deny', message: expect.stringContaining('chose not to answer') });
  });

  it('leaves ordinary approvals unchanged', () => {
    expect(permissionPayload({ command: 'ls' }, { decision: Decision.ALLOW }, false)).toEqual({ behavior: 'allow', updatedInput: { command: 'ls' } });
  });
});
