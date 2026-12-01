import { describe, expect, it } from 'vitest';
import { DEFAULT_SKILLS, WARDEN_SKILLS_REF, laneConfig, resolveSuiteOptions } from './options.js';

describe('resolveSuiteOptions', () => {
  it('defaults to the production lane over every matrix skill', () => {
    const options = resolveSuiteOptions({});
    expect(options).toMatchObject({
      skills: [...DEFAULT_SKILLS],
      entries: [],
      repeats: 1,
      runtime: 'pi',
      model: 'openrouter/x-ai/grok-4.5',
      effort: 'high',
      auxiliaryModel: 'openrouter/openai/gpt-5.6-luna',
      auxiliaryEffort: 'high',
      maxTurns: 100,
      removeWorktrees: false,
    });
    expect(options.baseline).toMatch(/baseline\/results\.json$/);
  });

  it('reads filters and overrides from env', () => {
    const options = resolveSuiteOptions({
      WARDEN_SECURITY_EVALS_SKILLS: 'wrdn-pii, security-review',
      WARDEN_SECURITY_EVALS_ENTRIES: 'relay-*',
      WARDEN_SECURITY_EVALS_REPEATS: '3',
      WARDEN_SECURITY_EVALS_BASELINE: 'none',
      WARDEN_SECURITY_EVALS_SKILLS_REPO: '/src/warden-skills',
    });
    expect(options.skillsRepo).toBe('/src/warden-skills');
    expect(options.skills).toEqual(['wrdn-pii', 'security-review']);
    expect(options.entries).toEqual(['relay-*']);
    expect(options.repeats).toBe(3);
    expect(options.baseline).toBeUndefined();
  });

  it('maps --repo pairs and the --sentry-repo alias onto one clone per repository', () => {
    expect(resolveSuiteOptions({
      WARDEN_SECURITY_EVALS_REPOS: 'getsentry/getsentry=/src/getsentry',
      WARDEN_SECURITY_EVALS_SENTRY_REPO: '/src/sentry',
    }).repos).toEqual({ 'getsentry/getsentry': '/src/getsentry', 'getsentry/sentry': '/src/sentry' });
    expect(() => resolveSuiteOptions({ WARDEN_SECURITY_EVALS_REPOS: '/src/sentry' })).toThrow('owner/name=<path>');
    expect(() => resolveSuiteOptions({
      WARDEN_SECURITY_EVALS_REPOS: 'getsentry/sentry=/a',
      WARDEN_SECURITY_EVALS_SENTRY_REPO: '/b',
    })).toThrow('set by both');
  });

  it('records provenance a baseline lane must match', () => {
    const options = resolveSuiteOptions({});
    expect(laneConfig('security-review', options)).toMatchObject({ skillRef: 'builtin', model: 'openrouter/x-ai/grok-4.5' });
    expect(laneConfig('wrdn-pii', options).skillRef).toBe(`getsentry/warden-skills@${WARDEN_SKILLS_REF}`);
    expect(laneConfig('wrdn-pii', options).wardenVersion).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('reads the slice a process runs', () => {
    expect(resolveSuiteOptions({}).slice).toBeUndefined();
    expect(resolveSuiteOptions({ WARDEN_SECURITY_EVALS_SLICE: '1/4' }).slice).toEqual({ index: 1, count: 4 });
    expect(() => resolveSuiteOptions({ WARDEN_SECURITY_EVALS_SLICE: '4/4' })).toThrow('index < count');
  });

  it('takes any skill name and rejects bad names and counts', () => {
    expect(resolveSuiteOptions({ WARDEN_SECURITY_EVALS_SKILLS: 'wrdn-new-skill' }).skills).toEqual(['wrdn-new-skill']);
    expect(() => resolveSuiteOptions({ WARDEN_SECURITY_EVALS_SKILLS: '../x' })).toThrow('Invalid skill names');
    expect(() => resolveSuiteOptions({ WARDEN_SECURITY_EVALS_REPEATS: '0' })).toThrow('positive integer');
  });
});
