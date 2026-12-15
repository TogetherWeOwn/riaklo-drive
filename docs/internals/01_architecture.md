# Architecture

- **Web Worker** (`web/`, SvelteKit, D1): the library, uploads, shares, Trash, export and support pages. It is the only public entry. Its `MailSave` entrypoint lets Riaklo Mail save an attachment into a member's Drive over a private service binding, off unless `DRIVE_MAIL_SAVE_ENABLED` is `true`.
- **Storage Worker** (`workers/api/`, Rust): transfers to and from Kofra. It is private and reachable only through the web Worker's service binding.
- **Shared rules** (`crates/core/`) are used by both Workers.
- **Telemetry** (`workers/telemetry/`), the uptime watch (`workers/reliability/`) and the Kofra isolation smoke (`workers/kofra-smoke/`) run beside them.
- Accounts, billing, entitlements and the shell come from the core repo, pinned by tag and commit.

## Trust boundaries

- A file body is readable only through its member's grant or a live share; the browser never holds a storage credential.
- Each member's files are isolated in Kofra; `workers/kofra-smoke/` proves it.
- `MailSave` trusts the account id that Mail sends, so only Mail may bind it. It admits whom a Drive session admits: a seat holder, or, only on the test host in `PREVIEW_HOST`, an enrolled synthetic preview member. It only adds files at the library root, under the next free name `name (2).ext` when the name is taken. The extension, from the last dot, stays whole whenever it fits in Drive's 120 characters with the count and one character of the name; the rest of the name is cut at whole characters. A longer extension is treated as part of the name, so the name is cut from the end and the count goes last. The file id is an HMAC of the account and Mail's operation id under `DRIVE_MAIL_SAVE_KEY`, so a retried save returns the first file and Mail can find only files it saved. Without the key `MailSave` is unavailable.
- Production stays dormant until its flags change through the release gate.
