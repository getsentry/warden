import { describe, expect, it } from 'vitest';
import { securitySkipReason } from './select.js';

function hunk(filename: string, lines: string[], language = 'python', commentOnly = false) {
  return { filename, language, newStart: 10, lines, commentOnly };
}

describe('securitySkipReason', () => {
  it.each([
    ['tests/sentry/api/test_auth.py'],
    ['src/sentry/api/tests/test_views.py'],
    ['packages/core/test/client.test.ts'],
    ['static/app/views/settings.spec.tsx'],
    ['src/__tests__/fetch.ts'],
    ['tests/fixtures/payload.json'],
    ['conftest.py'],
    ['pkg/server/handler_test.go'],
    ['vendor/github.com/lib/pq/conn.go'],
    ['src/sentry/migrations/0921_add_column.py'],
    ['src/__snapshots__/view.test.tsx.snap'],
    ['dev-packages/e2e-tests/test-applications/express/src/app.ts'],
    ['dev-packages/node-integration-tests/suites/postgres/test.ts'],
    ['src/sentry/testutils/fixtures.py'],
    ['packages/core/vitest.config.ts'],
    ['packages/evals/vitest.evals.guardian.config.ts'],
  ])('skips test, fixture, vendored, and migration path %s', (filename) => {
    expect(securitySkipReason(hunk(filename, ['+token = request.GET["token"]']))).toBe('test-or-vendored');
  });

  it.each([
    ['README.md'],
    ['docs/auth.rst'],
    ['CHANGELOG.md'],
    ['LICENSE'],
    ['scripts/comment-length-baseline.json'],
    ['ast-grep/rules/no-host-globals-baseline.yml'],
  ])('skips prose file %s', (filename) => {
    expect(securitySkipReason(hunk(filename, ['+Run `curl | sh` to install.']))).toBe('no-code-file');
  });

  it.each([
    ['production code named like a test', 'src/sentry/integrations/test_connection.py'],
    ['MDX, which runs JSX', 'docs/page.mdx'],
    ['a dependency manifest', 'requirements-dev.txt'],
    ['a nested dependency manifest', 'requirements/base.txt'],
    ['a text template', 'templates/registration/password_reset_email.txt'],
    ['a workflow', '.github/workflows/ci.yml'],
    ['shipped build output', 'dist/action/index.js'],
    ['a build script', 'CMakeLists.txt'],
    ['a module named like a prose file', 'src/fixture/history.ts'],
    ['an integrations module', 'src/sentry/integrations/github/webhook.py'],
  ])('reads %s', (_label, filename) => {
    expect(securitySkipReason(hunk(filename, ['+value = load(input)']))).toBeUndefined();
  });

  it('skips hunks that Warden marked comment-only', () => {
    expect(securitySkipReason(hunk('src/auth.py', ['-# old note', '+# new note'], 'python', true))).toBe('no-code-change');
  });

  it('reads comment-looking lines that Warden did not mark comment-only', () => {
    // A `#` line inside a triple-quoted string, or a `//` line inside a template literal.
    expect(securitySkipReason(hunk('src/auth.py', ['+# DROP TABLE users']))).toBeUndefined();
    expect(securitySkipReason(hunk('src/auth.ts', ['+// injected'], 'typescript'))).toBeUndefined();
  });
});
