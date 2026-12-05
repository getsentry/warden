import { describe, expect, it } from 'vitest';
import { defineWardenPlugin } from './index.js';

describe('defineWardenPlugin', () => {
  it('returns the validated plugin', () => {
    const select = () => true;
    expect(defineWardenPlugin({ name: 'security', skills: ['security-review'], hooks: { select } })).toEqual({
      name: 'security',
      skills: ['security-review'],
      hooks: { select },
    });
  });

  it.each([
    [{ name: 'Security', skills: ['security-review'] }, 'must be a lowercase identifier'],
    [{ name: 'security', skills: [] }, 'must ship at least one skill'],
    [{ name: 'security', skills: ['Security Review'] }, 'must be a lowercase identifier'],
    [{ name: 'security', skills: ['a', 'a'] }, 'more than once'],
    [{ name: 'security', skills: ['a'], hooks: { select: 'nope' } }, 'hooks.select must be a function'],
  ])('rejects %j', (input, message) => {
    expect(() => defineWardenPlugin(input as never)).toThrow(message);
  });
});
