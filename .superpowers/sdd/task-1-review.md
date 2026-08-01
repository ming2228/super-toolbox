# Task 1 Review: better-sqlite3 + file MD5 helper

**Reviewer:** task-scoped gate  
**Base:** `0f6ec2421d074c6339b11c97f17e7cb6e072cbc1`  
**Head:** `a2c2682033ffcac9508a5c8f247c2339f1643cc4`

## Verdicts

| Dimension | Verdict |
|-----------|---------|
| **Spec compliance** | ✅ (minor gaps only) |
| **Code quality** | **Approved** |

## Spec Compliance

**Met:**

- `better-sqlite3` and `@types/better-sqlite3` added to `package.json` with expected semver ranges.
- `server/src/utils/fileContentHash.ts` exports `md5File(absPath: string): Promise<string>` using streaming `crypto.createHash("md5")` + `fs.createReadStream`; resolves to lowercase hex via `digest("hex")`.
- `server/tests/fileContentHash.test.ts` matches the brief verbatim (tmp dir lifecycle, dynamic import, length/lowercase/content-change assertions).
- Test runner pattern aligns with global constraint (`node:test`, dynamic import of `.js` path).
- Scope stays within md5 + dependency; no Result wrapper or API routes.
- Diff is limited to the three task files; unrelated WIP correctly excluded.

**Gaps / extras (non-blocking):**

- **Interfaces vs Step 4:** Brief “Interfaces” lists `export async function md5File`; committed code matches Step 4’s `export function … Promise<string>` wrapper. Behavior is equivalent; signature text in the brief is internally inconsistent.
- **`package-lock.json`:** Brief commit template includes it; repo `.gitignore` ignores lockfiles, so it was not committed. Consistent with project policy, not an implementer error.
- **Commit:** Step 6 is conditional on user request; commit `a2c2682` exists. Procedural note only—does not affect functional deliverables.

## Code Quality

Implementation is minimal, idiomatic, and consistent with existing server test/util patterns (`cryptoHelper.test.ts`, other `server/tests/*` files). Streaming hash avoids loading whole files into memory—appropriate for upcoming cover-file hashing. No unnecessary abstraction or scope creep.

## Findings

### Critical

None.

### Important

1. **`better-sqlite3` native build risk** — Dependency requires `node-gyp` / compile on install. Report correctly flags `allow-scripts` warnings; CI or fresh clones may need explicit script approval. Track for Task 2 when the module is first imported.

### Minor

1. **Brief interface wording** — `async function` vs Promise-returning function; implementation follows Step 4 code, not the Interfaces bullet.
2. **Lockfile reproducibility** — Without a committed lockfile, installs rely on semver ranges; acceptable given `.gitignore` policy but worth team awareness.
3. **Test depth** — No golden MD5 assertion (e.g. `"hello"` → known digest) or missing-file error case; sufficient for brief TDD step, could harden later if desired.
4. **Stream lifecycle** — On read error, the stream is not explicitly destroyed; unlikely to matter for typical test/production paths.

## Strengths

- Exact TDD deliverable: focused test file, then minimal util matching the brief.
- Streaming design fits large media/cover files without memory spikes.
- Clean commit boundary: only task-scoped files, no LanShare/WIP leakage.
- Self-report documents lockfile and native-module concerns honestly.

## Recommendation

**Approve for Task 2.** Deliverables satisfy the task brief and global constraints. No code changes required before proceeding; monitor `better-sqlite3` install on CI when SQLite work begins.
