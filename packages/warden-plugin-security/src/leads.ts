import type { PluginHunk, PluginLead } from '@sentry/warden-plugin-api';

/**
 * Deterministic leads for the `security-review` skill.
 *
 * Each rule is a cheap syntactic check over added lines, in the style of
 * Bandit, Semgrep, and deepsec matchers. A match is a place worth reading,
 * not a finding: rules favor recall, and the skill's evidence bar decides
 * what is reported. Rules see only the hunk, so they cannot prove a guard is
 * missing; their messages say what to check instead.
 */

interface AddedLine {
  line: number;
  text: string;
}

interface Rule {
  id: string;
  languages: readonly string[];
  /** Message for a matching line, given the line and the added lines that start with it. */
  match(text: string, window: string, language: string): string | undefined;
}

const MAX_LEADS_PER_HUNK = 10;
/** Added lines joined after the matching line, so multi-line calls can be read whole. */
const WINDOW_LINES = 8;

const PY = ['python'] as const;
const JS = ['javascript', 'typescript'] as const;
const PY_JS = [...PY, ...JS] as const;

// Python prefixes (f, r, b, u) and JS template literals keep their interpolations.
const STRING_LITERAL = /(?<!\w)([fFrRbBuU]{0,2})(`(?:\\[\s\S]|[^`\\])*`|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')/g;

/** Replace string literal contents with `""`, keeping f-string and template interpolations. */
function codeOnly(text: string): string {
  return text.replace(STRING_LITERAL, (_match, prefix: string, literal: string) => {
    const interpolations = literal.startsWith('`')
      ? literal.match(/\$\{[^}]*\}/g)
      : /f/i.test(prefix)
        ? literal.match(/\{[^}]*\}/g)
        : null;
    return interpolations ? `${prefix}"" ${interpolations.join(' ')}` : `${prefix}""`;
  });
}

/** Text between the parenthesis at `open` and its match, or the rest of the text when unbalanced. */
function callArgs(text: string, open: number): string {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')' && --depth === 0) return text.slice(open + 1, i);
  }
  return text.slice(open + 1);
}

/** Arguments of the first call the pattern matches in `window`, with string contents removed. */
function matchedCallArgs(window: string, pattern: RegExp): string | undefined {
  const match = pattern.exec(window);
  if (!match) return undefined;
  const open = window.indexOf('(', match.index + match[0].length - 1);
  return open === -1 ? undefined : codeOnly(callArgs(window, open));
}

/** True when the first argument is a plain string literal with no interpolation or concatenation. */
function firstArgIsLiteral(args: string): boolean {
  return /^\s*(?:[rRbBuU]{0,2})""\s*(?:,|$)/.test(args);
}

