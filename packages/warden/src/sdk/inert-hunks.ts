import { extname } from 'node:path';
import type { DiffHunk } from '../diff/index.js';

/**
 * Deterministic pre-pass for the built-in `code-review` skill.
 *
 * code-review reports behavior bugs only, and excludes comments and formatting.
 * A hunk whose code tokens are the same before and after the change, once
 * comments and insignificant whitespace are dropped, cannot change behavior,
 * so it skips the model. Both versions of the file are lexed in full, so a
 * hunk that starts inside a string or block comment is read correctly.
 * Anything the lexer is unsure of keeps the hunk: a false skip is a silent
 * miss, a false keep costs one model call.
 */

interface Token {
  text: string;
  line: number;
  endLine: number;
  /** Set on directive comments, which can act on the line that follows them. */
  directive?: boolean;
}

type Lexer = (source: string) => Token[] | null;

/**
 * Comments that tools act on: type checker and linter directives, encoding
 * declarations, bundler hints, shebangs. They count as code.
 */
const DIRECTIVE_COMMENT =
  /@ts-|@jsx|__PURE__|__NO_SIDE_EFFECTS__|<reference|eslint|prettier|istanbul|c8\s|biome-|deno-|webpack|@vite|@flow|noqa|type:|pyright|mypy|pylint|ruff|fmt:|isort|pragma|coding[:=]|^!/i;

const WORD_CHAR = /[A-Za-z0-9_$\u0080-\uffff]/;
const WHITESPACE = /[ \t\r\n\f\v]/;
/** Never part of a multi-character operator, so they stay single tokens. */
const BRACKET = /[()[\]{};,]/;

/**
 * Scanner state shared by the per-language lexers. Positions only move
 * forward; `line` tracks the 1-indexed line of `pos`.
 */
class Scanner {
  pos = 0;
  line = 1;
  readonly tokens: Token[] = [];
  /** Last token that is not a directive comment. */
  lastCode: Token | undefined;

  constructor(readonly src: string) {}

  get done(): boolean {
    return this.pos >= this.src.length;
  }

  peek(): string {
    return this.src[this.pos] ?? '';
  }

  startsWith(text: string): boolean {
    return this.src.startsWith(text, this.pos);
  }

  /** Advance one character, tracking newlines. */
  next(): string {
    const char = this.src[this.pos++] ?? '';
    if (char === '\n') this.line++;
    return char;
  }

  /** Advance past `text`, which must be next in the source and hold no newline. */
  skip(text: string): void {
    this.pos += text.length;
  }

  /** Record `src[start, pos)` as a token that began on `startLine`. */
  emit(start: number, startLine: number, code = true): void {
    const token: Token = { text: this.src.slice(start, this.pos), line: startLine, endLine: this.line };
    if (!code) token.directive = true;
    this.tokens.push(token);
    if (code) this.lastCode = token;
  }

  /** Consume a comment ending at the next newline or at `end`. Returns false when a block comment never closes. */
  comment(start: number, end?: string): boolean {
    const startLine = this.line;
    if (end) {
      const close = this.src.indexOf(end, this.pos);
      if (close === -1) return false;
      while (this.pos < close + end.length) this.next();
    } else {
      while (!this.done && this.peek() !== '\n') this.next();
    }
    const body = this.src.slice(start, this.pos).replace(/^(?:\/\/|\/\*|#)/, '');
    if (DIRECTIVE_COMMENT.test(body)) this.emit(start, startLine, false);
    return true;
  }

  /**
   * Consume a quoted string whose opening quote was already read. Backslash
   * escapes the next character. Returns false when the string never closes,
   * or reaches a raw newline and `multiline` is false.
   */
  quoted(quote: string, multiline: boolean): boolean {
    while (!this.done) {
      if (this.startsWith(quote)) {
        this.skip(quote);
        return true;
      }
      const char = this.next();
      if (char === '\\') {
        this.next();
      } else if (char === '\n' && !multiline) {
        return false;
      }
    }
    return false;
  }

  /** Consume a word or an operator run, where `operatorChar` decides which characters extend the run. */
  word(operatorChar: (char: string) => boolean = isOperatorChar): void {
    const start = this.pos;
    const startLine = this.line;
    const first = this.next();
    if (WORD_CHAR.test(first)) {
      while (!this.done && WORD_CHAR.test(this.peek())) this.next();
    } else if (!BRACKET.test(first)) {
      while (!this.done && operatorChar(this.peek())) this.next();
    }
    this.emit(start, startLine);
  }
}

function isOperatorChar(char: string): boolean {
  return char !== '' && !WORD_CHAR.test(char) && !WHITESPACE.test(char) && !BRACKET.test(char) && !/['"`\\#/]/.test(char);
}

/** Words after which `/` starts a regular expression rather than a division. */
const REGEX_KEYWORDS = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void',
  'throw', 'case', 'do', 'else', 'yield', 'await',
]);

function regexAllowed(previous: Token | undefined): boolean {
  if (!previous) return true;
  const last = previous.text[previous.text.length - 1] ?? '';
  if (WORD_CHAR.test(last)) return REGEX_KEYWORDS.has(previous.text);
  return !/[)\]}'"`]/.test(last);
}

