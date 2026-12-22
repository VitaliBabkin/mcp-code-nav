import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tsgoConfig } from "../../src/lsp/server-config.js";
import { pathKey } from "../../src/paths/path-containment.js";
import { fakeServer, sessionOver } from "../helpers/fake-lsp.js";

const TSGO = tsgoConfig({ executable: "tsc", version: "7.1.0", source: "global" });
const CONFIG = { ...TSGO, moduleSnapshot: () => new Map<string, string>() };

/** A private member of the session: what these tests pin cannot be told apart by any request. */
function inner<T>(session: object, name: string): T {
  const value: unknown = Reflect.get(session, name);
  return (typeof value === "function" ? value.bind(session) : value) as T;
}

let dir: string;
let held: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "held-"));
  held = join(dir, "go.mod");
  writeFileSync(held, "module m\n");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("what a session remembers about its documents", () => {
  it("keeps the stamp of a held change-barrier document across the barrier", async () => {
    const config = { ...CONFIG, changeBarrierFile: () => held };
    const session = sessionOver(fakeServer(), { config, readFile: () => "" });
    await session.openAnchors([held]);
    const stamps = inner<Map<string, string>>(session, "openedStamps");
    const before = stamps.get(pathKey(held));

    await inner<() => Promise<void>>(session, "passChangeBarrier")();

    expect(before).toBeDefined();
    expect(stamps.get(pathKey(held))).toBe(before);
  });

  it("releases the sent texts when a timed-out server is thrown away", async () => {
    const server = fakeServer({
      respond: (method) => (method === "initialize" ? {} : new Promise(() => {})),
    });
    const session = sessionOver(server, {
      config: CONFIG,
      readFile: () => "",
      requestTimeoutMs: 5,
    });

    await expect(session.documentSymbol(held)).rejects.toThrow();

    expect(inner<Map<string, string>>(session, "sentText")).toEqual(new Map());
  });

  it("does not record a held file as opened on behalf of a replaced process", async () => {
    const session = sessionOver(fakeServer(), { config: CONFIG, readFile: () => "" });
    await session.openAnchors([held]);
    inner<Set<string>>(session, "everOpenedFiles").clear();
    inner<Map<string, string>>(session, "openedStamps").clear();

    await inner<(proc: object, file: string) => Promise<void>>(session, "ensureOpen")({}, held);

    expect(session.getOpenedFiles()).toEqual([]);
  });

  it("completes an outline from the text read before the request, where none is held", async () => {
    let disk = 'import a from "./t.js";\n';
    const session = sessionOver(fakeServer(), { config: CONFIG, readFile: () => disk });
    const complete = inner<(file: string, ask: () => Promise<null>) => Promise<{ name: string }[]>>(
      session,
      "completedOutline",
    );

    const outline = await complete(held, async () => {
      disk = 'import later from "./t.js";\n';
      return null;
    });

    expect(outline.map((one) => one.name)).toEqual(["a"]);
  });
});
