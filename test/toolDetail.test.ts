import { describe, expect, it } from 'vitest';
import { allowKey, toolDetail } from '../src/main/approvals';

describe('toolDetail', () => {
  it('keeps the whole command and why it ran', () => {
    expect(toolDetail('Bash', { command: 'gh pr create --base main --title x', description: 'Open the PR' })).toEqual({ detail: '# Open the PR\ngh pr create --base main --title x' });
  });

  it('shows an edit as a diff and names the file', () => {
    const detail = toolDetail('Edit', { file_path: '/a/b.ts', old_string: 'one\ntwo', new_string: 'three' });
    expect(detail).toEqual({ detail: '- one\n- two\n+ three', diff: true, file: '/a/b.ts' });
  });

  it('only links the file for a read', () => {
    expect(toolDetail('Read', { file_path: '/a/b.ts' })).toEqual({ file: '/a/b.ts' });
  });

  it('caps very long input', () => {
    const detail = toolDetail('Bash', { command: 'x'.repeat(5000) }).detail ?? '';
    expect(detail.length).toBeLessThan(2100);
  });
});

describe('allowKey', () => {
  it('scopes "allow for this quest" to the command, so allowing ls never allows a push', () => {
    expect(allowKey('Bash', { command: 'ls -la src' })).toBe('Bash:ls -la');
    expect(allowKey('Bash', { command: 'git push origin feat' })).not.toBe(allowKey('Bash', { command: 'git status' }));
    expect(allowKey('Edit', { file_path: '/a' })).toBe('Edit');
  });
});