/**
 * After `)` or `}`, a `/` can be division (`(a) / b`) or start a regex
 * statement (`if (ok) /re/.test(s)`), and only a parser can tell. The same
 * holds after any token on an earlier line, because automatic semicolon
 * insertion can end the statement there (`break outer` then `/re/.test(s)`).
 * The lexer reads division. True when reading the same text as a regex
 * literal would cover characters that division reading drops or misreads:
 * whitespace, quotes, backslashes, or a `/` that could open a comment.
 */
function ambiguousRegex(src: string, slash: number, line: number, previous: Token | undefined): boolean {
  if (!previous || regexAllowed(previous)) return false;
  if (previous.endLine === line && !/[)}]$/.test(previous.text)) return false;
  let inClass = false;
  for (let i = slash + 1; i < src.length; i++) {
    const char = src[i];
    if (char === '\n') return false;
    if (char === '\\') return true;
    if (char === '[') inClass = true;
    else if (char === ']') inClass = false;
    else if (char === '/' && !inClass) return /[\s'"`/]/.test(src.slice(slash + 1, i));
  }
  return false;
}

/** Consume a regex literal whose opening `/` was already read. */
function regexBody(s: Scanner): boolean {
  let inClass = false;
  while (!s.done) {
    const char = s.next();
    if (char === '\n') return false;
    if (char === '\\') s.next();
    else if (char === '[') inClass = true;
    else if (char === ']') inClass = false;
    else if (char === '/' && !inClass) {
      while (!s.done && WORD_CHAR.test(s.peek())) s.next();
      return true;
    }
  }
  return false;
}

/** TypeScript without JSX. Template literals nest through `${...}`. */
const lexTypeScript: Lexer = (source) => {
  const s = new Scanner(source);
  // One entry per open `${`: the count of unclosed `{` inside it.
  const templates: number[] = [];

  const templateChunk = (start: number, startLine: number): boolean => {
    while (!s.done) {
      const char = s.next();
      if (char === '\\') {
        s.next();
      } else if (char === '`') {
        s.emit(start, startLine);
        return true;
      } else if (char === '$' && s.peek() === '{') {
        s.next();
        s.emit(start, startLine);
        templates.push(0);
        return true;
      }
    }
    return false;
  };

  while (!s.done) {
    const char = s.peek();
    const start = s.pos;
    const startLine = s.line;
    if (WHITESPACE.test(char)) {
      s.next();
    } else if (s.startsWith('//')) {
      s.comment(start);
    } else if (s.startsWith('/*')) {
      if (!s.comment(start, '*/')) return null;
    } else if (char === '"' || char === "'") {
      s.next();
      if (!s.quoted(char, false)) return null;
      s.emit(start, startLine);
    } else if (char === '`') {
      s.next();
      if (!templateChunk(start, startLine)) return null;
    } else if (char === '}' && templates.length > 0 && templates[templates.length - 1] === 0) {
      templates.pop();
      s.next();
      if (!templateChunk(start, startLine)) return null;
    } else if (char === '/' && ambiguousRegex(source, s.pos, startLine, s.lastCode)) {
      return null;
    } else if (char === '/' && regexAllowed(s.lastCode)) {
      s.next();
      if (!regexBody(s)) return null;
      s.emit(start, startLine);
    } else if (char === '\\') {
      // Outside strings and regexes a backslash means the lexer lost track.
      return null;
    } else {
      const depth = templates.length - 1;
      if (depth >= 0 && char === '{') templates[depth] = (templates[depth] ?? 0) + 1;
      else if (depth >= 0 && char === '}') templates[depth] = (templates[depth] ?? 0) - 1;
      s.word();
    }
  }
  return templates.length === 0 ? s.tokens : null;
};

