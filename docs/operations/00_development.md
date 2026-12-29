# Development

## First checkout

Run `bash scripts/setup-worktree.sh` through the T3 setup action, or `cargo fetch --locked` and `npm ci` in `web/`. Both need read access to TogetherWeOwn/riaklo, because the Rust Workers pin `suite-core` by tag and `kofra-s3` by commit, and the web app pins `suite-web-shell` by commit.

CI runs `make check` for Rust and, in `web/`, `npm run check` and `npm test`, then builds the storage Worker, checks its wasm size budget, runs the local Worker smokes and builds the release bundle with `bash scripts/build-release-bundle.sh <dir>`.
