# Architecture

- **Web Worker** (`web/`, SvelteKit, D1): the library, uploads, shares, Trash, export and support pages. It is the only public entry. Its `MailSave` entrypoint lets Riaklo Mail save an attachment into a member's Drive over a private service binding, off unless `DRIVE_MAIL_SAVE_ENABLED` is `true`.
- **Storage Worker** (`workers/api/`, Rust): transfers to and from Kofra. It is private and reachable only through the web Worker's service binding.
- **Shared rules** (`crates/core/`) are used by both Workers.
- **Telemetry** (`workers/telemetry/`), the uptime watch (`workers/reliability/`) and the Kofra isolation smoke (`workers/kofra-smoke/`) run beside them.
- Accounts, billing, entitlements and the shell come from the core repo, pinned by tag and commit.

## Trust boundaries

- A file body is readable only through its member's grant or a live share; the browser never holds a storage credential.
- Each member's files are isolated in Kofra; `workers/kofra-smoke/` proves it.
- `MailSave` trusts the account id that Mail sends, so only Mail may bind it. It only adds files, to a member who already holds a Drive seat (or, on a test site, signed in with a preview key). Mail's operation id is the upload id, so a retried save returns the first file.
- Production stays dormant until its flags change through the release gate.