/** In Python `/` never opens a comment or regex, so `//` and `//=` are single operators. */
function isPythonOperatorChar(char: string): boolean {
  return char === '/' || isOperatorChar(char);
}

const PY_STRING_START = /^(?:[rRbBuUfFtT]{1,2})?("""|'''|"|')/;

/**
 * Consume a Python f-string or t-string body. Replacement fields may hold
 * nested strings with any quote (PEP 701), which must not end the outer one.
 */
function pythonFormatBody(s: Scanner, quote: string): boolean {
  let depth = 0;
  while (!s.done) {
    if (depth === 0 && s.startsWith(quote)) {
      s.skip(quote);
      return true;
    }
    const char = s.next();
    if (char === '\\') {
      s.next();
    } else if (char === '{') {
      if (depth === 0 && s.peek() === '{') s.next();
      else depth++;
    } else if (char === '}' && depth > 0) {
      depth--;
    } else if (depth > 0 && (char === '"' || char === "'")) {
      const nested = s.startsWith(char.repeat(2)) ? char.repeat(3) : char;
      s.skip(nested.slice(1));
      if (!s.quoted(nested, nested.length === 3)) return false;
    } else if (char === '\n' && depth === 0 && quote.length === 1) {
      return false;
    }
  }
  return false;
}

const lexPython: Lexer = (source) => {
  const s = new Scanner(source);
  while (!s.done) {
    const char = s.peek();
    const start = s.pos;
    const startLine = s.line;
    const stringStart = WORD_CHAR.test(char) || char === '"' || char === "'"
      ? PY_STRING_START.exec(source.slice(s.pos, s.pos + 5))
      : null;
    if (WHITESPACE.test(char)) {
      s.next();
    } else if (char === '#') {
      s.comment(start);
    } else if (stringStart) {
      const [opening, quote = ''] = stringStart;
      const prefix = opening.slice(0, -quote.length);
      s.skip(opening);
      const closed = /[fFtT]/.test(prefix)
        ? pythonFormatBody(s, quote)
        : s.quoted(quote, quote.length === 3);
      if (!closed) return null;
      s.emit(start, startLine);
    } else {
      s.word(isPythonOperatorChar);
    }
  }
  return s.tokens;
};

/**
 * Lexers by extension. JSX files are left out: JSX text is neither code nor a
 * string, and a URL in it would read as a `//` comment. Plain `.js` can hold
 * JSX too. Each lexer's comments match its language's own tokenizer (the
 * TypeScript scanner, CPython's `tokenize`) on real codebases.
 */
const LEXERS: Record<string, { lex: Lexer; indentation: boolean }> = {
  '.ts': { lex: lexTypeScript, indentation: false },
  '.mts': { lex: lexTypeScript, indentation: false },
  '.cts': { lex: lexTypeScript, indentation: false },
  '.py': { lex: lexPython, indentation: true },
  '.pyi': { lex: lexPython, indentation: true },
};

/**
 * Insert a marker token before the first token on each line. Line breaks can
 * end statements (ASI, Python), and Python indentation is syntax, so both stay
 * part of the comparison. After a directive comment or a Python `\`
 * continuation the marker holds the exact line distance, since both act on the
 * physical line that follows them.
 */
function withLineMarkers(tokens: Token[], lines: string[], indentation: boolean): Token[] {
  const result: Token[] = [];
  let previous: Token | undefined;
  // A directive followed by code on its line, such as
  // `/* eslint-disable-next-line */ foo();`, still acts on the next line.
  let directiveEndLine: number | undefined;
  for (const token of tokens) {
    if (token.line !== previous?.endLine) {
      const indent = indentation ? (/^[ \t]*/.exec(lines[token.line - 1] ?? '')?.[0] ?? '') : '';
      const exact = previous && (directiveEndLine === previous.endLine || previous.text === '\\');
      const breaks = previous && exact ? token.line - previous.endLine : 1;
      result.push({ text: `${'\n'.repeat(breaks)}${indent}`, line: token.line, endLine: token.line });
    }
    result.push(token);
    if (token.directive) directiveEndLine = token.endLine;
    previous = token;
  }
  return result;
}

/**
 * Rebuild the old file from the new file and every hunk of its patch.
 * Returns null when the hunks do not line up with the new file, such as when
 * the checkout is not the patch's new side.
 */
function reconstructOldLines(newLines: string[], hunks: DiffHunk[]): string[] | null {
  const oldLines: string[] = [];
  let cursor = 1;
  for (const hunk of hunks) {
    const start = hunk.newCount === 0 ? hunk.newStart + 1 : hunk.newStart;
    if (start < cursor) return null;
    while (cursor < start) oldLines.push(newLines[cursor++ - 1] ?? '');
    let oldSeen = 0;
    let newSeen = 0;
    for (const line of hunk.lines) {
      if (oldSeen >= hunk.oldCount && newSeen >= hunk.newCount) break;
      const marker = line[0] ?? ' ';
      const text = line.slice(1);
      if (marker === '-') {
        oldLines.push(text);
        oldSeen++;
        continue;
      }
      if (newLines[cursor - 1] !== text) return null;
      cursor++;
      newSeen++;
      if (marker !== '+') {
        oldLines.push(text);
        oldSeen++;
      }
    }
    if (oldSeen !== hunk.oldCount || newSeen !== hunk.newCount) return null;
  }
  while (cursor <= newLines.length) oldLines.push(newLines[cursor++ - 1] ?? '');
  return oldLines;
}

function tokenTextsInRange(tokens: Token[], start: number, end: number): string[] {
  if (start > end) return [];
  return tokens.filter((token) => token.endLine >= start && token.line <= end).map((token) => token.text);
}

function sameTexts(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((text, i) => text === b[i]);
}

/** First and last line of a side's hunk range, and the line its following gap starts on. */
function sideRange(start: number, count: number): { first: number; last: number; next: number } {
  // A zero count means the change sits right after line `start`.
  return count === 0
    ? { first: start + 1, last: start, next: start + 1 }
    : { first: start, last: start + count - 1, next: start + count };
}

/**
 * True when the lines between hunks lex the same in both versions. A pair of
 * hunks that swap `//` for `/*` and back can turn the code between them into a
 * comment while each hunk alone still looks inert.
 */
function unchangedRegionsMatch(
  oldTokens: Token[],
  newTokens: Token[],
  hunks: DiffHunk[],
  oldLength: number,
  newLength: number
): boolean {
  let oldNext = 1;
  let newNext = 1;
  for (const hunk of hunks) {
    const oldSide = sideRange(hunk.oldStart, hunk.oldCount);
    const newSide = sideRange(hunk.newStart, hunk.newCount);
    const before = tokenTextsInRange(oldTokens, oldNext, oldSide.first - 1);
    const after = tokenTextsInRange(newTokens, newNext, newSide.first - 1);
    if (!sameTexts(before, after)) return false;
    oldNext = oldSide.next;
    newNext = newSide.next;
  }
  return sameTexts(
    tokenTextsInRange(oldTokens, oldNext, oldLength),
    tokenTextsInRange(newTokens, newNext, newLength)
  );
}

function lexLines(lines: string[], language: { lex: Lexer; indentation: boolean }): Token[] | null {
  const tokens = language.lex(lines.join('\n'));
  return tokens ? withLineMarkers(tokens, lines, language.indentation) : null;
}

/**
 * Return the indexes of `hunks` that change only comments or insignificant
 * whitespace. `hunks` must be every hunk of the file's patch, in patch order,
 * and `newLines` the full new-side file. Unsupported languages, unreadable
 * files, and anything the lexer cannot follow return no indexes.
 */
export function findInertHunks(filename: string, newLines: string[], hunks: DiffHunk[]): Set<number> {
  const inert = new Set<number>();
  const language = LEXERS[extname(filename).toLowerCase()];
  if (!language || hunks.length === 0) return inert;

  const oldLines = reconstructOldLines(newLines, hunks);
  if (!oldLines) return inert;
  const oldTokens = lexLines(oldLines, language);
  const newTokens = lexLines(newLines, language);
  if (!oldTokens || !newTokens) return inert;
  if (!unchangedRegionsMatch(oldTokens, newTokens, hunks, oldLines.length, newLines.length)) return inert;

  hunks.forEach((hunk, index) => {
    const oldSide = sideRange(hunk.oldStart, hunk.oldCount);
    const newSide = sideRange(hunk.newStart, hunk.newCount);
    const before = tokenTextsInRange(oldTokens, oldSide.first, oldSide.last);
    const after = tokenTextsInRange(newTokens, newSide.first, newSide.last);
    if (sameTexts(before, after)) inert.add(index);
  });
  return inert;
}
