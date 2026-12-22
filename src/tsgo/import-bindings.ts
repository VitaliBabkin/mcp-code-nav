/**
 * The top-level import bindings of one TypeScript or JavaScript file, read from its text. tsgo 7.1 dropped them
 * from `textDocument/documentSymbol`, and every tool that addresses or classifies a binding finds it in the
 * outline. The entries take the shape tsgo 7.0 gave them, so a server that still lists a binding and this read
 * agree on where its name is. `export { a }` and `export … from` are still listed by the server.
 */
import { assertHierarchical, type LspDocumentSymbol, VARIABLE_KIND } from "../clangd/outline.js";
import { isTypeScriptFile } from "./language.js";

interface Token {
  readonly kind: "word" | "string" | "punct" | "other";
  readonly text: string;
  readonly from: number;
  readonly to: number;
  readonly newlineBefore: boolean;
  /** How many braces are open around the token. */
  readonly depth: number;
  /** A `)` closing a statement head, or a `}` closing a block: what follows it starts an expression. */
  readonly beforeExpression: boolean;
}

const TRIVIA = /(?:\s|\/\/[^\n\r\u2028\u2029]*|\/\*[\s\S]*?(?:\*\/|$))+/y;
const WORD =
  /(?:[$_\p{ID_Start}]|\\u[\da-fA-F]{4}|\\u\{[\da-fA-F]+\})(?:[$\u200c\u200d\p{ID_Continue}]|\\u[\da-fA-F]{4}|\\u\{[\da-fA-F]+\})*/uy;
