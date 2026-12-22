import { describe, expect, it } from "vitest";
import { type LspDocumentSymbol, VARIABLE_KIND } from "../../src/clangd/outline.js";
import { importBindings, withImportBindings } from "../../src/tsgo/import-bindings.js";

/** `name startLine:startChar-endLine:endChar @nameChar`, the parts of an entry the tools read. */
function spelled(entry: LspDocumentSymbol): string {
  const { start, end } = entry.range;
  return (
    `${entry.name} ${String(start.line)}:${String(start.character)}-` +
    `${String(end.line)}:${String(end.character)} @${String(entry.selectionRange?.start.character)}`
  );
}

const bound = (text: string): string[] => importBindings(text).map(spelled);
const names = (text: string, file?: string): string[] =>
  importBindings(text, file).map((entry) => entry.name);

describe("importBindings", () => {
  it("gives each form the ranges tsgo 7.0 gave it", () => {
    const text = [
      'import def, { a as b } from "./t.js";',
      'import type { a as ty } from "./t.js";',
      'import { type a as inl, a } from "./t.js";',
      'import eq = require("./t.js");',
      "import T = eq.a;",
      "export import U = eq.a;",
      'export * as star from "./t.js";',
      "import {",
      "  a as multi,",
      '} from "./t.js";',
      'import def2, * as ns from "./t.js";',
      'import { "a" as strNamed } from "./t.js";',
    ].join("\n");

    expect(bound(text)).toEqual([
      "def 0:7-0:10 @7",
      "b 0:14-0:20 @19",
      "ty 1:14-1:21 @19",
      "inl 2:9-2:22 @19",
      "a 2:24-2:25 @24",
      "eq 3:0-3:30 @7",
      "T 4:0-4:16 @7",
      "U 5:0-5:23 @14",
      "multi 8:2-8:12 @7",
      "def2 10:7-10:11 @7",
      "ns 10:13-10:20 @18",
      "strNamed 11:9-11:24 @16",
    ]);
  });

  it("counts CRLF lines as one break each", () => {
    expect(bound('// a\r\nimport x from "y";\r\n')).toEqual(["x 1:7-1:8 @7"]);
  });

  it.each([
    ['import type from "./t.js";', ["type"]],
    ['import type, { a } from "./t.js";', ["type", "a"]],
    ['import type * as ns from "./t.js";', ["ns"]],
    ['import type X from "./t.js";', ["X"]],
    ['import type X = require("./t.js");', ["X"]],
    ['import from from "./t.js";', ["from"]],
    ['import { type } from "./t.js";', ["type"]],
    ['import { type as as x } from "./t.js";', ["x"]],
    ['import defer * as later from "./t.js";', ["later"]],
    ['import data from "./d.json" with { type: "json" };', ["data"]],
  ])("reads the names of %s", (text, expected) => {
    expect(names(text)).toEqual(expected);
  });

  it.each([
    'import "./side-effect.js";',
    'const m = await import("./t.js");',
    "const here = import.meta.url;",
    'loader.import { a } from "./t.js";',
    '// import a from "./t.js";',
    '/* import a from "./t.js"; */',
    'const s = `\nimport a from "./t.js";\n`;',
    'const s = `${f(`}`)}\nimport a from "./t.js";`;',
    "const s = \"import a from './t.js'\";",
    'const half = 10 / 2 /*\nimport ghost from "g";\n*/',
    'const half = .5 / 2 /*\nimport ghost from "g";\n*/',
    'const half = 1e+3 / 2 /*\nimport ghost from "g";\n*/',
    'const half = total! / 2 /*\nimport ghost from "g";\n*/',
    'const half = i++ / 2 /*\nimport ghost from "g";\n*/',
    'const half = x.in / 2 /*\nimport ghost from "g";\n*/',
    'export const E = () => (\n<pre>\nimport a from "x";\n</pre>\n);',
    'export default <>\n<b title=">">t</b>\nimport a from "x";\n</>;',
    'const v = <List<string> {...rest} on={() => <i/>}>\nimport a from "x";\n</List>;',
    'const v = <ul>{items.map((i) => <li key={i}>\nimport a from "x";\n</li>)}</ul>;',
    'declare module "v" {\n  import inner from "./t.js";\n}',
    "namespace N {\n  import X = eq.a;\n}",
    'if (x) <p>\nimport b from "y"\n</p>;',
  ])("finds no top-level binding in %j", (text) => {
    expect(names(text)).toEqual([]);
  });

  it.each([
    "const quote = /[\"'`{]/g;",
    "const half = total / 2; // it's `fine",
    "function f(): boolean {\n  return /\\}`/.test(x);\n}",
    "const view = <p>don't {name}</p>;",
    "const view = <ul><li>{a}</li><br /></ul>;",
    "const s = `a ${b({ c: `}` })} d`;",
    "const s = ms / 1000; // see `x",
    "const view = <p>don't {name} can't</p>;",
    "const view = <a>http://x.test/{id}</a>;",
    "const view = <code>src/*.ts</code>;",
    "const view = <p>a ` tick</p>;",
    "const id = <T,>(x: T) => x;",
    "const id = <T extends object>(x: T) => x;",
    "const el = <HTMLElement>document.body;",
    "const less = a < b && c > d;",
  ])("still reads an import written after %j", (before) => {
    expect(names(`${before}\nimport after from "./t.js";`)).toEqual(["after"]);
  });
});

