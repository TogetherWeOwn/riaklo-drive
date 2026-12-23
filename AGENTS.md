# Riaklo Drive

- Merging to `main` deploys production at once, D1 migrations included. There is no staging step.
- D1 migrations are additive first. Drop or rename only in a later release. Never edit an applied migration. Apply migrations to every library, transfer and lifecycle database before deploying the Worker that needs them.
- Production is dormant until the `production` environment sets `DRIVE_CORE_PROD_LIVE=true`. `KOFRA_TENANT_ENABLED`, `DRIVE_LIFECYCLE_ENABLED` and `DRIVE_CORE_SSO_ENABLED` are off too. Never enable production from a branch or a test.
- Member files stay private. Trash, export and retention never lose data before their documented time.
- Test with synthetic members and files only, never with production sign-in, APIs or member data.
- Accounts, billing, entitlements and the shared shell are decided in TogetherWeOwn/riaklo. Change them there first, then move the pin here.
- The browser never holds a storage credential.
- Direction: fast, cheap, WCAG 2.2 AA in light and dark, Cloudflare Web Analytics on every page, a request ID on every error page.
