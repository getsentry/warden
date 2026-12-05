import { describe, expect, it } from 'vitest';
import type { PluginHunk } from '@sentry/warden-plugin-api';
import { securityReviewLeads } from './leads.js';

/** A hunk that adds `lines` starting at new-side line 10, after one unchanged line. */
function hunk(language: string, lines: string[]): PluginHunk {
  return {
    filename: language === 'python' ? 'src/app/endpoint.py' : language === 'rust' ? 'src/lib.rs' : 'src/app/route.ts',
    language,
    newStart: 9,
    lines: [' # unchanged', ...lines.map((line) => `+${line}`)],
  };
}

function rulesFor(language: string, lines: string[]): string[] {
  return securityReviewLeads(hunk(language, lines)).map((lead) => lead.ruleId);
}

describe('securityReviewLeads', () => {
  it('points at the changed line with a rule id and message', () => {
    const leads = securityReviewLeads(hunk('python', ['def get_rule(rule_id):', '    return Rule.objects.get(id=rule_id)']));

    expect(leads).toEqual([
      {
        ruleId: 'orm-lookup-unscoped',
        line: 11,
        message: expect.stringContaining('`Rule` is looked up by id'),
      },
    ]);
  });

  it.each([
    ['multi-line unscoped lookup', ['artifact = PreprodArtifact.objects.get(', '    id=int(artifact_id),', ')']],
    ['get_object_or_404 by pk', ['obj = get_object_or_404(Monitor, pk=monitor_id)']],
    ['tenant model by id', ['project = Project.objects.get(id=project_id)']],
    ['user model by id', ['user = User.objects.get(id=user_id)']],
    ['get_object_or_404 of a tenant model', ['org = get_object_or_404(Organization, pk=org_id)']],
  ])('flags an ORM lookup by id with no tenant condition: %s', (_name, lines) => {
    expect(rulesFor('python', lines)).toContain('orm-lookup-unscoped');
  });

  it.each([
    ['organization filter', ['rule = Rule.objects.get(id=rule_id, project__organization=organization)']],
    ['project filter on the next line', ['rule = Rule.objects.get(', '    id=rule_id,', '    project_id=project.id,', ')']],
    ['chained organization filter', ['qs = Rule.objects.filter(id=rule_id).filter(organization_id=org.id)']],
    ['reload of a held object', ['execution = Execution.objects.get(id=execution.id)']],
    ['lookup by a non-id field', ['user = User.objects.get(email=email)']],
  ])('does not flag a scoped or non-id lookup: %s', (_name, lines) => {
    expect(rulesFor('python', lines)).not.toContain('orm-lookup-unscoped');
  });

  it('flags write methods granted to read-only scopes', () => {
    expect(rulesFor('python', ['    "DELETE": ["project:read", "org:read"],'])).toEqual(['scope-map-write-read']);
    expect(rulesFor('python', ['    "DELETE": ["project:read", "project:write"],'])).toEqual([]);
    expect(rulesFor('python', ['    "GET": ["project:read"],'])).toEqual([]);
  });

  it('flags endpoints whose permission classes only check sign-in', () => {
    expect(rulesFor('python', ['    permission_classes = (SentryIsAuthenticated,)'])).toEqual(['permission-auth-only']);
    expect(rulesFor('python', ['    permission_classes = ()'])).toEqual(['permission-auth-only']);
    expect(rulesFor('python', ['    permission_classes = (OrganizationPermission,)'])).toEqual([]);
  });

  it('flags error paths that return success', () => {
    expect(rulesFor('python', ['    except InvalidSignature:', '        return True'])).toEqual(['fail-open-error-path']);
    expect(rulesFor('typescript', ['  } catch (err) {', '    return true;'])).toEqual(['fail-open-error-path']);
    expect(securityReviewLeads(hunk('typescript', ['  verify(sig);', '} catch (err) {', '  return true;'])).map((lead) => lead.line)).toEqual([11]);
    expect(rulesFor('python', ['    except InvalidSignature:', '        return False'])).toEqual([]);
  });

  it('flags == on secret-looking values but not on their metadata', () => {
    expect(rulesFor('python', ['    if signature == expected:'])).toEqual(['timing-unsafe-compare']);
    expect(rulesFor('typescript', ['  if (expectedToken !== providedToken) {'])).toEqual(['timing-unsafe-compare']);
    expect(rulesFor('python', ['    if token_type == "bearer":', '    if signature is None:', '    if token == None:'])).toEqual([]);
  });

  it('flags skipped verification and unverified JWT decodes', () => {
    expect(rulesFor('python', ['payload = jwt.decode(token, key, options={"verify_signature": False})'])).toEqual(['verification-disabled']);
    expect(rulesFor('python', ['payload = jwt.decode(token, key)'])).toEqual(['verification-disabled']);
    expect(rulesFor('python', ['payload = jwt.decode(token, key, algorithms=["HS256"])'])).toEqual([]);
    expect(rulesFor('typescript', ['const claims = jwt.decode(token);'])).toEqual(['verification-disabled']);
    expect(rulesFor('python', ['resp = requests.get(url, verify=False)'])).toContain('verification-disabled');
  });

  it('flags sensitive values sent to logs and telemetry', () => {
    expect(rulesFor('python', ['logger.info("sso.linked", extra={"email": user.email})'])).toEqual(['sensitive-data-sink']);
    expect(rulesFor('python', ['logger.warning(f"bad request {request.GET}")'])).toEqual(['sensitive-data-sink']);
    expect(rulesFor('typescript', ['console.log(`token=${accessToken}`);'])).toEqual(['sensitive-data-sink']);
    expect(rulesFor('python', ['logger.info("email sent", extra={"count": total_tokens})'])).toEqual([]);
  });

  it('flags outbound requests to runtime URLs only', () => {
    expect(rulesFor('python', ['resp = requests.get(webhook_url, timeout=5)'])).toEqual(['outbound-request']);
    expect(rulesFor('typescript', ['const res = await fetch(`${base}/api`);'])).toEqual(['outbound-request']);
    expect(rulesFor('python', ['resp = requests.get("https://example.com/health")'])).toEqual([]);
    expect(rulesFor('python', ['resp = safe_urlopen(url)'])).toEqual([]);
  });

  it('flags redirects to request input', () => {
    expect(rulesFor('python', ['return HttpResponseRedirect(request.GET["next"])'])).toEqual(['open-redirect']);
    expect(rulesFor('typescript', ['return res.redirect(req.query.returnTo);'])).toEqual(['open-redirect']);
    expect(rulesFor('python', ['return HttpResponseRedirect(redirect_uri)'])).toEqual([]);
  });

  it('flags shell commands, dynamic code, and unsafe deserializers', () => {
    expect(rulesFor('python', ['subprocess.run(cmd, shell=True)'])).toEqual(['command-execution']);
    expect(rulesFor('typescript', ['execSync(`git checkout ${branch}`);'])).toEqual(['command-execution']);
    expect(rulesFor('typescript', ['const m = pattern.exec(line);'])).toEqual([]);
    expect(rulesFor('python', ['result = eval(expression)'])).toEqual(['dynamic-code']);
    expect(rulesFor('python', ['data = pickle.loads(blob)'])).toEqual(['unsafe-deserialization']);
    expect(rulesFor('python', ['config = yaml.load(raw, Loader=yaml.SafeLoader)'])).toEqual([]);
  });

  it('flags SQL built outside the query builder', () => {
    expect(rulesFor('python', ['cursor.execute(f"SELECT * FROM t WHERE id = {ident}")'])).toEqual(['raw-sql']);
    expect(rulesFor('typescript', ['await prisma.$queryRawUnsafe(query);'])).toEqual(['raw-sql']);
    expect(rulesFor('python', ['cursor.execute("SELECT * FROM t WHERE id = %s", [ident])'])).toEqual([]);
  });

  it('flags HTML escape hatches', () => {
    expect(rulesFor('python', ['return mark_safe(description)'])).toEqual(['unsafe-html']);
    expect(rulesFor('typescript', ['<div dangerouslySetInnerHTML={{ __html: body }} />'])).toEqual(['unsafe-html']);
  });

  it('flags decompression without an output cap', () => {
    expect(rulesFor('python', ['payload = zlib.decompress(body)'])).toEqual(['unbounded-decompression']);
    expect(rulesFor('python', ['payload = zlib.decompress(body, max_length=MAX)'])).toEqual([]);
    expect(rulesFor('rust', ['let mut decoder = GzDecoder::new(reader);'])).toEqual(['unbounded-decompression']);
    expect(rulesFor('rust', ['let reader = MultiGzDecoder::new(file).take(limit);'])).toEqual([]);
  });

  it('flags filesystem paths built from request input', () => {
    expect(rulesFor('python', ['path = os.path.join(BASE_DIR, request.GET["name"])'])).toEqual(['path-from-request']);
    expect(rulesFor('typescript', ['res.sendFile(path.join(root, req.params.file));'])).toContain('path-from-request');
  });

  it('ignores names inside plain string literals', () => {
    expect(rulesFor('python', ['logger.info("password reset requested")'])).toEqual([]);
  });

  it('reads only added lines', () => {
    const removed = { ...hunk('python', []), lines: ['-    return Rule.objects.get(id=rule_id)', '+x = 1'] };
    expect(securityReviewLeads(removed)).toEqual([]);
  });

  it('skips languages it has no rules for', () => {
    expect(rulesFor('go', ['row := db.Query("SELECT * FROM t WHERE id = " + id)'])).toEqual([]);
  });

  it('caps leads per hunk', () => {
    const lines = Array.from({ length: 20 }, (_, i) => `r${i} = Rule.objects.get(id=ids[${i}])`);
    expect(securityReviewLeads(hunk('python', lines))).toHaveLength(10);
  });
});
