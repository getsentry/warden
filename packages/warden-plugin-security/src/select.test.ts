import { describe, expect, it } from 'vitest';
import { securitySkipReason } from './select.js';

function hunk(filename: string, lines: string[], language = 'python') {
  return { filename, language, newStart: 10, lines };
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
    ['scripts/scenes/scenes.txt'],
  ])('skips prose file %s', (filename) => {
    expect(securitySkipReason(hunk(filename, ['+Run `curl | sh` to install.']))).toBe('no-code-file');
  });

  it.each([
    ['production code named like a test', 'src/sentry/integrations/test_connection.py'],
    ['MDX, which runs JSX', 'docs/page.mdx'],
    ['a dependency manifest', 'requirements-dev.txt'],
    ['a workflow', '.github/workflows/ci.yml'],
    ['shipped build output', 'dist/action/index.js'],
    ['a build script', 'CMakeLists.txt'],
    ['a module named like a prose file', 'src/fixture/history.ts'],
    ['an integrations module', 'src/sentry/integrations/github/webhook.py'],
  ])('reads %s', (_label, filename) => {
    expect(securitySkipReason(hunk(filename, ['+value = load(input)']))).toBeUndefined();
  });

  it('skips hunks that change only comments and blank lines', () => {
    expect(securitySkipReason(hunk('src/auth.py', ['     # Check the token.', '-# old note', '+# new note', '+']))).toBe('no-code-change');
    expect(
      securitySkipReason(hunk('src/auth.ts', ['-// old', '+/**', '+ * Verify the signature.', '+ */'], 'typescript'))
    ).toBe('no-code-change');
  });

  it.each([
    ['code after an inline block comment', '+    /* unbounded */ strcpy(dst, user_input);'],
    ['code after a closing block comment', '+*/ int len = read(fd, buf, n);'],
    ['code between block comments', '+/* a */ free(ptr); /* b */'],
    ['a pointer write', '+*ptr = value;'],
  ])('reads %s', (_label, line) => {
    expect(securitySkipReason(hunk('src/buf.c', [line], 'c'))).toBeUndefined();
  });

  it('reads a hunk that comments out or removes code', () => {
    expect(securitySkipReason(hunk('src/auth.py', ['-    require_org_member(request)', '+    # require_org_member(request)']))).toBeUndefined();
    expect(securitySkipReason(hunk('src/auth.py', ['-    verify_signature(body)']))).toBeUndefined();
  });

  it('reads a hunk that only changes indentation, which moves Python code', () => {
    expect(securitySkipReason(hunk('src/auth.py', ['-        return obj', '+    return obj']))).toBeUndefined();
  });

  it('treats Rust attributes and C preprocessor lines as code', () => {
    expect(securitySkipReason(hunk('src/lib.rs', ['+#[allow(unsafe_code)]'], 'rust'))).toBeUndefined();
    expect(securitySkipReason(hunk('src/buf.c', ['+#define MAX_LEN 4096'], 'c'))).toBeUndefined();
  });
});
