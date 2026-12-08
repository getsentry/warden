import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';
import {
  mergeWardenConfigs,
  ConfigLoadError,
  resolveSkillConfigs,
  resolveLayeredSkillConfigs,
  buildSkillRootsByName,
  loadLayeredWardenConfig,
  loadWardenConfig,
} from './loader.js';
import { WardenConfigSchema, type SkillConfig, type WardenConfig } from './schema.js';

describe('resolveSkillConfigs', () => {
  const baseSkill: SkillConfig = {
    name: 'test-skill',
    triggers: [
      { type: 'pull_request', actions: ['opened'] },
    ],
  };

  const baseConfig: WardenConfig = {
    version: 1,
    skills: [baseSkill],
  };

  it('returns resolved trigger with empty filters when no defaults', () => {
    const [resolved] = resolveSkillConfigs(baseConfig);

    expect(resolved?.filters).toEqual({
      paths: undefined,
      ignorePaths: undefined,
    });
    expect(resolved?.failOn).toBeUndefined();
    expect(resolved?.reportOn).toBeUndefined();
    expect(resolved?.maxFindings).toBeUndefined();
    expect(resolved?.model).toBeUndefined();
  });

  it('applies defaults when skill has no config', () => {
    const config: WardenConfig = {
      ...baseConfig,
      defaults: {
        failOn: 'high',
        reportOn: 'low',
        maxFindings: 10,
        model: 'claude-sonnet-4-20250514',
      },
    };

    const [resolved] = resolveSkillConfigs(config);

    expect(resolved?.failOn).toBe('high');
    expect(resolved?.reportOn).toBe('low');
    expect(resolved?.maxFindings).toBe(10);
    expect(resolved?.model).toBe('claude-sonnet-4-20250514');
  });

  it('carries global ignore and scan defaults to resolved triggers', () => {
    const config: WardenConfig = {
      ...baseConfig,
      defaults: {
        ignore: { paths: ['**/fixtures/**', '!**/fixtures/regressions/**'] },
        scan: { maxFiles: 25, maxChangedLines: 500 },
      },
    };

    const [resolved] = resolveSkillConfigs(config);

    expect(resolved?.ignore).toEqual({
      paths: ['**/fixtures/**', '!**/fixtures/regressions/**'],
    });
    expect(resolved?.scan).toEqual({
      maxFiles: 25,
      maxChangedLines: 500,
    });
  });

  it('skill config overrides defaults', () => {
    const skill: SkillConfig = {
      name: 'test-skill',
      paths: ['lib/**'],
      failOn: 'medium',
      reportOn: 'high',
      model: 'claude-opus-4-20250514',
      triggers: [
        { type: 'pull_request', actions: ['opened'] },
      ],
    };

    const config: WardenConfig = {
      version: 1,
      skills: [skill],
      defaults: {
        failOn: 'high',
        reportOn: 'low',
        maxFindings: 10,
        model: 'claude-sonnet-4-20250514',
      },
    };

    const [resolved] = resolveSkillConfigs(config);

    // Skill overrides
    expect(resolved?.filters.paths).toEqual(['lib/**']);
    expect(resolved?.failOn).toBe('medium');
    expect(resolved?.reportOn).toBe('high');
    expect(resolved?.model).toBe('claude-opus-4-20250514');

    // Defaults still applied where skill doesn't specify
    expect(resolved?.maxFindings).toBe(10);
  });

  it('trigger overrides skill and defaults (3-level merge)', () => {
    const skill: SkillConfig = {
      name: 'test-skill',
      failOn: 'high',
      reportOn: 'medium',
      model: 'claude-sonnet-4-20250514',
      triggers: [
        {
          type: 'pull_request',
          actions: ['opened'],
          failOn: 'low',
          model: 'claude-opus-4-20250514',
        },
      ],
    };

    const config: WardenConfig = {
      version: 1,
      skills: [skill],
      defaults: {
        failOn: 'medium',
        reportOn: 'low',
        maxFindings: 10,
      },
    };

    const [resolved] = resolveSkillConfigs(config);

    // Trigger overrides
    expect(resolved?.failOn).toBe('low');
    expect(resolved?.model).toBe('claude-opus-4-20250514');

    // Skill overrides defaults
    expect(resolved?.reportOn).toBe('medium');

    // Defaults applied where neither trigger nor skill specifies
    expect(resolved?.maxFindings).toBe(10);
  });

  it('requestChanges and failCheck follow 3-level merge (trigger > skill > defaults)', () => {
    const skill: SkillConfig = {
      name: 'test-skill',
      requestChanges: false,
      failCheck: true,
      triggers: [
        {
          type: 'pull_request',
          actions: ['opened'],
          requestChanges: true,
        },
      ],
    };

    const config: WardenConfig = {
      version: 1,
      skills: [skill],
      defaults: {
        requestChanges: false,
        failCheck: false,
      },
    };

    const [resolved] = resolveSkillConfigs(config);

    // Trigger overrides skill for requestChanges
    expect(resolved?.requestChanges).toBe(true);
    // Skill overrides defaults for failCheck (trigger doesn't set it)
    expect(resolved?.failCheck).toBe(true);
  });

  it('incremental follows 3-level merge (trigger > skill > defaults)', () => {
    const config: WardenConfig = {
      version: 1,
      defaults: { incremental: true, incrementalApp: 'sentry-warden' },
      skills: [
        { name: 'from-defaults' },
        { name: 'skill-off', incremental: false },
        {
          name: 'trigger-on',
          incremental: false,
          triggers: [{ type: 'pull_request', actions: ['opened'], incremental: true }],
        },
      ],
    };

    const resolved = resolveSkillConfigs(config);

    expect(resolved.map((t) => [t.name, t.incremental, t.incrementalApp])).toEqual([
      ['from-defaults', true, 'sentry-warden'],
      ['skill-off', false, 'sentry-warden'],
      ['trigger-on', true, 'sentry-warden'],
    ]);
  });

  it('requestChanges and failCheck use defaults when not set at skill or trigger level', () => {
    const config: WardenConfig = {
      ...baseConfig,
      defaults: {
        requestChanges: false,
        failCheck: true,
      },
    };

    const [resolved] = resolveSkillConfigs(config);

    expect(resolved?.requestChanges).toBe(false);
    expect(resolved?.failCheck).toBe(true);
  });

  it('requestChanges and failCheck are undefined when not configured', () => {
    const [resolved] = resolveSkillConfigs(baseConfig);

    expect(resolved?.requestChanges).toBeUndefined();
    expect(resolved?.failCheck).toBeUndefined();
  });

  it('wildcard entries inherit requestChanges and failCheck from skill and defaults', () => {
    const config: WardenConfig = {
      version: 1,
      skills: [{ name: 'test-skill', requestChanges: true }],
      defaults: { failCheck: true },
    };

    const [resolved] = resolveSkillConfigs(config);

    expect(resolved?.type).toBe('*');
    expect(resolved?.requestChanges).toBe(true);
    expect(resolved?.failCheck).toBe(true);
  });

  it('trigger-level reportOnSuccess overrides skill and defaults', () => {
    const skill: SkillConfig = {
      name: 'test-skill',
      reportOnSuccess: false,
      triggers: [
        {
          type: 'pull_request',
          actions: ['opened'],
          reportOnSuccess: true,
        },
      ],
    };

    const config: WardenConfig = {
      version: 1,
      skills: [skill],
    };

    const [resolved] = resolveSkillConfigs(config);

    expect(resolved?.reportOnSuccess).toBe(true);
  });

  it('produces wildcard entry for skill with no triggers', () => {
    const config: WardenConfig = {
      version: 1,
      skills: [{ name: 'test-skill' }],
    };

    const [resolved] = resolveSkillConfigs(config);

    expect(resolved?.type).toBe('*');
    expect(resolved?.name).toBe('test-skill');
    expect(resolved?.skill).toBe('test-skill');
  });

  it('produces one entry per trigger', () => {
    const skill: SkillConfig = {
      name: 'test-skill',
      triggers: [
        { type: 'pull_request', actions: ['opened'] },
        { type: 'local' },
      ],
    };

    const config: WardenConfig = {
      version: 1,
      skills: [skill],
    };

    const resolved = resolveSkillConfigs(config);

    expect(resolved).toHaveLength(2);
    expect(resolved[0]?.type).toBe('pull_request');
    expect(resolved[1]?.type).toBe('local');
  });

  it('preserves skill properties', () => {
    const skill: SkillConfig = {
      name: 'security-review',
      remote: 'org/repo',
      paths: ['src/**'],
      ignorePaths: ['*.test.ts'],
      triggers: [
        { type: 'pull_request', actions: ['opened'] },
      ],
    };

    const config: WardenConfig = {
      version: 1,
      skills: [skill],
    };

    const [resolved] = resolveSkillConfigs(config);

    expect(resolved?.name).toBe('security-review');
    expect(resolved?.skill).toBe('security-review');
    expect(resolved?.remote).toBe('org/repo');
    expect(resolved?.filters.paths).toEqual(['src/**']);
    expect(resolved?.filters.ignorePaths).toEqual(['*.test.ts']);
  });

  it('preserves trigger draft filters', () => {
    const config: WardenConfig = {
      version: 1,
      skills: [{
        name: 'test-skill',
        triggers: [{ type: 'pull_request', actions: ['opened'], draft: false }],
      }],
    };

    const [resolved] = resolveSkillConfigs(config);

    expect(resolved?.draft).toBe(false);
  });

  it('preserves trigger label filters', () => {
    const config: WardenConfig = {
      version: 1,
      skills: [{
        name: 'test-skill',
        triggers: [{ type: 'pull_request', actions: ['opened', 'labeled'], labels: ['trigger-warden'] }],
      }],
    };

    const [resolved] = resolveSkillConfigs(config);

    expect(resolved?.labels).toEqual(['trigger-warden']);
  });

  describe('ignorePaths merging', () => {
    it('uses defaults.ignorePaths when skill has none', () => {
      const config: WardenConfig = {
        version: 1,
        skills: [baseSkill],
        defaults: { ignorePaths: ['dist/**'] },
      };

      const [resolved] = resolveSkillConfigs(config);
      expect(resolved?.filters.ignorePaths).toEqual(['dist/**']);
    });

    it('merges defaults.ignorePaths with skill.ignorePaths', () => {
      const skill: SkillConfig = {
        name: 'test-skill',
        ignorePaths: ['*.test.ts'],
        triggers: [{ type: 'pull_request', actions: ['opened'] }],
      };

      const config: WardenConfig = {
        version: 1,
        skills: [skill],
        defaults: { ignorePaths: ['dist/**'] },
      };

      const [resolved] = resolveSkillConfigs(config);
      expect(resolved?.filters.ignorePaths).toEqual(['dist/**', '*.test.ts']);
    });

    it('returns undefined ignorePaths when neither defaults nor skill has them', () => {
      const [resolved] = resolveSkillConfigs(baseConfig);
      expect(resolved?.filters.ignorePaths).toBeUndefined();
    });
  });

  describe('model precedence', () => {
    it('trigger.model takes precedence over skill.model', () => {
      const skill: SkillConfig = {
        name: 'test-skill',
        model: 'claude-sonnet-4-20250514',
        triggers: [
          { type: 'pull_request', actions: ['opened'], model: 'claude-opus-4-20250514' },
        ],
      };

      const [resolved] = resolveSkillConfigs({ version: 1, skills: [skill] });
      expect(resolved?.model).toBe('claude-opus-4-20250514');
    });

    it('skill.model takes precedence over defaults.model', () => {
      const config: WardenConfig = {
        version: 1,
        skills: [{
          name: 'test-skill',
          model: 'claude-opus-4-20250514',
          triggers: [{ type: 'pull_request', actions: ['opened'] }],
        }],
        defaults: { model: 'claude-sonnet-4-20250514' },
      };

      const [resolved] = resolveSkillConfigs(config);
      expect(resolved?.model).toBe('claude-opus-4-20250514');
    });

    it('defaults.model takes precedence over cliModel', () => {
      const config: WardenConfig = {
        ...baseConfig,
        defaults: { model: 'claude-sonnet-4-20250514' },
      };

      const [resolved] = resolveSkillConfigs(config, 'claude-haiku-3-5-20241022');
      expect(resolved?.model).toBe('claude-sonnet-4-20250514');
    });

    it('defaults.agent.model takes precedence over legacy defaults.model', () => {
      const config: WardenConfig = {
        ...baseConfig,
        defaults: {
          model: 'claude-sonnet-4-20250514',
          agent: { model: 'pi-agent-model' },
        },
      };

      const [resolved] = resolveSkillConfigs(config);
      expect(resolved?.model).toBe('pi-agent-model');
    });

    it('cliModel is used when no config model is set', () => {
      const [resolved] = resolveSkillConfigs(baseConfig, 'claude-haiku-3-5-20241022');
      expect(resolved?.model).toBe('claude-haiku-3-5-20241022');
    });

    it('empty string cliModel is treated as undefined', () => {
      const config: WardenConfig = {
        ...baseConfig,
        defaults: { model: 'claude-sonnet-4-20250514' },
      };

      const [resolved] = resolveSkillConfigs(config, '');
      expect(resolved?.model).toBe('claude-sonnet-4-20250514');
    });

    it('empty string model values fall through to next in precedence', () => {
      const skill: SkillConfig = {
        name: 'test-skill',
        model: '',
        triggers: [{ type: 'pull_request', actions: ['opened'] }],
      };

      const config: WardenConfig = {
        version: 1,
        skills: [skill],
        defaults: { model: '' },
      };

      const [resolved] = resolveSkillConfigs(config, 'claude-haiku-3-5-20241022');
      expect(resolved?.model).toBe('claude-haiku-3-5-20241022');
    });
  });

  describe('runtime config', () => {
    it('defaults runtime to Pi', () => {
      const [resolved] = resolveSkillConfigs(baseConfig);

      expect(resolved?.runtime).toBe('pi');
      expect(resolved?.auxiliaryModel).toBeUndefined();
      expect(resolved?.synthesisModel).toBeUndefined();
      expect(resolved?.auxiliaryMaxRetries).toBeUndefined();
    });

    it('uses one runtime with separate agent, auxiliary, and synthesis options', () => {
      const config: WardenConfig = {
        ...baseConfig,
        defaults: {
          runtime: 'claude',
          agent: { model: 'claude-main', maxTurns: 12, effort: 'medium' },
          auxiliary: { model: 'claude-haiku-4-5', effort: 'high', maxRetries: 2 },
          synthesis: { model: 'claude-opus-4-5' },
          auxiliaryMaxRetries: 5,
        },
      };

      const [resolved] = resolveSkillConfigs(config);

      expect(resolved?.runtime).toBe('claude');
      expect(resolved?.model).toBe('claude-main');
      expect(resolved?.maxTurns).toBe(12);
      expect(resolved?.effort).toBe('medium');
      expect(resolved?.auxiliaryModel).toBe('claude-haiku-4-5');
      expect(resolved?.auxiliaryEffort).toBe('high');
      expect(resolved?.synthesisModel).toBe('claude-opus-4-5');
      expect(resolved?.auxiliaryMaxRetries).toBe(2);
    });

    it('enables finding verification by default and allows disabling it', () => {
      const [defaultResolved] = resolveSkillConfigs(baseConfig);
      expect(defaultResolved?.verifyFindings).toBe(true);

      const config: WardenConfig = {
        ...baseConfig,
        defaults: {
          verification: { enabled: false },
        },
      };

      const [resolved] = resolveSkillConfigs(config);
      expect(resolved?.verifyFindings).toBe(false);
    });

    it('lets skill-level verification override defaults', () => {
      const skill: SkillConfig = {
        name: 'test-skill',
        verification: { enabled: false },
      };

      const config: WardenConfig = {
        version: 1,
        skills: [skill],
        defaults: {
          verification: { enabled: true },
        },
      };

      const [resolved] = resolveSkillConfigs(config);
      expect(resolved?.type).toBe('*');
      expect(resolved?.verifyFindings).toBe(false);
    });

    it('lets trigger-level verification override skill and defaults', () => {
      const skill: SkillConfig = {
        name: 'test-skill',
        verification: { enabled: false },
        triggers: [
          {
            type: 'pull_request',
            actions: ['opened'],
            verification: { enabled: true },
          },
        ],
      };

      const config: WardenConfig = {
        version: 1,
        skills: [skill],
        defaults: {
          verification: { enabled: false },
        },
      };

      const [resolved] = resolveSkillConfigs(config);
      expect(resolved?.verifyFindings).toBe(true);
    });

    it('includes verification overrides in stable trigger identities', () => {
      const config: WardenConfig = {
        version: 1,
        skills: [{
          name: 'test-skill',
          triggers: [
            {
              type: 'pull_request',
              actions: ['opened'],
              verification: { enabled: false },
            },
            {
              type: 'pull_request',
              actions: ['opened'],
              verification: { enabled: true },
            },
          ],
        }],
      };

      const resolved = resolveSkillConfigs(config);
      expect(new Set(resolved.map((trigger) => trigger.id)).size).toBe(2);
    });

    it('falls back to auxiliary model when synthesis model is unset', () => {
      const config: WardenConfig = {
        ...baseConfig,
        defaults: {
          auxiliary: { model: 'claude-haiku-4-5' },
        },
      };

      const [resolved] = resolveSkillConfigs(config);

      expect(resolved?.auxiliaryModel).toBe('claude-haiku-4-5');
      expect(resolved?.synthesisModel).toBe('claude-haiku-4-5');
    });
  });

  describe('minConfidence merge', () => {
    it('uses defaults.minConfidence when no skill or trigger override', () => {
      const config: WardenConfig = {
        ...baseConfig,
        defaults: { minConfidence: 'high' },
      };

      const [resolved] = resolveSkillConfigs(config);
      expect(resolved?.minConfidence).toBe('high');
    });

    it('skill-level minConfidence overrides defaults', () => {
      const skill: SkillConfig = {
        name: 'test-skill',
        minConfidence: 'low',
        triggers: [
          { type: 'pull_request', actions: ['opened'] },
        ],
      };

      const config: WardenConfig = {
        version: 1,
        skills: [skill],
        defaults: { minConfidence: 'high' },
      };

      const [resolved] = resolveSkillConfigs(config);
      expect(resolved?.minConfidence).toBe('low');
    });

    it('trigger-level minConfidence overrides skill and defaults', () => {
      const skill: SkillConfig = {
        name: 'test-skill',
        minConfidence: 'high',
        triggers: [
          {
            type: 'pull_request',
            actions: ['opened'],
            minConfidence: 'low',
          },
        ],
      };

      const config: WardenConfig = {
        version: 1,
        skills: [skill],
        defaults: { minConfidence: 'medium' },
      };

      const [resolved] = resolveSkillConfigs(config);
      expect(resolved?.minConfidence).toBe('low');
    });

    it('wildcard entry inherits minConfidence from skill and defaults', () => {
      const config: WardenConfig = {
        version: 1,
        skills: [{ name: 'test-skill', minConfidence: 'high' }],
        defaults: { minConfidence: 'medium' },
      };

      const [resolved] = resolveSkillConfigs(config);
      expect(resolved?.type).toBe('*');
      expect(resolved?.minConfidence).toBe('high');
    });

    it('minConfidence is undefined when not configured', () => {
      const [resolved] = resolveSkillConfigs(baseConfig);
      expect(resolved?.minConfidence).toBeUndefined();
    });
  });
});

