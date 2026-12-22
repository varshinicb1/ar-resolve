# DenyFix for Oryx

DenyFix finds money insurers still owe US dental practices and shows the proof. This is phase 1, the 30-day trial from an export, built on invented data only. Decisions: [ADR 0130](adr/0130-denyfix-phase1.md).

## Try it

```
npm ci
npm run build
npm start            # http://localhost:8080/#/denyfix
```

Sign in as **Lee (RevGen lead)**, open **Load**, and use the invented sample for each of the three steps. Then open **Results**. Bailey (biller) works Pine Street and Harbor; Owen (practice owner) can only read Pine Street.

## Status

| Requirement | Status | Evidence |
| --- | --- | --- |
| 1.1 Load the export: 10,000 lines, totals to the cent, bad rows listed, no duplicates | Implemented | tests/denyfix-api.test.ts "1.1" (three tests) |
| 1.2 Contract fees with insurer, plan, start and end; fee in force on the treatment date; "fee needed" adds $0 | Implemented | "1.2" (two tests), tests/denyfix-rule.test.ts |
| 1.3 Short payments: every planted one found in 200 known answers; deductible-only not flagged; downcode its own type | Implemented | "1.3", rule tests |
| 1.4 Denials with reason, date, amount, appeal; deadline only from a given rule | Implemented | "1.4" |
| 1.5 Work list: proof in two clicks; right, wrong or unsure with a reason; wrong leaves the total at once | Implemented | "1.5" (two tests) |
| 1.6 Found, confirmed and collected as three numbers; each opens to its claims | Implemented | "1.6" |
| 1.7 A user from one practice cannot open another's claims | Implemented | "1.7" (separate database per practice and server scope) |
| 1.7 Every view of a claim logged with person and time | Implemented | "1.7" (hash-chained audit) |
| 1.7 Nobody gets in without a second login step | Implemented (ADR 0131): a six-digit authenticator code (RFC 6238), or single sign-on whose `amr` claim reports multi-factor. Every DenyFix request is refused until the step is done; 5 wrong codes lock the session; a code cannot be reused | tests/denyfix-second-step.test.ts (five tests) |
| 2.1 Daily feed from Oryx; a missed day raises an alert | Implemented for files handed to DenyFix. Same day twice is ignored; a different file for a loaded day is refused. The pull from Oryx itself is Blocked (no Oryx API) | tests/denyfix-phase2.test.ts "2.1" |
| 2.2 Findings near their appeal deadline (14 days, rule DFX-DUE v1) come first | Implemented | "2.2" |
| 2.3 Appeal drafts use only the claim's facts; a second person approves the exact text; sent only after approval | Implemented. "Send" is a Mocked hand-off to RevGen (`transmitted: false`); nothing reaches an insurer | "2.3" |
| 2.4 Scanned letters: each value read is checked by a person before it counts | Implemented. The reader is Mocked (pattern reader standing in for Google Document AI or Gemini); live reading Blocked until a BAA and a Google Cloud project exist | "2.4" |
| 2.5 Patterns by insurer, treatment and number of claims (3 or more) | Implemented | "2.5" |
| Hosted demo with invented data | Implemented on Cloudflare (website only, as the requirements allow): password gate, then sign-in and the second step | deploy/cloudflare/DENYFIX_DEPLOY.md |
| Reject files with patient names, birth dates, card or bank details | Implemented | "privacy" test |
| Show findings inside Oryx (phase 3) | Blocked: no Oryx partner API known | Requirements, open questions |
| Google Cloud, US regions, one Cloud SQL database per practice | Planned (below). Not deployed: no project access from this environment | — |
| Business associate agreements (Oryx or practices, Google) | Blocked on the company and counsel | — |

## File formats

Headers are matched case-insensitively, spaces and dashes become underscores, and common aliases are accepted (for example `cdt_code` for `procedure_code`, `date_of_service` for `treatment_date`). Unknown columns are listed as ignored and never stored. Money is dollars (`1234.50`, `$1,234.50`); dates are `YYYY-MM-DD` or `MM/DD/YYYY`.

**Claims and payments**, one row per claim line. Required: `claim_number`, `line_number`, `insurer`, `plan`, `procedure_code` (CDT, `D` and four digits), `treatment_date`, `billed`. Used by the rule: `allowed`, `paid`, `patient_share`, `other_insurance`, `agreed_adjustment`, `paid_code` (when the insurer paid a different code), `denial_code`, `appeal_date`, `decision_date`. Also kept: `tooth`, `sent_date`, `adjustment_codes`, `practice_id` (must match the practice being loaded).

**Contract fees.** Required: `insurer`, `plan`, `procedure_code`, `fee`, `start_date`, `end_date`. Two fees for the same insurer, plan and code may not overlap.

**Appeal windows** (optional). Required: `insurer`, `plan` (or `*` for every plan), `days`, `given_by` (RevGen, or the insurer document that states it).

## The rule

```
contract difference = contract fee - allowed
payment difference  = allowed - patient share - other insurance - agreed adjustments - paid
owed (counted once) = max(contract fee, allowed) - patient share - other insurance - agreed adjustments - paid
```

Owed is counted only when it is above zero and every input is present. Questions for the billing expert before the trial: is reading blank other insurance and agreed adjustments as $0 right for Oryx exports; which adjustment codes count as "agreed"; should a denial be valued at the contract fee or at the expected insurer payment after patient share.

## Google Cloud plan (Planned)

Matches the requirements' setup; nothing here is deployed yet.

| Piece | Service | Notes |
| --- | --- | --- |
| Files arrive | Cloud Storage, private bucket in a US region | Object upload triggers the load; CMEK through Cloud KMS |
| The check runs | Cloud Run (this container), Cloud Tasks for loads, Cloud Scheduler for the daily feed in phase 2 | `AR_ENV=production` refuses to start without SSO and secrets |
| Claims and findings | Cloud SQL for PostgreSQL, one database per practice; a control database for users, grants and audit | Today's store is SQLite per practice behind `PracticeStores`; the Postgres store implements the same boundary |
| Keys and passwords | Secret Manager, Cloud KMS | Second encryption layer on claim numbers via the existing PHI keyring (`AR_PHI_KEYS`) |
| Sign-in | Identity Platform with required second step, behind Cloud Armor | OIDC is already supported (ADR 0090) |
| Logs and alerts | Cloud Logging | JSON logs already emitted; the audit chain stays in the control database |

Before real data: accept Google's business associate agreement on the account that owns the project, confirm each service is on Google's covered list at that time, and confirm the Google credits cover these services and when they end. Supabase stays for prototypes with invented data; Cloudflare serves the public website only; AWS is not used.

## What is invented

Every practice, person, insurer, plan, claim number and amount in the samples and tests is made up (`server/denyfix/samples.ts`). No accuracy, recovery or certification is claimed. The "marked right" share on the Results screen is a count of reviews, not a measured accuracy.

## Screens

Sign in, Results, Work list, Finding, Denials and Load, and for phase 2 Feed, Patterns, Letters and the appeal on a finding: see [docs/screenshots/denyfix](screenshots/denyfix).
