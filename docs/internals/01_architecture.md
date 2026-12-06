# Architecture

- **Web Worker** (`web/`, SvelteKit, D1): the library, uploads, shares, Trash, export and support pages. It is the only public entry.
- **Storage Worker** (`workers/api/`, Rust): transfers to and from Kofra. It is private and reachable only through the web Worker's service binding.
- **Shared rules** (`crates/core/`) are used by both Workers.
- **Telemetry** (`workers/telemetry/`), the uptime watch (`workers/reliability/`) and the Kofra isolation smoke (`workers/kofra-smoke/`) run beside them.
- Accounts, billing, entitlements and the shell come from the core repo, pinned by tag and commit.

## Trust boundaries

- A file body is readable only through its member's grant or a live share; the browser never holds a storage credential.
- Each member's files are isolated in Kofra; `workers/kofra-smoke/` proves it.
- Production stays dormant until its flags change through the release gate.