describe('mergeWardenConfigs', () => {
  it('merges org defaults with repo overrides and appends skills', () => {
    const baseConfig: WardenConfig = {
      version: 1,
      defaults: {
        failOn: 'high',
        ignorePaths: ['dist/**'],
        ignore: { paths: ['**/vendor/**'] },
        scan: { maxFiles: 100, maxFileBytes: 1000 },
        slicing: {
          filePatterns: [{ pattern: '**/*.lock', mode: 'skip' }],
          coalesce: { enabled: true, maxGapLines: 20, maxSliceSize: 4000 },
          maxContextFiles: 25,
        },
      },
      skills: [{
        name: 'org-skill',
        triggers: [{ type: 'pull_request', actions: ['opened'] }],
      }],
    };

    const repoConfig: WardenConfig = {
      version: 1,
      defaults: {
        reportOn: 'medium',
        ignorePaths: ['coverage/**'],
        ignore: { paths: ['!**/vendor/kept.ts', '**/fixtures/**'] },
        scan: { maxFiles: 50, maxChangedLines: 2000 },
        slicing: {
          filePatterns: [{ pattern: '**/*.snap', mode: 'skip' }],
          coalesce: { maxGapLines: 5, maxSliceSize: 2000, enabled: true },
          maxContextFiles: 10,
        },
      },
      skills: [{
        name: 'repo-skill',
        triggers: [{ type: 'pull_request', actions: ['opened'] }],
      }],
    };

    const merged = mergeWardenConfigs(baseConfig, repoConfig);

    expect(merged.defaults).toEqual({
      failOn: 'high',
      reportOn: 'medium',
      ignorePaths: ['dist/**', 'coverage/**'],
      ignore: {
        paths: ['**/vendor/**', '!**/vendor/kept.ts', '**/fixtures/**'],
      },
      scan: {
        maxFiles: 50,
        maxFileBytes: 1000,
        maxChangedLines: 2000,
      },
      slicing: {
        filePatterns: [
          { pattern: '**/*.lock', mode: 'skip' },
          { pattern: '**/*.snap', mode: 'skip' },
        ],
        coalesce: { enabled: true, maxGapLines: 5, maxSliceSize: 2000 },
        maxContextFiles: 10,
      },
    });
    expect(merged.skills.map((skill) => skill.name)).toEqual(['org-skill', 'repo-skill']);
  });

  it('deep-merges nested default model lanes across layers', () => {
    const baseConfig: WardenConfig = {
      version: 1,
      defaults: {
        agent: { model: 'agent-base', maxTurns: 20 },
        auxiliary: { model: 'aux-base', maxRetries: 5 },
        synthesis: { model: 'synth-base' },
      },
      skills: [],
    };

    const repoConfig: WardenConfig = {
      version: 1,
      defaults: {
        agent: { model: 'agent-repo' },
        auxiliary: { model: 'aux-repo' },
      },
      skills: [],
    };

    const merged = mergeWardenConfigs(baseConfig, repoConfig);

    expect(merged.defaults).toMatchObject({
      agent: { model: 'agent-repo', maxTurns: 20 },
      auxiliary: { model: 'aux-repo', maxRetries: 5 },
      synthesis: { model: 'synth-base' },
    });
  });

  it('applies the metrics memory default when a repository changes the data profile', () => {
    const baseConfig = WardenConfigSchema.parse({
      version: 1,
      service: { data: 'findings', memory: true },
    });
    const repoConfig = WardenConfigSchema.parse({
      version: 1,
      service: { data: 'metrics' },
    });

    const merged = mergeWardenConfigs(baseConfig, repoConfig);

    expect(merged.service).toMatchObject({ data: 'metrics' });
    expect(merged.service?.memory).toBeUndefined();
  });

  it('uses base skills and warns for duplicate skill names across layers', () => {
    const baseConfig: WardenConfig = {
      version: 1,
      skills: [{
        name: 'shared-skill',
        triggers: [{ type: 'pull_request', actions: ['opened'] }],
      }],
    };

    const repoConfig: WardenConfig = {
      version: 1,
      skills: [{
        name: 'shared-skill',
        triggers: [{ type: 'pull_request', actions: ['opened'] }],
      }],
    };

    const warnings: string[] = [];
    const merged = mergeWardenConfigs(baseConfig, repoConfig, {
      baseConfigPath: '.warden-org/warden.toml',
      repoConfigPath: 'warden.toml',
      onWarning: (message) => warnings.push(message),
    });

    expect(merged.skills).toHaveLength(1);
    expect(merged.skills[0]?.name).toBe('shared-skill');
    expect(warnings).toEqual([
      'Skill "shared-skill" is defined in both .warden-org/warden.toml and warden.toml. ' +
      'Using the base config skill and ignoring the repo config duplicate.',
    ]);
  });
});

