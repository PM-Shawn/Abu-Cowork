# Release Checklist

One page — follow top to bottom when cutting a release. Rationale and red-lines
live in [`CLAUDE.md`](./CLAUDE.md) (Release Process) and the release-notes writing
convention in [`RELEASING.md`](./RELEASING.md). This page is the actionable source.

## 0. Preconditions

- All release work is merged into `dev`; the release worktree is clean.
- `dev` is up to date and CI is green. Resolve feature/main conflicts before
  promotion; do not repair them directly on `main`.
- The `E2E Tests` workflow is green on **both** jobs: `e2e` (browser suite) and
  `e2e-electron` (real Electron shell, macos-14). `e2e-electron` is not a
  required status check, so a PR can merge with it red — open the run and look.
- `git rev-list --right-only --count origin/dev...origin/main` returns `0`:
  `main` must never contain a commit that is absent from `dev`.
- The release commit contains no `.env.local`, signing material, private module,
  customer data, or internal-only URL.

## 1. Prepare (on `dev`)

- [ ] Bump the version in **all five** files to `X.Y.Z`:
  - `package.json`
  - `package-lock.json` (both version fields — run `npm install --package-lock-only`
    after bumping `package.json`; expect a 2-line diff and no dependency changes)
  - `src-tauri/tauri.conf.json`
  - `src-tauri/Cargo.toml`
  - `src-tauri/Cargo.lock` (the `name = "abu"` entry)
- [ ] Write this version's entry in **both** changelogs (same version + structure, one language each — never mixed):
  - `CHANGELOG.md` — **English only**
  - `CHANGELOG.zh-CN.md` — **Chinese only**
- [ ] If this release adds a plugin manifest field, give it `X.Y.Z` in the
      "最低 Abu 版本" columns of [`docs/plugin-spec.md`](./docs/plugin-spec.md), and
      have every package that uses the new field declare `minAbuVersion: X.Y.Z`
      (the packages in `builtin-plugin-market/`, `examples/plugin-market/` and
      `tests/fixtures/plugin-market-broken/`). A package keeps the version it was
      written for; `npm run market:check` refuses one that asks for an Abu newer
      than this checkout.
- [ ] For a new application field, document its minimum supported version beside
      the field in [`docs/app-spec.md`](./docs/app-spec.md), and declare that version
      in each application's `minAbuVersion`. Run `market:check` for the official
      and example markets.
- [ ] Commit to `dev`.

## 2. Verify — fail here, not after tagging

- [ ] For an enterprise release that changes applications, run `npm run test:e2e:apps`
      in the paired private enterprise repository against the real Console and
      enterprise Electron build. Record the command, revision and report path.
      The report must contain passing tests with zero failures, skips or retries.

```bash
npm run release:check      # version match across 5 files + both changelog sections in the right language + no sidecar shim classified feature-gap
npm run build              # gen:models:check + tsc + vite build
npm run lint
npm test
npm run test:electron:release-stage
npm run test:electron:release-workflow
npm run parity:check
bash scripts/enterprise-leak-guard.sh
```

- [ ] Every command above passes.
- [ ] `npm run electron:dev` — smoke new UI / behavior changes in the Electron shell.
- [ ] A source/fork package has `officialBuild=false`, `tauriMigration=false`,
      and no production `app-update.yml`.
- [ ] For the Tauri → Electron transition, complete every gate in
      [`ELECTRON-TRANSITION-RELEASE.md`](./ELECTRON-TRANSITION-RELEASE.md).
- [ ] Cut one final RC from the exact release commit and confirm macOS arm64,
      macOS x64, and Windows x64 native CI before creating the stable tag.
- [ ] Confirm the candidate SHA has successful `check` and `promotion-ready`
      statuses. `promotion-ready` is emitted only after the exact SHA lands on
      `dev` and still contains the current `main` history.

## 3. Release

The server packages need this set up once, before the first release that has them:

- [ ] The repository secret `ABU_RELEASE_SIGNING_KEY` holds the Ed25519 private key
      (PEM) that signs the server's release manifest. Keep a copy offline: an
      installed server takes updates signed with this key only.
- [ ] The OSS bucket allows `GET` from any origin (CORS), so the app can read
      `server/latest.json`.
- [ ] After the images were pushed for the first time, `abu-server`, `abu-task` and
      `abu-connector` are public packages on `ghcr.io`.

```bash
git push origin dev
git checkout main && git pull --ff-only origin main
git merge --ff-only dev                # exact dev SHA ONLY — never cherry-pick
git push origin main                   # protection requires promotion-ready
git tag vX.Y.Z
git push origin vX.Y.Z                 # push the ONE tag — do NOT use --tags
git checkout dev
git fetch origin dev main
git rev-list --left-right --count origin/dev...origin/main  # expect 0 0
```

## 4. CI does the rest (automatic, ~40 min)

`Release` workflow: `preflight` → native Electron builds (mac arm64 + mac x64 +
Windows x64) and the server packages → macOS sign/notarize + Windows installed
smoke → publish the server images, installers and `server/latest.json` → stage
and byte-verify all app artifacts → publish the three Electron self-update
feeds → switch the Tauri `latest.json` last.

- [ ] Confirm the `Release` run started (`gh run list --workflow=release.yml` or GitHub Actions UI).
- [ ] Do not manually create a second Release. CI prepares a draft, uploads and
      verifies production bytes, switches the legacy Tauri pointer last, then
      publishes that same Release.

## 5. Post-release

- [ ] Confirm the GitHub Release contains the two DMGs and Windows setup EXE.
- [ ] Confirm all three public Electron feeds reference the release version and
      each feed artifact plus its external `.blockmap` returns HTTP 200.
- [ ] On a clean Linux server, install with the command the app shows, pair the app,
      and run one cloud task.
- [ ] Real-machine smoke the published build (especially Windows / a machine without Node).
- [ ] Keep v0.33.0 artifacts and the pre-release root `latest.json` available
      throughout the v0.34 transition window.
- [ ] Monitor migration, launch, updater, and browser-bridge reports for 24 hours.
- [ ] Update / add a memory note if the release exposed follow-ups.

## Red lines (don't)

- ❌ **Never cherry-pick `dev` → `main`** — merge only. (Twin commits → divergence → fake-conflict snowball.)
- ❌ **Never build a release branch by selecting commits from feature branches.** Every release commit must already be on `dev`.
- ❌ **Never use a GitHub squash/rebase merge to promote `dev` → `main`.** Promotion preserves the exact verified SHA with `--ff-only`.
- ❌ **Never `git push origin main --tags`** — pushing >3 tags at once makes GitHub skip the tag push events, so the `Release` workflow never fires. Push the single tag.
- ❌ **Never mix languages** in a changelog file — `CHANGELOG.md` is English, `CHANGELOG.zh-CN.md` is Chinese. (`release:check` will fail the release if you do.)
- ❌ **Never commit on `main`** or `git push --force` to `main`/`dev`.
