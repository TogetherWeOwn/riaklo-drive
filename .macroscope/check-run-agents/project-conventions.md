---
title: Project Conventions
model: gpt-6-1-sol
reasoning: low
input: incremental
tools:
  - browse_code
  - modify_pr
include:
  - "**/*.rs"
  - "web/src/**"
  - "web/worker.ts"
  - "workers/**/*.ts"
exclude:
  - "**/tests/**"
requires:
  - Check
maxBudgetPerRun: 5
maxBudgetPerPR: 25
conclusion: neutral
showToolCalls: true
---

# Project conventions review

- A file body is readable only through its grant; a disabled share or file stays disabled.
- Trash, export and retention never delete data before their documented time.
- `DRIVE_CORE_PROD_LIVE`, `KOFRA_TENANT_ENABLED`, `DRIVE_LIFECYCLE_ENABLED` and `DRIVE_CORE_SSO_ENABLED` change only through the release gate.
- A schema change is a new numbered migration; an applied migration is never edited.
- Tokens, session cookies and storage credentials stay on the server; none reaches browser code.
- Every error page and error response carries a request ID, and every page loads Cloudflare Web Analytics.
- Tests and fixtures use synthetic members only.
- No `unwrap()` or `unsafe` in non-test Rust.