describe('buildSkillRootsByName', () => {
  it('does not require baseSkillRoot when the base config only uses remote skills', () => {
    const layered = {
      config: {
        version: 1 as const,
        skills: [{ name: 'org-skill', remote: 'owner/repo' }],
      },
      baseConfig: {
        version: 1 as const,
        skills: [{ name: 'org-skill', remote: 'owner/repo' }],
      },
    };

    expect(buildSkillRootsByName('/repo', layered)).toBeUndefined();
  });

  it('resolves built-in base skills without baseSkillRoot', () => {
    const layered = {
      config: {
        version: 1 as const,
        skills: [{ name: 'security-review' }],
      },
      baseConfig: {
        version: 1 as const,
        skills: [{ name: 'security-review' }],
      },
    };

    const roots = buildSkillRootsByName('/repo', layered);
    const [resolved] = resolveLayeredSkillConfigs(layered, undefined, roots);

    expect(roots).toEqual({ base: { 'security-review': undefined } });
    expect(resolved?.useBuiltinSkill).toBe(true);
    expect(resolved?.skillRoot).toBeUndefined();
  });

  it('requires baseSkillRoot when base config defines local skills', () => {
    const layered = {
      config: {
        version: 1 as const,
        skills: [{ name: 'org-skill' }],
      },
      baseConfig: {
        version: 1 as const,
        skills: [{ name: 'org-skill' }],
      },
    };

    expect(() => buildSkillRootsByName('/repo', layered)).toThrow(ConfigLoadError);
    expect(() => buildSkillRootsByName('/repo', layered)).toThrow(
      'base-skill-root is required when the base config defines local skills'
    );
  });

  it('does not treat package-shaped repo skills as built-in base skills', () => {
    const layered = {
      config: {
        version: 1 as const,
        skills: [{ name: 'attacker-skill' }],
      },
      baseConfig: {
        version: 1 as const,
        skills: [{ name: 'attacker-skill' }],
      },
    };

    expect(() => buildSkillRootsByName('/repo', layered)).toThrow(ConfigLoadError);
    expect(() => buildSkillRootsByName('/repo', layered)).toThrow(
      'base-skill-root is required when the base config defines local skills'
    );
  });

  it('keeps base and repo skill roots separate', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'warden-skill-roots-'));
    const layered = {
      config: {
        version: 1 as const,
        skills: [{ name: 'shared-skill' }],
      },
      baseConfig: {
        version: 1 as const,
        skills: [{ name: 'shared-skill' }],
      },
      repoConfig: {
        version: 1 as const,
        skills: [{ name: 'shared-skill' }],
      },
    };

    try {
      mkdirSync(join(tempDir, '.warden-org'));

      const roots = buildSkillRootsByName(tempDir, layered, '.warden-org');

      expect(roots).toEqual({
        base: { 'shared-skill': join(tempDir, '.warden-org') },
        repo: { 'shared-skill': tempDir },
      });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe('resolveLayeredSkillConfigs', () => {
  it('keeps base defaults attached to base skills when repo config adds its own defaults', () => {
    const baseConfig: WardenConfig = {
      version: 1,
      defaults: {
        failOn: 'high',
        batchDelayMs: 1000,
        auxiliaryMaxRetries: 7,
        slicing: { maxContextFiles: 25 },
      },
      skills: [{
        name: 'org-skill',
        triggers: [{ type: 'pull_request', actions: ['opened'] }],
      }],
    };

    const repoConfig: WardenConfig = {
      version: 1,
      defaults: {
        failOn: 'low',
        batchDelayMs: 10,
        auxiliaryMaxRetries: 1,
        slicing: { maxContextFiles: 5 },
      },
      skills: [{
        name: 'repo-skill',
        triggers: [{ type: 'pull_request', actions: ['opened'] }],
      }],
    };

    const resolved = resolveLayeredSkillConfigs({
      config: mergeWardenConfigs(baseConfig, repoConfig),
      baseConfig,
      repoConfig,
    });

    expect(resolved).toHaveLength(2);
    expect(resolved[0]).toMatchObject({
      name: 'org-skill',
      failOn: 'high',
      batchDelayMs: 1000,
      auxiliaryMaxRetries: 7,
      maxContextFiles: 25,
    });
    expect(resolved[1]).toMatchObject({
      name: 'repo-skill',
      failOn: 'low',
      batchDelayMs: 10,
      auxiliaryMaxRetries: 1,
      maxContextFiles: 5,
    });
  });

  it('keeps incremental mode per layer but lets repo skills inherit the base incrementalApp', () => {
    const baseConfig: WardenConfig = {
      version: 1,
      defaults: { incremental: true, incrementalApp: 'sentry-warden' },
      skills: [
        { name: 'org-skill' },
        { name: 'org-full-review', incremental: false },
      ],
    };
    const repoConfig: WardenConfig = {
      version: 1,
      defaults: { incremental: false },
      skills: [
        { name: 'org-skill', incremental: false },
        { name: 'repo-skill', incremental: true },
      ],
    };

    const resolved = resolveLayeredSkillConfigs({
      config: mergeWardenConfigs(baseConfig, repoConfig),
      baseConfig,
      repoConfig,
    });

    // The repo cannot change the mode of an org skill; its duplicate is dropped.
    expect(resolved.map((t) => [t.name, t.incremental, t.incrementalApp])).toEqual([
      ['org-skill', true, 'sentry-warden'],
      ['org-full-review', false, 'sentry-warden'],
      ['repo-skill', true, 'sentry-warden'],
    ]);
  });

  it('lets repo skills inherit the base incremental default unless the repo overrides it', () => {
    const baseConfig: WardenConfig = {
      version: 1,
      defaults: { incremental: true, incrementalApp: 'sentry-warden' },
      skills: [{ name: 'org-skill' }],
    };
    const repoConfig: WardenConfig = {
      version: 1,
      skills: [
        { name: 'repo-skill' },
        { name: 'repo-full-review', incremental: false },
        {
          name: 'repo-trigger-full-review',
          triggers: [{ type: 'pull_request', actions: ['opened'], incremental: false }],
        },
      ],
    };

    const inherited = resolveLayeredSkillConfigs({
      config: mergeWardenConfigs(baseConfig, repoConfig),
      baseConfig,
      repoConfig,
    });

    expect(inherited.map((t) => [t.name, t.incremental])).toEqual([
      ['org-skill', true],
      ['repo-skill', true],
      ['repo-full-review', false],
      ['repo-trigger-full-review', false],
    ]);

    const repoOptOut: WardenConfig = { ...repoConfig, defaults: { incremental: false } };
    const optedOut = resolveLayeredSkillConfigs({
      config: mergeWardenConfigs(baseConfig, repoOptOut),
      baseConfig,
      repoConfig: repoOptOut,
    });

    expect(optedOut.map((t) => [t.name, t.incremental])).toEqual([
      ['org-skill', true],
      ['repo-skill', false],
      ['repo-full-review', false],
      ['repo-trigger-full-review', false],
    ]);
  });

  it('lets repo-defined skills inherit the base runtime when repo defaults omit it', () => {
    const baseConfig = {
      version: 1,
      defaults: {
        runtime: 'pi',
      },
      skills: [{
        name: 'org-skill',
        triggers: [{ type: 'pull_request', actions: ['opened'] }],
      }],
    } as unknown as WardenConfig;

    const repoConfig: WardenConfig = {
      version: 1,
      skills: [{
        name: 'repo-skill',
        triggers: [{ type: 'pull_request', actions: ['opened'] }],
      }],
    };

    const resolved = resolveLayeredSkillConfigs({
      config: { version: 1, skills: [] },
      baseConfig,
      repoConfig,
    });

    expect(resolved).toHaveLength(2);
    expect(resolved[0]?.runtime).toBe('pi');
    expect(resolved[1]?.runtime).toBe('pi');
  });

  it('inherits base execution defaults without inheriting base policy defaults', () => {
    const baseConfig: WardenConfig = {
      version: 1,
      defaults: {
        failOn: 'high',
        model: 'openrouter/moonshotai/kimi-k3',
        agent: { maxTurns: 30, effort: 'max', maxOutputTokens: 16_000, turnTimeoutMs: 120_000 },
        auxiliary: {
          model: 'openrouter/openai/gpt-5.6-luna',
          effort: 'high',
          maxRetries: 5,
        },
        synthesis: { model: 'openrouter/anthropic/claude-sonnet-4.6' },
        ignorePaths: ['base/**'],
        runtime: 'pi',
        verification: { enabled: false },
        slicing: { maxContextFiles: 25 },
      },
      skills: [{
        name: 'org-skill',
        triggers: [{ type: 'pull_request', actions: ['opened'] }],
      }],
    };

    const repoConfig: WardenConfig = {
      version: 1,
      skills: [{
        name: 'repo-skill',
        triggers: [{ type: 'pull_request', actions: ['opened'] }],
      }],
    };

    const resolved = resolveLayeredSkillConfigs({
      config: { version: 1, skills: [] },
      baseConfig,
      repoConfig,
    });

    expect(resolved).toHaveLength(2);
    expect(resolved[0]?.verifyFindings).toBe(false);
    expect(resolved[1]?.verifyFindings).toBe(false);
    expect(resolved[1]?.runtime).toBe('pi');
    expect(resolved[1]?.failOn).toBeUndefined();
    expect(resolved[1]?.model).toBe('openrouter/moonshotai/kimi-k3');
    expect(resolved[1]?.maxTurns).toBe(30);
    expect(resolved[1]?.effort).toBe('max');
    expect(resolved[1]?.maxOutputTokens).toBe(16_000);
    expect(resolved[1]?.turnTimeoutMs).toBe(120_000);
    expect(resolved[1]?.auxiliaryModel).toBe('openrouter/openai/gpt-5.6-luna');
    expect(resolved[1]?.auxiliaryEffort).toBe('high');
    expect(resolved[1]?.auxiliaryMaxRetries).toBe(5);
    expect(resolved[1]?.synthesisModel).toBe('openrouter/anthropic/claude-sonnet-4.6');
    expect(resolved[1]?.filters.ignorePaths).toBeUndefined();
    expect(resolved[1]?.maxContextFiles).toBeUndefined();
  });

  it('lets repo execution defaults override inherited base defaults', () => {
    const baseConfig: WardenConfig = {
      version: 1,
      defaults: {
        agent: {
          model: 'openrouter/moonshotai/kimi-k3',
          maxTurns: 30,
          effort: 'max',
        },
        auxiliary: {
          model: 'openrouter/openai/gpt-5.6-luna',
          effort: 'high',
          maxRetries: 5,
        },
        synthesis: { model: 'openrouter/anthropic/claude-sonnet-4.6' },
      },
      skills: [{ name: 'org-skill' }],
    };

    const repoConfig: WardenConfig = {
      version: 1,
      defaults: {
        model: 'openrouter/x-ai/grok-4.5',
        maxTurns: 12,
        agent: { effort: 'low' },
        auxiliary: { model: 'openrouter/google/gemini-3.1-pro-preview' },
        auxiliaryMaxRetries: 2,
        synthesis: { model: 'openrouter/openai/gpt-5.5' },
      },
      skills: [{ name: 'repo-skill' }],
    };

    const resolved = resolveLayeredSkillConfigs({
      config: mergeWardenConfigs(baseConfig, repoConfig),
      baseConfig,
      repoConfig,
    });

    expect(resolved[1]).toMatchObject({
      name: 'repo-skill',
      model: 'openrouter/x-ai/grok-4.5',
      maxTurns: 12,
      effort: 'low',
      auxiliaryModel: 'openrouter/google/gemini-3.1-pro-preview',
      auxiliaryEffort: 'high',
      auxiliaryMaxRetries: 2,
      synthesisModel: 'openrouter/openai/gpt-5.5',
    });
  });

  it('lets a repo-layer skill override inherited base verification defaults', () => {
    const baseConfig: WardenConfig = {
      version: 1,
      defaults: {
        verification: { enabled: false },
      },
      skills: [{
        name: 'org-skill',
        triggers: [{ type: 'pull_request', actions: ['opened'] }],
      }],
    };

    const repoConfig: WardenConfig = {
      version: 1,
      skills: [{
        name: 'repo-skill',
        verification: { enabled: true },
        triggers: [{ type: 'pull_request', actions: ['opened'] }],
      }],
    };

    const resolved = resolveLayeredSkillConfigs({
      config: { version: 1, skills: [] },
      baseConfig,
      repoConfig,
    });

    expect(resolved).toHaveLength(2);
    expect(resolved[0]?.verifyFindings).toBe(false);
    expect(resolved[1]?.verifyFindings).toBe(true);
  });

  it('ignores repo layer duplicates when resolving skills', () => {
    const baseConfig: WardenConfig = {
      version: 1,
      skills: [{
        name: 'shared-skill',
        triggers: [{ type: 'pull_request', actions: ['opened'] }],
      }],
    };

    const repoConfig: WardenConfig = {
      version: 1,
      skills: [{
        name: 'shared-skill',
        triggers: [{ type: 'pull_request', actions: ['opened'] }],
      }],
    };

    const resolved = resolveLayeredSkillConfigs(
      {
        config: { version: 1, skills: [] },
        baseConfig,
        repoConfig,
      },
      undefined,
      {
        base: { 'shared-skill': '/repo/.warden-org' },
        repo: { 'shared-skill': '/repo' },
      }
    );

    expect(resolved).toHaveLength(1);
    expect(resolved[0]?.skillRoot).toBe('/repo/.warden-org');
  });
});

describe('loadLayeredWardenConfig', () => {
  it('loads base skill and skips repo duplicate with a warning', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'warden-config-'));
    const warnings: string[] = [];

    try {
      mkdirSync(join(tempDir, '.warden-org'));
      writeFileSync(
        join(tempDir, '.warden-org', 'warden.toml'),
        [
          'version = 1',
          '',
          '[[skills]]',
          'name = "security-review"',
          '',
        ].join('\n')
      );
      writeFileSync(
        join(tempDir, 'warden.toml'),
        [
          'version = 1',
          '',
          '[[skills]]',
          'name = "security-review"',
          '',
          '[[skills]]',
          'name = "repo-only"',
          '',
        ].join('\n')
      );

      const layered = loadLayeredWardenConfig(tempDir, {
        baseConfigPath: '.warden-org/warden.toml',
        configPath: 'warden.toml',
        onWarning: (message) => warnings.push(message),
      });

      expect(layered.config.skills.map((skill) => skill.name)).toEqual([
        'security-review',
        'repo-only',
      ]);
      expect(layered.repoConfig?.skills.map((skill) => skill.name)).toEqual(['repo-only']);
      expect(warnings).toEqual([
        'Skill "security-review" is defined in both .warden-org/warden.toml and warden.toml. ' +
        'Using the base config skill and ignoring the repo config duplicate.',
      ]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('rejects using the same file for the base and repo config', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'warden-config-'));

    try {
      writeFileSync(join(tempDir, 'warden.toml'), 'version = 1\n');

      expect(() => loadLayeredWardenConfig(tempDir, {
        baseConfigPath: './warden.toml',
        configPath: 'warden.toml',
      })).toThrow(ConfigLoadError);
      expect(() => loadLayeredWardenConfig(tempDir, {
        baseConfigPath: './warden.toml',
        configPath: 'warden.toml',
      })).toThrow('base-config-path and config-path must point to different files');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe('renamed slicing config', () => {
  function load(toml: string) {
    const tempDir = mkdtempSync(join(tmpdir(), 'warden-config-'));
    const warnings: string[] = [];
    try {
      writeFileSync(join(tempDir, 'warden.toml'), toml);
      const config = loadWardenConfig(tempDir, { onWarning: (message) => warnings.push(message) });
      return { config, warnings };
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }

  it('loads [defaults.chunking] and maxChunkSize under the new names and warns', () => {
    const { config, warnings } = load(
      'version = 1\n' +
      '[[defaults.chunking.filePatterns]]\npattern = "**/*.java"\nmode = "whole-file"\n' +
      '[defaults.chunking.coalesce]\nmaxChunkSize = 4000\n'
    );
    expect(config.defaults?.slicing?.filePatterns).toEqual([{ pattern: '**/*.java', mode: 'whole-file' }]);
    expect(config.defaults?.slicing?.coalesce?.maxSliceSize).toBe(4000);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain('[defaults.chunking] is deprecated');
    expect(warnings[0]).toContain('Rename it to [defaults.slicing]');
    expect(warnings[1]).toContain('coalesce.maxChunkSize is deprecated');
    expect(warnings[1]).toContain('Rename it to coalesce.maxSliceSize');
  });

  it('loads maxChunkSize under [defaults.slicing] and warns', () => {
    const { config, warnings } = load('version = 1\n[defaults.slicing.coalesce]\nmaxChunkSize = 4000\n');
    expect(config.defaults?.slicing?.coalesce?.maxSliceSize).toBe(4000);
    expect(warnings).toEqual([expect.stringContaining('coalesce.maxChunkSize is deprecated')]);
  });

  it('fails when both the old and new names are set', () => {
    const toml = 'version = 1\n[defaults.chunking.coalesce]\nenabled = true\n[defaults.slicing.coalesce]\nenabled = false\n';
    expect(() => load(toml)).toThrow(ConfigLoadError);
    expect(() => load(toml)).toThrow('Both [defaults.chunking] and [defaults.slicing] are set');
  });

  it('warns through the layered loader for base and repo configs', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'warden-config-'));
    const warnings: string[] = [];
    try {
      mkdirSync(join(tempDir, '.warden-org'));
      writeFileSync(join(tempDir, '.warden-org', 'warden.toml'), 'version = 1\n');
      writeFileSync(join(tempDir, 'warden.toml'), 'version = 1\n[defaults.chunking.coalesce]\nmaxGapLines = 50\n');
      const layered = loadLayeredWardenConfig(tempDir, {
        baseConfigPath: '.warden-org/warden.toml',
        onWarning: (message) => warnings.push(message),
      });
      expect(layered.config.defaults?.slicing?.coalesce?.maxGapLines).toBe(50);
      expect(warnings).toEqual([expect.stringContaining('[defaults.chunking] is deprecated')]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('loads the new keys without warnings', () => {
    const { config, warnings } = load('version = 1\n[defaults.slicing.coalesce]\nmaxSliceSize = 4000\n');
    expect(config.defaults?.slicing?.coalesce?.maxSliceSize).toBe(4000);
    expect(warnings).toEqual([]);
  });
});

describe('maxTurns config', () => {
  it('accepts runtime, agent, auxiliary, and synthesis defaults', () => {
    const config = {
      version: 1,
      defaults: {
        runtime: 'pi',
        offline: true,
        agent: { model: 'claude-main', maxTurns: 25 },
        auxiliary: { model: 'claude-haiku-4-5', maxRetries: 2 },
        synthesis: { model: 'claude-opus-4-5' },
      },
      skills: [],
    };

    const result = WardenConfigSchema.safeParse(config);
    expect(result.success).toBe(true);
    expect(result.data?.defaults?.runtime).toBe('pi');
    expect(result.data?.defaults?.offline).toBe(true);
    expect(result.data?.defaults?.auxiliary?.model).toBe('claude-haiku-4-5');
    expect(result.data?.defaults?.synthesis?.model).toBe('claude-opus-4-5');
  });

  it('accepts effort in agent defaults', () => {
    const config = {
      version: 1,
      defaults: {
        agent: { effort: 'medium' },
      },
      skills: [],
    };

    const result = WardenConfigSchema.safeParse(config);
    expect(result.success).toBe(true);
    expect(result.data?.defaults?.agent?.effort).toBe('medium');
  });

  it('accepts effort in auxiliary defaults', () => {
    const config = {
      version: 1,
      defaults: {
        auxiliary: { effort: 'high' },
      },
      skills: [],
    };

    const result = WardenConfigSchema.safeParse(config);
    expect(result.success).toBe(true);
    expect(result.data?.defaults?.auxiliary?.effort).toBe('high');
  });

  it('rejects unknown effort levels', () => {
    const config = {
      version: 1,
      defaults: {
        agent: { effort: 'extreme' },
      },
      skills: [],
    };

    const result = WardenConfigSchema.safeParse(config);
    expect(result.success).toBe(false);
  });

  it('rejects unknown auxiliary effort levels', () => {
    const config = {
      version: 1,
      defaults: {
        auxiliary: { effort: 'extreme' },
      },
      skills: [],
    };

    const result = WardenConfigSchema.safeParse(config);
    expect(result.success).toBe(false);
  });

  it('accepts verification defaults', () => {
    const config = {
      version: 1,
      defaults: {
        verification: { enabled: false },
      },
      skills: [],
    };

    const result = WardenConfigSchema.safeParse(config);
    expect(result.success).toBe(true);
    expect(result.data?.defaults?.verification?.enabled).toBe(false);
  });

  it('accepts skill- and trigger-level verification overrides', () => {
    const config = {
      version: 1,
      skills: [{
        name: 'test-skill',
        verification: { enabled: false },
        triggers: [{
          type: 'pull_request',
          actions: ['opened'],
          verification: { enabled: true },
        }],
      }],
    };

    const result = WardenConfigSchema.safeParse(config);
    expect(result.success).toBe(true);
    expect(result.data?.skills[0]?.verification?.enabled).toBe(false);
    expect(result.data?.skills[0]?.triggers?.[0]?.verification?.enabled).toBe(true);
  });

  it('rejects unknown runtimes', () => {
    const config = {
      version: 1,
      defaults: { runtime: 'bogus' },
      skills: [],
    };

    const result = WardenConfigSchema.safeParse(config);
    expect(result.success).toBe(false);
  });

  it('rejects legacy split runtime provider settings', () => {
    const config = {
      version: 1,
      defaults: {
        agent: { provider: 'pi' },
        auxiliary: { provider: 'claude' },
      },
      skills: [],
    };

    const result = WardenConfigSchema.safeParse(config);
    expect(result.success).toBe(false);
  });

  it('accepts maxTurns in defaults', () => {
    const config = {
      version: 1,
      defaults: { maxTurns: 25 },
      skills: [],
    };

    const result = WardenConfigSchema.safeParse(config);
    expect(result.success).toBe(true);
    expect(result.data?.defaults?.maxTurns).toBe(25);
  });

  it('accepts maxTurns in skill', () => {
    const config = {
      version: 1,
      skills: [{ name: 'test', maxTurns: 30 }],
    };

    const result = WardenConfigSchema.safeParse(config);
    expect(result.success).toBe(true);
    expect(result.data?.skills[0]?.maxTurns).toBe(30);
  });

  it('accepts maxTurns in skill trigger', () => {
    const config = {
      version: 1,
      skills: [{
        name: 'test',
        triggers: [{ type: 'pull_request', actions: ['opened'], maxTurns: 30 }],
      }],
    };

    const result = WardenConfigSchema.safeParse(config);
    expect(result.success).toBe(true);
    expect(result.data?.skills[0]?.triggers?.[0]?.maxTurns).toBe(30);
  });

  it('rejects non-positive maxTurns', () => {
    const config = {
      version: 1,
      defaults: { maxTurns: 0 },
      skills: [],
    };

    const result = WardenConfigSchema.safeParse(config);
    expect(result.success).toBe(false);
  });

  it('rejects non-integer maxTurns', () => {
    const config = {
      version: 1,
      defaults: { maxTurns: 10.5 },
      skills: [],
    };

    const result = WardenConfigSchema.safeParse(config);
    expect(result.success).toBe(false);
  });
});

describe('batchDelayMs config', () => {
  it('accepts batchDelayMs in defaults', () => {
    const config = {
      version: 1,
      defaults: { batchDelayMs: 1000 },
      skills: [],
    };

    const result = WardenConfigSchema.safeParse(config);
    expect(result.success).toBe(true);
    expect(result.data?.defaults?.batchDelayMs).toBe(1000);
  });

  it('accepts zero batchDelayMs', () => {
    const config = {
      version: 1,
      defaults: { batchDelayMs: 0 },
      skills: [],
    };

    const result = WardenConfigSchema.safeParse(config);
    expect(result.success).toBe(true);
    expect(result.data?.defaults?.batchDelayMs).toBe(0);
  });

  it('rejects negative batchDelayMs', () => {
    const config = {
      version: 1,
      defaults: { batchDelayMs: -100 },
      skills: [],
    };

    const result = WardenConfigSchema.safeParse(config);
    expect(result.success).toBe(false);
  });

  it('rejects non-integer batchDelayMs', () => {
    const config = {
      version: 1,
      defaults: { batchDelayMs: 100.5 },
      skills: [],
    };

    const result = WardenConfigSchema.safeParse(config);
    expect(result.success).toBe(false);
  });
});

describe('trigger type config', () => {
  it('accepts pull_request trigger type', () => {
    const config = {
      version: 1,
      skills: [{
        name: 'test',
        triggers: [{ type: 'pull_request', actions: ['opened'] }],
      }],
    };

    const result = WardenConfigSchema.safeParse(config);
    expect(result.success).toBe(true);
    expect(result.data?.skills[0]?.triggers?.[0]?.type).toBe('pull_request');
  });

  it('accepts pull_request label filters', () => {
    const config = {
      version: 1,
      skills: [{
        name: 'test',
        triggers: [{ type: 'pull_request', actions: ['opened', 'labeled'], labels: ['trigger-warden'] }],
      }],
    };

    const result = WardenConfigSchema.safeParse(config);
    expect(result.success).toBe(true);
    expect(result.data?.skills[0]?.triggers?.[0]?.labels).toEqual(['trigger-warden']);
  });

  it('rejects label filters for non-pull_request triggers', () => {
    const config = {
      version: 1,
      skills: [{
        name: 'test',
        triggers: [{ type: 'local', labels: ['Warden'] }],
      }],
    };

    const result = WardenConfigSchema.safeParse(config);
    expect(result.success).toBe(false);
  });

  it('accepts local trigger type', () => {
    const config = {
      version: 1,
      skills: [{
        name: 'test',
        triggers: [{ type: 'local' }],
      }],
    };

    const result = WardenConfigSchema.safeParse(config);
    expect(result.success).toBe(true);
    expect(result.data?.skills[0]?.triggers?.[0]?.type).toBe('local');
  });

  it('accepts schedule trigger type', () => {
    const config = {
      version: 1,
      skills: [{
        name: 'test',
        paths: ['src/**/*.ts'],
        triggers: [{ type: 'schedule' }],
      }],
    };

    const result = WardenConfigSchema.safeParse(config);
    expect(result.success).toBe(true);
    expect(result.data?.skills[0]?.triggers?.[0]?.type).toBe('schedule');
  });

  it('rejects invalid trigger type', () => {
    const config = {
      version: 1,
      skills: [{
        name: 'test',
        triggers: [{ type: 'invalid' }],
      }],
    };

    const result = WardenConfigSchema.safeParse(config);
    expect(result.success).toBe(false);
  });

  it('requires actions for pull_request triggers', () => {
    const config = {
      version: 1,
      skills: [{
        name: 'test',
        triggers: [{ type: 'pull_request' }],
      }],
    };

    const result = WardenConfigSchema.safeParse(config);
    expect(result.success).toBe(false);
  });

  it('does not require actions for local triggers', () => {
    const config = {
      version: 1,
      skills: [{
        name: 'test',
        triggers: [{ type: 'local' }],
      }],
    };

    const result = WardenConfigSchema.safeParse(config);
    expect(result.success).toBe(true);
  });

  it('allows skill without triggers (wildcard)', () => {
    const config = {
      version: 1,
      skills: [{ name: 'test' }],
    };

    const result = WardenConfigSchema.safeParse(config);
    expect(result.success).toBe(true);
    expect(result.data?.skills[0]?.triggers).toBeUndefined();
  });
});

describe('skill name uniqueness', () => {
  it('allows unique skill names', () => {
    const config = {
      version: 1,
      skills: [
        { name: 'skill-a' },
        { name: 'skill-b' },
      ],
    };

    const result = WardenConfigSchema.safeParse(config);
    expect(result.success).toBe(true);
  });

  it('rejects duplicate skill names', () => {
    const config = {
      version: 1,
      skills: [
        { name: 'my-skill' },
        { name: 'my-skill' },
      ],
    };

    const result = WardenConfigSchema.safeParse(config);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.message).toContain('Duplicate skill names: my-skill');
    }
  });

  it('reports all duplicate names in error message', () => {
    const config = {
      version: 1,
      skills: [
        { name: 'dup-a' },
        { name: 'dup-a' },
        { name: 'dup-b' },
        { name: 'dup-b' },
        { name: 'unique' },
      ],
    };

    const result = WardenConfigSchema.safeParse(config);
    expect(result.success).toBe(false);
    if (!result.success) {
      const message = result.error.issues[0]?.message ?? '';
      expect(message).toContain('dup-a');
      expect(message).toContain('dup-b');
      expect(message).not.toContain('unique');
    }
  });
});

describe('schedule skill validation', () => {
  it('requires paths for skills with schedule triggers', () => {
    const config = {
      version: 1,
      skills: [{
        name: 'weekly-scan',
        triggers: [{ type: 'schedule' }],
      }],
    };

    const result = WardenConfigSchema.safeParse(config);
    expect(result.success).toBe(false);
  });

  it('accepts schedule skills with paths', () => {
    const config = {
      version: 1,
      skills: [{
        name: 'weekly-scan',
        paths: ['src/**/*.ts'],
        triggers: [{ type: 'schedule' }],
      }],
    };

    const result = WardenConfigSchema.safeParse(config);
    expect(result.success).toBe(true);
  });
});

describe('requestChanges and failCheck config', () => {
  it('accepts requestChanges in defaults', () => {
    const config = {
      version: 1,
      defaults: { requestChanges: false },
      skills: [],
    };

    const result = WardenConfigSchema.safeParse(config);
    expect(result.success).toBe(true);
    expect(result.data?.defaults?.requestChanges).toBe(false);
  });

  it('accepts failCheck in defaults', () => {
    const config = {
      version: 1,
      defaults: { failCheck: true },
      skills: [],
    };

    const result = WardenConfigSchema.safeParse(config);
    expect(result.success).toBe(true);
    expect(result.data?.defaults?.failCheck).toBe(true);
  });

  it('accepts requestChanges in skill', () => {
    const config = {
      version: 1,
      skills: [{ name: 'test', requestChanges: false }],
    };

    const result = WardenConfigSchema.safeParse(config);
    expect(result.success).toBe(true);
    expect(result.data?.skills[0]?.requestChanges).toBe(false);
  });

  it('accepts failCheck in skill trigger', () => {
    const config = {
      version: 1,
      skills: [{
        name: 'test',
        triggers: [{ type: 'pull_request', actions: ['opened'], failCheck: true }],
      }],
    };

    const result = WardenConfigSchema.safeParse(config);
    expect(result.success).toBe(true);
    expect(result.data?.skills[0]?.triggers?.[0]?.failCheck).toBe(true);
  });

  it('rejects non-boolean requestChanges', () => {
    const config = {
      version: 1,
      defaults: { requestChanges: 'yes' },
      skills: [],
    };

    const result = WardenConfigSchema.safeParse(config);
    expect(result.success).toBe(false);
  });
});

describe('incremental config', () => {
  it('accepts incremental at every level and incrementalApp in defaults', () => {
    const result = WardenConfigSchema.safeParse({
      version: 1,
      defaults: { incremental: true, incrementalApp: 'sentry-warden' },
      skills: [{
        name: 'test',
        incremental: false,
        triggers: [{ type: 'pull_request', actions: ['opened'], incremental: true }],
      }],
    });

    expect(result.success).toBe(true);
    expect(result.data?.defaults?.incrementalApp).toBe('sentry-warden');
    expect(result.data?.skills[0]?.triggers?.[0]?.incremental).toBe(true);
  });

  it('rejects an empty incrementalApp', () => {
    const result = WardenConfigSchema.safeParse({
      version: 1,
      defaults: { incrementalApp: '' },
      skills: [],
    });

    expect(result.success).toBe(false);
  });
});

describe('postChecks config', () => {
  it('accepts postChecks in defaults', () => {
    const config = {
      version: 1,
      defaults: { postChecks: false },
      skills: [],
    };

    const result = WardenConfigSchema.safeParse(config);
    expect(result.success).toBe(true);
    expect(result.data?.defaults?.postChecks).toBe(false);
  });

  it('rejects non-boolean postChecks', () => {
    const config = {
      version: 1,
      defaults: { postChecks: 'yes' },
      skills: [],
    };

    const result = WardenConfigSchema.safeParse(config);
    expect(result.success).toBe(false);
  });

  it('repo config overrides base config for postChecks on merge', () => {
    const baseConfig: WardenConfig = {
      version: 1,
      defaults: { postChecks: false },
      skills: [],
    };
    const repoConfig: WardenConfig = {
      version: 1,
      defaults: { postChecks: true },
      skills: [],
    };

    const merged = mergeWardenConfigs(baseConfig, repoConfig);
    expect(merged.defaults?.postChecks).toBe(true);
  });
});

describe('defaults.ignorePaths config', () => {
  it('accepts ignorePaths in defaults', () => {
    const config = {
      version: 1,
      defaults: { ignorePaths: ['dist/**', 'node_modules/**'] },
      skills: [],
    };

    const result = WardenConfigSchema.safeParse(config);
    expect(result.success).toBe(true);
    expect(result.data?.defaults?.ignorePaths).toEqual(['dist/**', 'node_modules/**']);
  });
});

describe('defaults.ignore and defaults.scan config', () => {
  it('accepts global ignore paths and scan limits', () => {
    const config = {
      version: 1,
      defaults: {
        ignore: { paths: ['**/fixtures/**', '!**/fixtures/regressions/**'] },
        scan: {
          maxFiles: 150,
          maxChangedLines: 10_000,
          maxFileBytes: 1_048_576,
          maxFileLines: 3_000,
        },
      },
      skills: [],
    };

    const result = WardenConfigSchema.safeParse(config);
    expect(result.success).toBe(true);
    expect(result.data?.defaults?.ignore?.paths).toEqual([
      '**/fixtures/**',
      '!**/fixtures/regressions/**',
    ]);
    expect(result.data?.defaults?.scan?.maxFiles).toBe(150);
  });

  it('rejects non-positive scan limits', () => {
    const config = {
      version: 1,
      defaults: {
        scan: { maxFiles: 0 },
      },
      skills: [],
    };

    const result = WardenConfigSchema.safeParse(config);
    expect(result.success).toBe(false);
  });
});

describe('logs config', () => {
  it('accepts logs section with cleanup and retentionDays', () => {
    const config = {
      version: 1,
      skills: [],
      logs: { cleanup: 'auto', retentionDays: 7 },
    };

    const result = WardenConfigSchema.safeParse(config);
    expect(result.success).toBe(true);
    expect(result.data?.logs?.cleanup).toBe('auto');
    expect(result.data?.logs?.retentionDays).toBe(7);
  });

  it('defaults cleanup to "ask" and retentionDays to 30', () => {
    const config = {
      version: 1,
      skills: [],
      logs: {},
    };

    const result = WardenConfigSchema.safeParse(config);
    expect(result.success).toBe(true);
    expect(result.data?.logs?.cleanup).toBe('ask');
    expect(result.data?.logs?.retentionDays).toBe(30);
  });

  it('accepts all cleanup modes', () => {
    for (const mode of ['ask', 'auto', 'never']) {
      const config = {
        version: 1,
        skills: [],
        logs: { cleanup: mode },
      };

      const result = WardenConfigSchema.safeParse(config);
      expect(result.success).toBe(true);
      expect(result.data?.logs?.cleanup).toBe(mode);
    }
  });

  it('rejects invalid cleanup mode', () => {
    const config = {
      version: 1,
      skills: [],
      logs: { cleanup: 'sometimes' },
    };

    const result = WardenConfigSchema.safeParse(config);
    expect(result.success).toBe(false);
  });

  it('rejects non-positive retentionDays', () => {
    const config = {
      version: 1,
      skills: [],
      logs: { retentionDays: 0 },
    };

    const result = WardenConfigSchema.safeParse(config);
    expect(result.success).toBe(false);
  });

  it('rejects non-integer retentionDays', () => {
    const config = {
      version: 1,
      skills: [],
      logs: { retentionDays: 3.5 },
    };

    const result = WardenConfigSchema.safeParse(config);
    expect(result.success).toBe(false);
  });

  it('config is valid without logs section', () => {
    const config = {
      version: 1,
      skills: [],
    };

    const result = WardenConfigSchema.safeParse(config);
    expect(result.success).toBe(true);
    expect(result.data?.logs).toBeUndefined();
  });
});

describe('plugins config', () => {
  function parse(config: unknown) {
    return WardenConfigSchema.safeParse({ version: 1, skills: [], ...(config as object) });
  }

  it('turns a [plugins.<name>] section into a reviewer trigger with shared settings', () => {
    const config = WardenConfigSchema.parse({
      version: 1,
      skills: [],
      defaults: { agent: { model: 'default-model', effort: 'low' }, auxiliary: { model: 'aux-default' }, ignorePaths: ['dist/**'] },
      plugins: {
        'security-review': {
          paths: ['src/**'],
          failOn: 'high',
          agent: { model: 'plugin-model', effort: 'high' },
          auxiliary: { model: 'plugin-aux' },
          triggers: [
            { type: 'pull_request', actions: ['opened'] },
            { type: 'pull_request', actions: ['synchronize'], model: 'trigger-model' },
          ],
        },
      },
    });

    const [opened, synchronize] = resolveSkillConfigs(config);

    expect(opened).toMatchObject({
      skill: 'security-review',
      plugin: { package: '@sentry/warden-plugin-security-review' },
      filters: { paths: ['src/**'], ignorePaths: ['dist/**'] },
      failOn: 'high',
      model: 'plugin-model',
      effort: 'high',
      auxiliaryModel: 'plugin-aux',
    });
    expect(synchronize?.model).toBe('trigger-model');
    expect(opened?.id).not.toBe(resolveSkillConfigs({ version: 1, skills: [{ name: 'security-review' }] })[0]?.id);
  });

  it('falls back to [defaults] for model settings', () => {
    const config = WardenConfigSchema.parse({
      version: 1,
      skills: [],
      defaults: { agent: { model: 'default-model', effort: 'low' }, auxiliary: { model: 'aux-default' } },
      plugins: { 'code-review': {} },
    });

    expect(resolveSkillConfigs(config)[0]).toMatchObject({
      skill: 'code-review',
      type: '*',
      model: 'default-model',
      effort: 'low',
      auxiliaryModel: 'aux-default',
    });
  });

  it('keeps plugin options and the version of third-party plugins', () => {
    const config = WardenConfigSchema.parse({
      version: 1,
      skills: [],
      plugins: { owners: { package: '@acme/warden-owners', version: '1.4.2', options: { team: 'core' } } },
    });

    expect(resolveSkillConfigs(config)[0]?.plugin).toEqual({
      package: '@acme/warden-owners',
      version: '1.4.2',
      options: { team: 'core' },
    });
  });

  it.each([
    [{ plugins: { owners: { package: '@acme/warden-owners' } } }, 'needs an exact version'],
    [{ plugins: { owners: { package: '@acme/warden-owners', version: '^1.4.0' } } }, 'must be an exact version'],
    [{ plugins: { 'security-review': { version: '1.0.0' } } }, 'is bundled with Warden'],
    [{ plugins: { Security: {} } }, 'must be a lowercase id'],
    [{ skills: [{ name: 'security-review' }], plugins: { 'security-review': {} } }, 'is both a skill and a plugin'],
    [{ plugins: { 'security-review': { triggers: [{ type: 'schedule' }] } } }, 'paths is required for plugins with schedule triggers'],
  ])('rejects %j', (config, message) => {
    const result = parse(config);
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.message).join('\n')).toContain(message);
  });

  it('uses a base config plugin over a repo skill of the same name', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'warden-config-'));
    const warnings: string[] = [];

    try {
      mkdirSync(join(tempDir, '.warden-org'));
      writeFileSync(
        join(tempDir, '.warden-org', 'warden.toml'),
        [
          'version = 1',
          '',
          '[plugins.security-review]',
          '',
          '[[plugins.security-review.triggers]]',
          'type = "pull_request"',
          'actions = ["opened"]',
          '',
        ].join('\n')
      );
      writeFileSync(
        join(tempDir, 'warden.toml'),
        [
          'version = 1',
          '',
          '[[skills]]',
          'name = "security-review"',
          'paths = ["src/**"]',
          '',
          '[[skills]]',
          'name = "repo-only"',
          '',
        ].join('\n')
      );

      const layered = loadLayeredWardenConfig(tempDir, {
        baseConfigPath: '.warden-org/warden.toml',
        configPath: 'warden.toml',
        onWarning: (message) => warnings.push(message),
      });

      expect(Object.keys(layered.config.plugins ?? {})).toEqual(['security-review']);
      expect(layered.config.skills.map((skill) => skill.name)).toEqual(['repo-only']);
      expect(warnings).toEqual([
        'Skill "security-review" is defined in both .warden-org/warden.toml and warden.toml. ' +
        'Using the base config plugin and ignoring the repo config duplicate.',
      ]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('runs only plugins the base config names when a base config is in use', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'warden-config-'));
    const warnings: string[] = [];

    try {
      mkdirSync(join(tempDir, '.warden-org'));
      writeFileSync(
        join(tempDir, '.warden-org', 'warden.toml'),
        ['version = 1', '', '[plugins.security-review]', 'failOn = "high"', ''].join('\n')
      );
      writeFileSync(
        join(tempDir, 'warden.toml'),
        [
          'version = 1',
          '',
          '[plugins.security-review]',
          'failOn = "low"',
          '',
          '[plugins.owners]',
          'package = "@acme/warden-owners"',
          'version = "1.0.0"',
          '',
        ].join('\n')
      );

      const layered = loadLayeredWardenConfig(tempDir, {
        baseConfigPath: '.warden-org/warden.toml',
        configPath: 'warden.toml',
        onWarning: (message) => warnings.push(message),
      });
      const triggers = resolveLayeredSkillConfigs(layered);

      expect(triggers.map((trigger) => [trigger.skill, trigger.failOn])).toEqual([['security-review', 'high']]);
      expect(Object.keys(layered.config.plugins ?? {})).toEqual(['security-review']);
      expect(warnings).toEqual([
        'Plugin "security-review" in warden.toml is ignored because a base config is in use. Only plugins named in the base config run.',
        'Plugin "owners" in warden.toml is ignored because a base config is in use. Only plugins named in the base config run.',
      ]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