const ID_KWARG = /(?:^|[\s(,])(?:id|pk|\w+_id|id__in|pk__in|\w+_id__in|\w+__id)\s*=\s*([^,)]+)/g;
// `id=obj.id` reloads an object the code already holds, which is not a new access path.
const RELOADED_ID = /^\s*[\w.]+\.(?:id|pk)\s*$/;
// A tenant condition is a keyword argument whose name scopes the query, such as
// `organization_id=` or `project__organization=`. Model names, positional
// arguments, and values like `id=project_id` do not count.
const SCOPE_KWARG = /(?:^|[\s(,])\w*(?:organization|project|team|user|owner|actor|member|installation|tenant|org)\w*\s*=(?!=)/i;
const ORM_LOOKUP = /\b([A-Z]\w*)\.objects\.(?:get|filter|exclude|get_or_create|update_or_create)\(|\bget_object_or_404\(/;
const AUTH_ONLY_PERMISSIONS = new Set(['IsAuthenticated', 'SentryIsAuthenticated', 'AllowAny']);
const SECRET_NAME = /^\w*(?:signature|digest|hmac|mac|token|secret)\w*$/i;
const NOT_SECRET_NAME = /type|kind|name|count|length|len$|_?id$|url|prefix|format|scope|status|header|version|expir|tokens$/i;
const COMPARE = /(\b\w+)\s*(?:===?|!==?)\s*(\b\w+|"")/g;
const SENSITIVE_NAME = /\b\w*(?:password|passwd|secret|token|api_?key|authorization|cookie|session_?id|email|ip_address|client_ip|remote_addr|query_string|access_key|private_key|credential)\w*\b/gi;
const NOT_SENSITIVE_NAME = /count|tokens|_type$|_?id$|length|limit|usage|enabled|verified|expir|_at$|is_|has_/i;
const RAW_REQUEST = /request\.(?:GET|POST|data|body|headers|META|COOKIES)\b|req\.(?:body|headers|query|cookies)\b/;
const REQUEST_INPUT = /request\.(?:GET|POST|data|query_params|FILES)\b|req\.(?:params|query|body)\b|searchParams\b/;

function argsMatching(window: string, call: RegExp, args: RegExp): boolean {
  const found = matchedCallArgs(window, call);
  return found !== undefined && args.test(found);
}

function sensitiveNames(code: string): string[] {
  return [...code.matchAll(SENSITIVE_NAME)].map((m) => m[0]).filter((name) => !NOT_SENSITIVE_NAME.test(name));
}

const RULES: Rule[] = [
  {
    id: 'orm-lookup-unscoped',
    languages: PY,
    match(text, window) {
      const match = ORM_LOOKUP.exec(text);
      if (!match) return undefined;
      const args = matchedCallArgs(window, ORM_LOOKUP);
      if (args === undefined) return undefined;
      const ids = [...args.matchAll(ID_KWARG)].map((m) => m[1] ?? '');
      if (!ids.some((value) => !RELOADED_ID.test(value))) return undefined;
      // A chained `.filter(organization=...)` on the same line scopes the query too.
      if (SCOPE_KWARG.test(args) || SCOPE_KWARG.test(codeOnly(text.slice(match.index)))) return undefined;
      const model = match[1] ?? 'Object';
      return `\`${model}\` is looked up by id with no organization, project, or user condition in the query; check how access to this object is enforced.`;
    },
  },
  {
    id: 'scope-map-write-read',
    languages: PY,
    match(text) {
      const match = /["'](POST|PUT|PATCH|DELETE)["']\s*:\s*[[(]([^\])]*)[\])]/.exec(text);
      const scopes = match?.[2]?.match(/["'][^"']+["']/g);
      if (!match || !scopes || !scopes.every((scope) => scope.includes(':read'))) return undefined;
      return `\`${match[1]}\` is granted to read-only scopes; check whether this method changes data.`;
    },
  },
  {
    id: 'permission-auth-only',
    languages: PY,
    match(text) {
      const match = /\bpermission_classes\s*=\s*[[(]([^\])]*)[\])]/.exec(text);
      if (!match) return undefined;
      const classes = (match[1] ?? '').split(',').map((name) => name.trim()).filter(Boolean);
      if (classes.length === 0) return 'Endpoint sets empty `permission_classes`; check it is meant to be public.';
      if (!classes.every((name) => AUTH_ONLY_PERMISSIONS.has(name.split('.').pop() ?? name))) return undefined;
      return '`permission_classes` only checks that the caller is signed in; check whether this endpoint needs an organization, project, or staff permission.';
    },
  },
  {
    id: 'fail-open-error-path',
    languages: PY_JS,
    match(text, window, language) {
      const failsOpen = language === 'python'
        ? /^\s*except\b[^:\n]*:\s*(?:#[^\n]*)?\s*return\s+True\b/.test(window)
        : /^[^\n]*\bcatch\s*(?:\([^)]*\))?\s*\{\s*(?:return\s+true\b|next\(\))/.test(window);
      if (!failsOpen) return undefined;
      return 'Error path returns success; check this is not an auth, signature, or permission check that fails open.';
    },
  },
  {
    id: 'timing-unsafe-compare',
    languages: PY_JS,
    match(text) {
      for (const [, left = '', right = ''] of codeOnly(text).matchAll(COMPARE)) {
        const secret = [left, right].find((name) => SECRET_NAME.test(name) && !NOT_SECRET_NAME.test(name));
        if (!secret) continue;
        const other = secret === left ? right : left;
        if (/^(?:None|null|undefined|True|False|true|false|0)$/.test(other)) continue;
        return `\`${secret}\` is compared with \`==\`; check whether this is a secret that needs a constant-time comparison.`;
      }
      return undefined;
    },
  },
  {
    id: 'verification-disabled',
    languages: PY_JS,
    match(text, window, language) {
      const disabled =
        /verify_signature["']?\s*[:=]\s*False|\bverify\s*=\s*False\b|\bignoreExpiration\s*:\s*true/.test(text) ||
        /algorithms\s*[=:]\s*\[\s*["']none["']/i.test(text);
      // jsonwebtoken's decode never verifies; PyJWT's decode needs pinned algorithms.
      const decode = /\bjwt\.decode\(/;
      const unverifiedDecode = decode.test(codeOnly(text)) && (language !== 'python' || !argsMatching(window, decode, /algorithms/));
      if (!disabled && !unverifiedDecode) return undefined;
      return 'Signature, token, or TLS verification may be skipped here; check nothing downstream trusts the unverified result.';
    },
  },
  {
    id: 'sensitive-data-sink',
    languages: PY_JS,
    match(text, window) {
      const sink = /\b(?:logger|logging|log|_log|console)\.(?:debug|info|warning|warn|error|exception|critical|log)\(|\banalytics\.record\(|\bmetrics\.(?:incr|timing|distribution|gauge)\(|\b(?:set_tag|set_data|set_attribute|set_context|set_extra|capture_message|setTag|setExtra|setContext|setAttribute)\(/;
      if (!sink.test(text)) return undefined;
      const args = matchedCallArgs(window, sink);
      if (args === undefined) return undefined;
      const names = sensitiveNames(args);
      if (names.length === 0 && !RAW_REQUEST.test(args)) return undefined;
      const what = names[0] ? `\`${names[0]}\`` : 'raw request data';
      return `${what} is sent to a log, metric, analytics, or telemetry sink; check whether it can carry credentials or personal data.`;
    },
  },
  {
    id: 'outbound-request',
    languages: PY_JS,
    match(text, window) {
      const call = /(?<![\w.])(?:requests|httpx|urllib3|aiohttp)\.(?:get|post|put|patch|delete|head)\(|(?<![\w.])urlopen\(|(?<![\w.])fetch\(|(?<![\w.])axios(?:\.(?:get|post|put|patch|delete))?\(/;
      if (!call.test(text)) return undefined;
      const args = matchedCallArgs(window, call);
      if (args === undefined || args.trim() === '' || firstArgIsLiteral(args)) return undefined;
      return 'Outbound request to a URL built at runtime; check whether a caller can choose the host.';
    },
  },
  {
    id: 'open-redirect',
    languages: PY_JS,
    match(text, window) {
      const call = /\b(?:HttpResponseRedirect|redirect|res\.redirect|NextResponse\.redirect|Response\.redirect)\(/;
      if (!call.test(text) || !argsMatching(window, call, REQUEST_INPUT)) return undefined;
      return 'Redirect target comes from the request; check it is limited to trusted paths or hosts.';
    },
  },
  {
    id: 'command-execution',
    languages: PY_JS,
    match(text) {
      const python = /\bshell\s*=\s*True\b|\bos\.(?:system|popen)\(|\bsubprocess\.\w+\(\s*(?:f["']|["'][^"']*["']\s*(?:%|\+|\.format))/;
      const js = /(?:(?<![\w.])|child_process\.)exec(?:Sync)?\(\s*(?:`[^`]*\$\{|[^)'"`]*\+)|\bspawn(?:Sync)?\([^)]*shell\s*:\s*true/;
      if (!python.test(text) && !js.test(text)) return undefined;
      return 'Command runs through a shell or with a built-up string; check whether any part of it comes from a caller.';
    },
  },
  {
    id: 'dynamic-code',
    languages: PY_JS,
    match(text, _window, language) {
      const dynamic = language === 'python' ? /(?<![\w.])(?:eval|exec)\(/ : /(?<![\w.])eval\(|\bnew Function\(/;
      if (!dynamic.test(codeOnly(text))) return undefined;
      return 'Code is evaluated at runtime; check whether any of it comes from a caller.';
    },
  },
  {
    id: 'unsafe-deserialization',
    languages: PY,
    match(text) {
      const unsafe = /\b(?:pickle|cPickle|dill|marshal)\.loads?\(|\byaml\.unsafe_load\(|\bjsonpickle\.decode\(|\byaml\.load\((?![^)]*Loader\s*=\s*(?:yaml\.)?C?SafeLoader)/;
      if (!unsafe.test(text)) return undefined;
      return 'Deserializer can run code from its input; check the data cannot come from a caller.';
    },
  },
  {
    id: 'raw-sql',
    languages: PY_JS,
    match(text) {
      const python = /\.objects\.raw\(|\.extra\(|\bRawSQL\(\s*f["']|\.execute\(\s*(?:f["']|["'][^"']*["']\s*(?:%|\.format|\+))/;
      const js = /\$(?:queryRawUnsafe|executeRawUnsafe)\(|\.query\(\s*`[^`]*\$\{|\b(?:sql|knex)\.raw\(/;
      if (!python.test(text) && !js.test(text)) return undefined;
      return 'SQL is built outside the query builder; check every interpolated value is a bound parameter.';
    },
  },
  {
    id: 'unsafe-html',
    languages: PY_JS,
    match(text) {
      const unsafe = /\bmark_safe\(|\bSafeString\(|\|\s*safe\b|dangerouslySetInnerHTML|\.(?:inner|outer)HTML\s*=|\binsertAdjacentHTML\(|\bdocument\.write\(|\bv-html\b/;
      if (!unsafe.test(text)) return undefined;
      return 'HTML escaping is bypassed; check whether the content can include caller-controlled text.';
    },
  },
  {
    id: 'unbounded-decompression',
    languages: [...PY_JS, 'rust'],
    match(text) {
      const python = /\b(?:zlib|gzip|bz2|lzma|brotli|zstd)\.decompress\((?![^)]*max_length)|\bGzipFile\(|\.decompress\((?![^)]*max_(?:length|output_size))[^)]*\)/;
      const js = /\bzlib\.(?:gunzip|inflate|inflateRaw|brotliDecompress|unzip)(?:Sync)?\((?![^)]*maxOutputLength)/;
      const rust = /\b(?:Gz|MultiGz|Zlib|Deflate|Zstd|Brotli|Lz4|Xz|Bz)Decoder::new\(|\bzstd::(?:stream::)?decode_all\(|\bbrotli::Decompressor::new\(/;
      if (/\.take\(/.test(text) || (!python.test(text) && !js.test(text) && !rust.test(text))) return undefined;
      return 'Data is decompressed; check the output size is capped before it is buffered or parsed.';
    },
  },
  {
    id: 'path-from-request',
    languages: PY_JS,
    match(text, window) {
      const call = /\b(?:os\.path\.join|open|send_file|FileResponse|Path|path\.(?:join|resolve)|fs\.\w+|readFile(?:Sync)?|createReadStream|sendFile)\(/;
      if (!call.test(text) || !argsMatching(window, call, REQUEST_INPUT)) return undefined;
      return 'Filesystem path uses request input; check it cannot escape the intended directory.';
    },
  },
];

/** Changed lines of a hunk with their new-side line numbers. */
function addedLines(hunk: PluginHunk): AddedLine[] {
  const added: AddedLine[] = [];
  let line = hunk.newStart;
  for (const raw of hunk.lines) {
    if (raw.startsWith('+')) added.push({ line: line++, text: raw.slice(1) });
    else if (raw.startsWith(' ')) line++;
  }
  return added;
}

/** Leads for one hunk, at most one per rule and line, capped per hunk. */
export function securityReviewLeads(hunk: PluginHunk): PluginLead[] {
  const rules = RULES.filter((rule) => rule.languages.includes(hunk.language));
  if (rules.length === 0) return [];

  const added = addedLines(hunk);
  const leads: PluginLead[] = [];
  for (let i = 0; i < added.length && leads.length < MAX_LEADS_PER_HUNK; i++) {
    const current = added[i];
    if (!current) continue;
    const window = added.slice(i, i + WINDOW_LINES).map((entry) => entry.text).join('\n');
    for (const rule of rules) {
      const message = rule.match(current.text, window, hunk.language);
      if (message) leads.push({ ruleId: rule.id, line: current.line, message });
      if (leads.length >= MAX_LEADS_PER_HUNK) break;
    }
  }
  return leads;
}
