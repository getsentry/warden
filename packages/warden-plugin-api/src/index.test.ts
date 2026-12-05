import { describe, expect, it } from 'vitest';
import { defineWardenPlugin } from './index.js';

describe('defineWardenPlugin', () => {
  it('returns the validated plugin', () => {
    const leads = () => [];
    expect(defineWardenPlugin({ name: 'security', skills: ['security-review'], hooks: { leads } })).toEqual({
      name: 'security',
      skills: ['security-review'],
      hooks: { leads },
    });
  });

  it.each([
    [{ name: 'Security', skills: ['security-review'] }, 'must be a lowercase identifier'],
    [{ name: 'security', skills: [] }, 'must ship at least one skill'],
    [{ name: 'security', skills: ['Security Review'] }, 'must be a lowercase identifier'],
    [{ name: 'security', skills: ['a', 'a'] }, 'more than once'],
    [{ name: 'security', skills: ['a'], hooks: { leads: 'nope' } }, 'hooks.leads must be a function'],
  ])('rejects %j', (input, message) => {
    expect(() => defineWardenPlugin(input as never)).toThrow(message);
  });
});