const ESCAPE = /\\u(?:([\da-fA-F]{4})|\{([\da-fA-F]+)\})/g;
const STRING = /"(?:\\[\s\S]|[^"\\\n\r])*"|'(?:\\[\s\S]|[^'\\\n\r])*'/y;
const REGEX = /\/(?:\\.|\[(?:\\.|[^\]\\\n\r])*\]|[^/\\[\n\r])+\/[a-z]*/y;
const NUMBER = /(?=\.?\d)(?:[\d.]+[eE][+-]\d|[\w.])+/y;
/** A tag or attribute name, and a quoted attribute value, which has no escapes and may span lines. */
const JSX_NAME = /[$_\p{ID_Start}][$\-.:\u200c\u200d\p{ID_Continue}]*/uy;
const JSX_STRING = /"[^"]*"|'[^']*'/y;
/** Element content up to a child, a `{…}`, or one of the two characters JSX does not allow in it. */
const JSX_TEXT = /[^{}<>]*/y;
/** From a backtick or the `}` closing a substitution, to the next backtick or `${`. */
const TEMPLATE = /[`}](?:\\[\s\S]|\$(?!\{)|[^`\\$])*(?:`|\$\{)?/y;

/** Words after which an expression starts: a `/` opens a regular expression, a `<` a JSX element. */
const BEFORE_EXPRESSION = new Set(
  "return typeof instanceof in of new delete void throw case default do else yield await".split(
    " ",
  ),
);

function matchAt(pattern: RegExp, text: string, at: number): string | undefined {
  pattern.lastIndex = at;
  return pattern.exec(text)?.[0];
}

/** Whether the token at `index` finishes a value, after which `/` divides and `<` compares. */
function endsValue(tokens: readonly Token[], index: number): boolean {
  const token = tokens[index];
  if (token === undefined) return false;
  const previous = tokens[index - 1];
  // A keyword spelled after a `.` is a property name, so a value.
  if (token.kind === "word") return previous?.text === "." || !BEFORE_EXPRESSION.has(token.text);
  // A template chunk ending in `${` opens a substitution.
  if (token.kind !== "punct") return !(token.kind === "other" && token.text.endsWith("${"));
  if (")]}".includes(token.text)) return !token.beforeExpression;
  // The postfix forms: `x!`, `i++`, `i--`.
  // After a `}` it is read as a negation: a block ends there far more often than an object is asserted.
  if (token.text === "!") {
    return !token.newlineBefore && previous?.text !== "}" && endsValue(tokens, index - 1);
  }
  const doubled = previous?.text === token.text && previous.to === token.from;
  return (token.text === "+" || token.text === "-") && doubled && endsValue(tokens, index - 2);
}

const HEADS = new Set(["if", "while", "for", "with"]);
/** What makes a head word before a `(` a property or private name. */
const MEMBER_PREFIX = new Set([".", "#"]);
/** The tokens after which a `{` opens a block. */
const BLOCK_BEFORE = new Set([";", "{", "}", ")", "else", "do", "try", "finally"]);

/** Whether a `(` after `tokens` opens the head of a statement, and not a call. */
function opensHead(tokens: readonly Token[]): boolean {
  const word = tokens.at(-1)?.text === "await" && tokens.at(-2)?.text === "for" ? 2 : 1;
  return (
    HEADS.has(tokens.at(-word)?.text ?? "") && !MEMBER_PREFIX.has(tokens.at(-word - 1)?.text ?? "")
  );
}

type Brace = "block" | "object";

/**
 * What a `{` after `tokens` opens. A class body and a `case` block read as objects, which only matters to a
 * `/` or `<` written right after them.
 */
function braceAfter(tokens: readonly Token[]): Brace {
  const last = tokens.at(-1)?.text;
  if (last === undefined || BLOCK_BEFORE.has(last)) return "block";
  return last === ">" && tokens.at(-2)?.text === "=" ? "block" : "object";
}

function skipTrivia(text: string, at: number): number {
  return at + (matchAt(TRIVIA, text, at)?.length ?? 0);
}

/** The offset past the `<…>` type arguments of a tag, opening at `at`. */
function typeArgumentsEnd(text: string, at: number): number | undefined {
  let open = 0;
  for (let index = at; index < text.length; index += 1) {
    if (text[index] === "<") open += 1;
    else if (text[index] === ">" && text[index - 1] !== "=") {
      open -= 1;
      if (open === 0) return index + 1;
    }
  }
  return undefined;
}

/**
 * Reads past JSX, whose text is not code. An element is skipped only when it is well formed to its closing tag,
 * so a `<` that opens a generic or a type assertion is left to be read as punctuation.
 */
class Jsx {
  /** Offsets already found not to open an element, so that no `<` is tried twice. */
  private readonly failed = new Set<number>();

  constructor(
    private readonly text: string,
    private readonly enabled: boolean,
  ) {}

  /** The offset past the element opening at `open`, or `undefined` where none is well formed. */
  elementEnd(open: number): number | undefined {
    if (!this.enabled || this.failed.has(open)) return undefined;
    const end = this.readElement(open);
    if (end === undefined) this.failed.add(open);
    return end;
  }

  private readElement(open: number): number | undefined {
    let at = skipTrivia(this.text, open + 1);
    const name = matchAt(JSX_NAME, this.text, at) ?? "";
    at = skipTrivia(this.text, at + name.length);
    if (name !== "" && this.text[at] === "<") {
      const after = typeArgumentsEnd(this.text, at);
      if (after === undefined) return undefined;
      at = skipTrivia(this.text, after);
    }
    while (this.text[at] !== ">") {
      // A fragment has no attributes.
      if (name === "") return undefined;
      if (this.text.startsWith("/>", at)) return at + 2;
      const after = this.attributeEnd(at);
      if (after === undefined) return undefined;
      at = skipTrivia(this.text, after);
    }
    return this.childrenEnd(at + 1, name);
  }

  /** The offset past `name`, `name=value` or `{...spread}`. */
  private attributeEnd(at: number): number | undefined {
    if (this.text[at] === "{") return this.expressionEnd(at);
    const name = matchAt(JSX_NAME, this.text, at);
    if (name === undefined) return undefined;
    const equals = skipTrivia(this.text, at + name.length);
    if (this.text[equals] !== "=") return equals;
    const value = skipTrivia(this.text, equals + 1);
    if (this.text[value] === "{") return this.expressionEnd(value);
    if (this.text[value] === "<") return this.elementEnd(value);
    const string = matchAt(JSX_STRING, this.text, value);
    return string === undefined ? undefined : value + string.length;
  }

  /** The offset past the `}` closing the expression container that opens at `open`. */
  private expressionEnd(open: number): number | undefined {
    return tokenize(this.text, this, open + 1).closedAt;
  }

  private childrenEnd(from: number, name: string): number | undefined {
    let at: number | undefined = from;
    while (at !== undefined) {
      at += matchAt(JSX_TEXT, this.text, at)?.length ?? 0;
      if (this.text[at] === "{") at = this.expressionEnd(at);
      else if (this.text[at] !== "<") return undefined;
      else if (this.text[skipTrivia(this.text, at + 1)] === "/") return this.closingEnd(at, name);
      else at = this.elementEnd(at);
    }
    return undefined;
  }

  private closingEnd(open: number, name: string): number | undefined {
    let at = skipTrivia(this.text, skipTrivia(this.text, open + 1) + 1);
    if ((matchAt(JSX_NAME, this.text, at) ?? "") !== name) return undefined;
    at = skipTrivia(this.text, at + name.length);
    return this.text[at] === ">" ? at + 1 : undefined;
  }
}

/**
 * The file as the few token kinds an import statement is made of; comments are dropped, and templates, regular
 * expressions, numbers and JSX elements are one opaque token, so nothing written inside them reads as code. A
 * quote that does not close on its own line is punctuation. With `from`, reads the inside of a brace and stops
 * at the `}` closing it, reporting the offset past it in `closedAt`.
 */
function tokenize(text: string, jsx: Jsx, from?: number): { tokens: Token[]; closedAt?: number } {
  const tokens: Token[] = [];
  /** One entry per open brace. */
  const braces: ("substitution" | Brace)[] = [];
  /** One entry per open parenthesis: `true` where it opens a statement head. */
  const parens: boolean[] = [];
  let at = from ?? 0;
  let newlineBefore = false;
  const push = (kind: Token["kind"], value: string, closesBlock = false): void => {
    const depth = braces.length;
    const beforeExpression = closesBlock || (value === ")" && parens.pop() === true);
    if (value === "(") parens.push(opensHead(tokens));
    tokens.push({
      kind,
      text: value,
      from: at,
      to: at + value.length,
      newlineBefore,
      depth,
      beforeExpression,
    });
    at += value.length;
    newlineBefore = false;
  };
  const template = (): void => {
    const chunk = matchAt(TEMPLATE, text, at) as string;
    push("other", chunk);
    if (chunk.length > 1 && chunk.endsWith("${")) braces.push("substitution");
  };
  const closeBrace = (): void => {
    const closed = braces.pop();
    if (closed === "substitution") template();
    else push("punct", "}", closed === "block");
  };
  const punct = (char: string): void => {
    const brace = char === "{" ? braceAfter(tokens) : undefined;
    push("punct", char);
    if (brace !== undefined) braces.push(brace);
  };
  while (at < text.length) {
    const trivia = matchAt(TRIVIA, text, at);
    if (trivia !== undefined) {
      newlineBefore ||= /[\n\r\u2028\u2029]/.test(trivia);
      at += trivia.length;
      continue;
    }
    const char = text[at] as string;
    const word = matchAt(WORD, text, at);
    const string = matchAt(STRING, text, at);
    const expression = (char === "/" || char === "<") && !endsValue(tokens, tokens.length - 1);
    // `</tag>` of an unrecognised element is the one `<` `/` pair nobody writes a space-free regex as.
    const regex =
      expression && char === "/" && text[at - 1] !== "<" ? matchAt(REGEX, text, at) : undefined;
    const elementEnd = expression && char === "<" ? jsx.elementEnd(at) : undefined;
    const opaque = regex ?? matchAt(NUMBER, text, at);
    if (word !== undefined) push("word", word);
    else if (string !== undefined) push("string", string);
    else if (elementEnd !== undefined) push("other", text.slice(at, elementEnd));
    else if (opaque !== undefined) push("other", opaque);
    else if (char === "`") template();
    else if (char === "}" && from !== undefined && braces.length === 0) {
      return { tokens, closedAt: at + 1 };
    } else if (char === "}") closeBrace();
    else punct(char);
  }
  return { tokens };
}

/** One binding as token indexes: the span tsgo gives the entry, and the local name inside it. */
interface Binding {
  readonly first: number;
  readonly last: number;
  readonly name: number;
}

/** The reader of one `import` statement's tokens; every method answers empty where the grammar does not hold. */
class Statement {
  constructor(private readonly tokens: readonly Token[]) {}

  private is(index: number, text: string): boolean {
    return this.tokens[index]?.text === text;
  }

  private isWord(index: number): boolean {
    return this.tokens[index]?.kind === "word";
  }

  /** `type` and `defer` are modifiers only where a clause follows them; otherwise they are the default name. */
  private clauseStart(index: number): number {
    if (!this.is(index, "type") && !this.is(index, "defer")) return index;
    const next = index + 1;
    if (this.is(next, "{") || this.is(next, "*")) return next;
    const isName = this.isWord(next) && (!this.is(next, "from") || this.is(next + 1, "from"));
    return isName ? next : index;
  }

  /** `name = require("x")` or `name = A.b.c`: one binding whose span is the whole statement. */
  private importEquals(keyword: number, name: number): Binding {
    let last = name + 2;
    if (this.is(last, "require") && this.is(last + 1, "(")) last += 3;
    else while (this.is(last + 1, ".")) last += 2;
    if (this.is(last + 1, ";")) last += 1;
    const first = this.is(keyword - 1, "export") ? keyword - 1 : keyword;
    return { first, last: Math.min(last, this.tokens.length - 1), name };
  }

  /** The specifiers of `{ … }`, each bound under its last token, and the index after the closing brace. */
  private named(open: number): { bindings: Binding[]; after: number } | undefined {
    const bindings: Binding[] = [];
    let first = open + 1;
    for (let index = first; index < this.tokens.length; index += 1) {
      const closes = this.is(index, "}");
      if (!closes && !this.is(index, ",")) {
        const token = this.tokens[index] as Token;
        if (token.kind !== "word" && token.kind !== "string") return undefined;
        continue;
      }
      if (index > first) {
        if (!this.isWord(index - 1)) return undefined;
        bindings.push({ first, last: index - 1, name: index - 1 });
      }
      if (closes) return { bindings, after: index + 1 };
      first = index + 1;
    }
    return undefined;
  }

  bindings(keyword: number): Binding[] {
    let at = this.clauseStart(keyword + 1);
    const found: Binding[] = [];
    if (this.isWord(at)) {
      if (this.is(at + 1, "=")) return [this.importEquals(keyword, at)];
      found.push({ first: at, last: at, name: at });
      at += this.is(at + 1, ",") ? 2 : 1;
    }
    if (this.is(at, "*") && this.is(at + 1, "as") && this.isWord(at + 2)) {
      found.push({ first: at, last: at + 2, name: at + 2 });
      at += 3;
    } else if (this.is(at, "{")) {
      const list = this.named(at);
      if (list === undefined) return [];
      found.push(...list.bindings);
      at = list.after;
    }
    return this.is(at, "from") && this.tokens[at + 1]?.kind === "string" ? found : [];
  }
}

function startsStatement(tokens: readonly Token[], index: number): boolean {
  const token = tokens[index] as Token;
  if (token.depth !== 0 || token.text !== "import") return false;
  const previous = tokens[index - 1];
  if (previous === undefined) return true;
  if (previous.text === ".") return false;
  return token.newlineBefore || [";", "}", "export"].includes(previous.text);
}

/** The 0-based line and UTF-16 column of an offset, which is how LSP spells a position. */
function positionReader(text: string): (offset: number) => { line: number; character: number } {
  const starts = [0];
  for (const match of text.matchAll(/\r\n|\r|\n/g)) starts.push(match.index + match[0].length);
  return (offset) => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if ((starts[middle] as number) <= offset) low = middle;
      else high = middle - 1;
    }
    return { line: low, character: offset - (starts[low] as number) };
  };
}

