# ADR 0130: DenyFix for Oryx, phase 1 (the 30-day trial)

Date: 2026-12-22. Status: accepted for the synthetic build. Requirements: "DenyFix for Oryx: product requirements" (Claude Doc, 2026-12-22), phase 1, items 1.1 to 1.7.

## Context

DenyFix finds money insurers still owe US dental practices. Oryx is a dental practice software company; RevGen is its billing service. Phase 1 is a trial from an export: claims, payments and contract fees arrive as CSV, DenyFix lists differences with proof, a RevGen biller marks each one, and results are reported as found, confirmed and collected. Nothing is written into Oryx and nothing is sent to insurers.

AR Resolve already had import, rules, review, a queue and an append-only audit chain. DenyFix reuses the platform (identity, scope, roles, hash-chained audit, HTTP hardening, deployment) and adds its own domain, because its unit of work is a dental claim line, not a medical AR account.

## Decisions

1. **Where it lives.** `shared/denyfix/` holds the pure engine (CSV reader, value parsing, privacy screen, rule). `server/denyfix/` holds storage, loaders and findings. Routes are one module, `server/http/routes/denyfix.ts`. The UI is `web/src/denyfix/` under `#/denyfix`, with its own look.
2. **Tenant and practice.** The RevGen organisation is a tenant; each practice is a client. Scope is resolved from server-side grants before anything else, so a user from one practice cannot reach another.
3. **One database per practice.** After the scope check, the practice's own database is opened (`server/denyfix/store.ts`): locally a SQLite file per practice under `AR_DENYFIX_DIR/<tenant>/<practice>.sqlite`. The control database keeps users, grants and the audit chain. On Google Cloud the same boundary becomes one Cloud SQL database per practice (Planned, see docs/DENYFIX.md).
4. **The rule.** Contract difference = contract fee minus allowed fee. Payment difference = allowed minus patient share, other insurance and agreed adjustments, minus paid. One finding per claim line; the owed amount is `max(contract fee, allowed) - patient share - other insurance - agreed adjustments - paid`. That equals the sum of the two differences when the contract difference is positive and the payment difference alone otherwise, so money is counted once and an overpayment on one side never inflates the other. Integer cents, no floating point, no AI. The rule is versioned (`DFX-PAY` v1, with a SHA-256 of its definition) and every finding records it.
5. **Fee in force.** A fee has insurer, plan, code, start and end dates; the fee whose dates cover the treatment date is used. Overlapping fees for the same insurer, plan and code are refused at load time with the line they collide with, so a claim never has two answers.
6. **Missing inputs add $0.** No fee: state `fee_needed`. Missing allowed, paid or patient share: `data_needed`. Blank other insurance or agreed adjustments are read as $0 and the proof says so. This is a stated assumption for the billing expert to confirm.
7. **Downcodes** (paid code differs from billed code) are their own type. The contract difference is taken on the billed code's fee; the reviewer decides whether an alternate-benefit clause applies.
8. **Denials.** A line with a denial code is a denial finding valued at the contract fee in force. One with an appeal date is listed as appealed and adds $0. An appeal deadline is shown only when an appeal rule (insurer, plan or `*`, days, who gave it) was loaded.
9. **Review binds to evidence.** A decision (right, wrong, unsure, with a reason) must echo the finding's evidence hash, which covers the claim line content, the fee and appeal rule used, and the rule version. If a later export changes any of these, the finding goes back to open with an `evidence_changed` event. "Wrong" leaves the found total at once. A finding with money collected cannot be marked wrong.
10. **Three numbers.** Found = counted findings not marked wrong. Confirmed = marked right. Collected = money recorded as received (a running total per finding, idempotent). Each opens to the claim lines behind it.
11. **Privacy screen.** A file with columns for patient names, birth dates, social security numbers, card or bank details, contact details, clinical notes or images, or with values that look like a social security number or a Luhn-valid card number, is refused whole. Nothing is stored; the refusal names the category, column and line but never repeats the value; an audit event records the refusal without values. This is a screen, not de-identification: everything that passes is still treated as patient health information.
12. **Idempotent loads.** The same file (same SHA-256) twice changes nothing. Rows are keyed by claim number and line number (fees by insurer, plan, code and start date); an identical row in a new file is counted as unchanged.
13. **Logging.** Every view of a finding (`dfx_claim_viewed`) and every work-list page (`dfx_worklist_viewed`, with the finding ids shown) is written to the tenant's hash-chained audit log with the person and time, as are loads, refusals, reviews and collections. Audit details carry opaque ids only.
14. **Upload size.** Routes may raise their own body limit; DenyFix uploads accept up to 16 MB (`AR_DENYFIX_UPLOAD_LIMIT_BYTES`, capped at 20 MB) so a 10,000-line export fits in one request. All other routes keep the global limit. The body is read before the handler authenticates, so this route accepts up to 16 MB from an unauthenticated caller; the IP rate limiter still applies.
15. **Permissions.** Load: `import` (specialist, supervisor). Mark: `dfx_review` (specialist, reviewer; never a service key). Record collected: `dfx_collect`. A practice owner (auditor role) reads results and findings only.

## Consequences

- 27 new tests cover 1.1 to 1.7, the privacy screen and the rule (tests/denyfix-rule.test.ts, tests/denyfix-api.test.ts), including a 10,000-line load that matches the file to the cent and a 200-line set with planted answers.
- The SQLite-per-practice store is right for the trial size (3 to 5 practices). Phase 3 sizing (2,000 practices) needs the Cloud SQL design in docs/DENYFIX.md and a load test.
- Not covered by phase 1 code: the Oryx connection, a second login step enforced by DenyFix itself (today it is delegated to the identity provider through OIDC), Google Cloud deployment, the agreements. See docs/DENYFIX.md for status.
