import { describe, expect, it } from "vitest";
import { type LspDocumentSymbol, VARIABLE_KIND } from "../../src/clangd/outline.js";
import { tsgoConfig } from "../../src/lsp/server-config.js";
import { sym } from "../helpers/fake-clangd.js";
import { fakeServer, sessionOver } from "../helpers/fake-lsp.js";

const TSGO = tsgoConfig({ executable: "tsc", version: "7.1.0", source: "global" });
const CONFIG = { ...TSGO, moduleSnapshot: () => new Map<string, string>() };
// On line 1, so that an import added from line 0 sorts before it.
const AT = { start: { line: 1, character: 0 }, end: { line: 1, character: 1 } };
const DECLARED = { ...sym("z", VARIABLE_KIND), range: AT, selectionRange: AT };
const IMPORTING = 'import a from "./t.js";\n';

function running(answer: LspDocumentSymbol[] | null, text: () => string, config = CONFIG) {
  const server = fakeServer({ respond: () => answer });
  return { server, session: sessionOver(server, { config, readFile: text }) };
}

const names = (symbols: readonly LspDocumentSymbol[] | null): string[] | null =>
  symbols?.map((one) => one.name) ?? null;

type Session = ReturnType<typeof sessionOver>;

const ROUTES: [string, (session: Session) => Promise<string[] | null>][] = [
  ["transient", async (session) => names(await session.documentSymbolTransient("/w/a.ts"))],
  [
    "tracked",
    async (session) => {
      const outline = await session.documentSymbol("/w/a.ts");
      return outline.state === "ok" ? names(outline.symbols) : null;
    },
  ],
];

describe.each(ROUTES)("the completed %s outline", (_route, outlineOf) => {
  it("adds the import bindings the server left out", async () => {
    const { session } = running([DECLARED], () => IMPORTING);
    expect(await outlineOf(session)).toEqual(["a", "z"]);
  });

  it("answers the bindings where the server answered null", async () => {
    const { session } = running(null, () => IMPORTING);
    expect(await outlineOf(session)).toEqual(["a"]);
  });

  it("reads a .ts file's type assertion as no JSX", async () => {
    const text = 'const n = <number>x;\nimport a from "./t.js";\nconst s = "</number>";';
    const { session } = running(null, () => text);
    expect(await outlineOf(session)).toEqual(["a"]);
  });

  it("keeps a null answer null when there is nothing to add", async () => {
    const { session } = running(null, () => "export {};\n");
    expect(await outlineOf(session)).toBeNull();
  });

  it("passes the answer through for a config that completes nothing", async () => {
    const config = { ...CONFIG, completeOutline: undefined };
    const { session } = running([DECLARED], () => IMPORTING, config);
    expect(await outlineOf(session)).toEqual(["z"]);
  });
});

describe("the text a held document's outline is completed from", () => {
  it("is what didOpen sent, whatever the disk holds by now", async () => {
    let disk = IMPORTING;
    const { session } = running([DECLARED], () => disk);
    await session.documentSymbol("/w/a.ts");

    disk = 'import later from "./t.js";\n';
    expect(names(await session.documentSymbolTransient("/w/a.ts"))).toEqual(["a", "z"]);
  });

  it("does not need the file to be readable any more", async () => {
    let gone = false;
    const { session } = running([DECLARED], () => {
      if (gone) throw new Error("ENOENT");
      return IMPORTING;
    });
    await session.documentSymbol("/w/a.ts");

    gone = true;
    expect(names(await session.documentSymbolTransient("/w/a.ts"))).toEqual(["a", "z"]);
  });

  it.each(["dispose", "retire"] as const)("is released by %s", async (release) => {
    const { session } = running([DECLARED], () => IMPORTING);
    await session.documentSymbol("/w/a.ts");

    session[release]();
    // Read off the private map: a later spawn clears it too, so no request can tell, and the manager keeps a
    // released session for its own lifetime.
    expect(Reflect.get(session, "sentText")).toEqual(new Map());
  });

  it("is not taken from a write that lands while the request is out", async () => {
    let disk = IMPORTING;
    const server = fakeServer({
      respond: (method) => {
        if (method === "textDocument/documentSymbol") disk = 'import later from "./t.js";\n';
        return [DECLARED];
      },
    });
    const session = sessionOver(server, {
      config: CONFIG,
      readFile: () => disk,
    });

    expect(names(await session.documentSymbolTransient("/w/a.ts"))).toEqual(["a", "z"]);
  });
});