/** The name an identifier spells, its `\u` escapes read. */
const cooked = (name: string): string =>
  name.replace(ESCAPE, (escape, four: string | undefined, braced: string | undefined) => {
    const code = Number.parseInt(four ?? (braced as string), 16);
    return code > 0x10ffff ? escape : String.fromCodePoint(code);
  });

/** `file` decides whether `<` may open JSX: in a `.ts` file it is a type assertion or a generic. */
export function importBindings(text: string, file = ""): LspDocumentSymbol[] {
  // No statement without the keyword, so such a file is not worth tokenizing.
  if (!text.includes("import")) return [];
  const { tokens } = tokenize(text, new Jsx(text, !isTypeScriptFile(file)));
  const statement = new Statement(tokens);
  const position = positionReader(text);
  const span = (first: number, last: number) => ({
    start: position((tokens[first] as Token).from),
    end: position((tokens[last] as Token).to),
  });
  return tokens.flatMap((_, index) => {
    if (!startsStatement(tokens, index)) return [];
    return statement.bindings(index).map(({ first, last, name }) => ({
      name: cooked((tokens[name] as Token).text),
      kind: VARIABLE_KIND,
      range: span(first, last),
      selectionRange: span(name, name),
    }));
  });
}

const nameStart = (entry: LspDocumentSymbol): string => {
  const at = entry.selectionRange?.start ?? entry.range.start;
  return `${String(at.line)}:${String(at.character)}`;
};

/** `symbols` with every import binding of `text` the server did not list, in source order. */
export function withImportBindings(
  text: string,
  symbols: readonly LspDocumentSymbol[],
  file?: string,
): LspDocumentSymbol[] {
  symbols.forEach(assertHierarchical);
  const listed = new Set(symbols.map(nameStart));
  const missing = importBindings(text, file).filter((binding) => !listed.has(nameStart(binding)));
  if (missing.length === 0) return [...symbols];
  return [...symbols, ...missing].sort(
    (left, right) =>
      left.range.start.line - right.range.start.line ||
      (left.range.start.character ?? 0) - (right.range.start.character ?? 0),
  );
}
