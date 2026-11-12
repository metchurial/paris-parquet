# metchurial-js, vendored

The SQL front-end that `index.html` carries; `index.lean.html` does not. It is a built artifact of metchurial-js
(`metchurial/metchurial-js`), a library that knows nothing about this page. Only its distributed files are kept here,
unmodified. The page reads, completes, colours and runs PostgreSQL only (P6), so it carries the PostgreSQL-only artifact.

| | |
|---|---|
| library | metchurial-js 0.0.0 (neutral model `MODEL_VERSION` 0.5.0, J2) |
| source commit | `a531ce4d7f6e6a20ccd6fa0df6622e80ba9e962b` of metchurial-js: LATERAL (VALUES ..) as a lateral subquery over VALUES, SUBSTRING(s SIMILAR p ESCAPE e) as substring(s, p, e) |
| built with | `node build/bundle.mjs --dialects postgres` in metchurial-js (esbuild 0.28.2, ANTLR runtime 4.13.2): the PostgreSQL-only artifact, with no conversion |
| grammar | PostgreSQL: MIT, antlr/grammars-v4 sql/postgresql (generated from PostgreSQL's own Bison grammar), via metchurial |
| licence | `LICENSE-BUNDLE.md` (the Bundle Licence; third-party terms in `THIRD_PARTY_NOTICES.txt`) |
| catalog measured on | PostgreSQL 18.6 |

| file | sha256 |
|---|---|
| `metchurial-postgres.js` (PostgreSQL) | `929403edefc449cecba3b694a4790217ce28dcaeace06ddf706b6e924c1fa4eb` |
| `metchurial-client.js` | `12501defb042d0f6e9ec32ecb472e805dc695391f2aaeee48482b07d33fc7c31` |
| `metchurial.d.ts` | `441045f2f6979b81182dfce96a6e376eb0bd6f9e03d226a034e9432737bc26f3` |
| `manifest.json` | `e8b790040ebdf3fc89ed2f7aeb19029fc8a0bcdf57e9db1c63de3c4efa8c98b8` |
| `THIRD_PARTY_NOTICES.txt` | `7241b7f8b2f96e0b87484fbec87485b274fefa52e99670cef71fe03b10511d2d` |
| `LICENSE-BUNDLE.md` | `79ffbb9580339dccd05af4b244a268c93bfedeadecdbed1be34b5f798a86fded` |

The artifact reports its one dialect and that dialect's capabilities itself. The tests that hold the page to it ask it
through `tools/build/library-facts.mjs`; the page carries no copy.

The artifact contains the ANTLR runtime's default error listener (`ConsoleErrorListener`) and its `debug` and
`trace_atn_sim` logs. Neither prints: metchurial-js calls `removeErrorListeners()` on every lexer and parser it reads
with, puts a silent listener in its place where it keeps the errors as diagnostics, and leaves the runtime's debug flags
off. `tests/browser/sql/trace-sql.mjs` holds this: a parse error (`SELEC 1`), in the worker and on the main thread,
prints the page's diagnostic and no `line 1:0 …`. A new lexer or parser in the library that keeps the default listener
would print again, under no badge and no switch.

`manifest.json` and `metchurial.d.ts` are the library's own, kept for the sizes, hashes and the typedefs of the neutral
model. The licence requires the notices to travel with every copy: `index.html` carries `LICENSE-BUNDLE.md` and
`THIRD_PARTY_NOTICES.txt` inside the file (`<script type="text/plain" id="metchurial-notices">`).

To update: in metchurial-js run `node build/bundle.mjs --dialects postgres`, copy
`dist/{metchurial-postgres.js,metchurial-client.js,metchurial.d.ts,manifest.json,THIRD_PARTY_NOTICES.txt}` and
`LICENSE-BUNDLE.md` here, update the commit and hashes above, and run `npm run build`. A change of `MODEL_VERSION` is
read by `src/page/infrastructure/sql-frontend/dialect.js`, `src/page/application/engine/expressions/expr.js` and
`src/page/application/engine/executor/exec.js`: a field the engine does not run is refused there by name (`rxUnrun`,
`bindCall`), never ignored.
