# Review rules

## Check especially

- A new or changed query class proves readiness before an empty result is an answer, and a test pins the cold case.
  For a type-aware or index-backed query a non-empty response is not that proof (`docs/PRINCIPLES.md` rule 1).
- A language-server child that hung, crashed or was retired advances the session generation before anything keyed on it,
  such as the TypeScript project map, is reused. Plain `dispose()` deliberately does not.
- New output states in `scope` what was not searched and never implies a wider scope.
- A request parameter that changes what is computed joins the cache key.
- `allowedRequests` in `src/lsp/server-config.ts` is widened only with the maintainers' agreement, and each new request
  has an entry in `test/lsp/server-caps.test.ts`.
- Path spellings and process handling: consider Windows and POSIX separately.
- Behaviour that depends on a real binary has a `*.live.test.ts` case, not only a fake.
- A tool minimum changes in the README table and the `live` matrix of `.github/workflows/ci.yml` together. The Node.js
  minimum also lives in `engines` of `package.json`, the README text and the `node-version` of both workflows.

## Severity

- Important: a wrong or partial answer presented as complete, a write into the analysed sources, unvalidated input
  reaching a process or the disk, output on stdout, a test that still passes with the change reverted.
- Minor: contrived syntax in the hand-written import reader (`src/tsgo/import-bindings.ts`) that real code does not use.