describe("withImportBindings", () => {
  const entry = (name: string, line: number, character: number): LspDocumentSymbol => ({
    name,
    kind: VARIABLE_KIND,
    range: {
      start: { line, character },
      end: { line, character: character + name.length },
    },
    selectionRange: {
      start: { line, character },
      end: { line, character: character + name.length },
    },
  });
  const text = 'import a from "./t.js";\nexport const z = a;\n';

  it("adds the bindings a server left out, in source order", () => {
    const outline = withImportBindings(text, [entry("z", 1, 13)]);

    expect(outline.map((one) => one.name)).toEqual(["a", "z"]);
  });

  it("leaves an outline that already lists them as the server wrote it", () => {
    const listed = [entry("a", 0, 7), entry("z", 1, 13)];

    expect(withImportBindings(text, listed)).toEqual(listed);
  });
});

describe("importBindings on text that could hide an import", () => {
  it.each([
    ["a regex after a statement head", 'if (x) /{/.test(y);\nimport a from "./t.js";'],
    ["a regex after for await", 'for await (const v of w) /{/.test(v);\nimport a from "./t.js";'],
    ["a U+2028 ending a line comment", '// note\u2028import a from "./t.js";'],
    ["a negated regex after a block", 'if (x) {} !/`/.test(y);\nimport a from "./t.js";'],
    ["a U+2028 after a statement with no semicolon", 'const c = d\u2028import a from "./t.js";'],
    ["a regex right after a block", 'function f() {} /`/.test(y);\nimport a from "./t.js";'],
    ["a regex after an else block", 'if (x) {} else {}\n/{/.test(y);\nimport a from "./t.js";'],
  ])("reads past %s", (_what, text) => {
    expect(names(text)).toEqual(["a"]);
  });

  it.each([
    ["a call named like a statement head", 'o.if(x) / 2; const s = "/";\nimport a from "./t.js";'],
    ["an object literal", 'const r = {} / 2; const s = "/";\nimport a from "./t.js";'],
    [
      "a private method named like a head",
      'this.#if(x) / 2; const s = "/";\nimport a from "./t.js";',
    ],
  ])("still divides after %s", (_what, text) => {
    expect(names(text)).toEqual(["a"]);
  });

  it("keeps an escape that names no character as written", () => {
    expect(names('import { \\u{110000} } from "./t.js";')).toEqual(["\\u{110000}"]);
  });

  it("reads an escaped name in braces as the name it spells", () => {
    expect(names('import { \\u0061b, c as \\u{64} } from "./t.js";')).toEqual(["ab", "d"]);
  });

  it("reads a type assertion in a .ts file as no JSX", () => {
    const text = 'const n = <number>x;\nimport a from "./t.js";\nconst s = "</number>";';

    expect(names(text, "/w/a.ts")).toEqual(["a"]);
  });

  it("rejects a flat answer by name", () => {
    const flat = [
      { name: "z", kind: VARIABLE_KIND, location: {} },
    ] as unknown as LspDocumentSymbol[];

    expect(() => withImportBindings('import a from "./t.js";', flat)).toThrow(
      /flat SymbolInformation/,
    );
  });
});
