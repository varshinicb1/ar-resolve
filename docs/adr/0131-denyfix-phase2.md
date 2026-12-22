# ADR 0131: DenyFix phase 2 and the second sign-in step

Date: 2026-12-22. Status: accepted for the synthetic build. Requirements: "DenyFix for Oryx: product requirements", item 1.7 (second login step) and phase 2, items 2.1 to 2.5.

## Decisions

- **Second sign-in step.** A session starts without it. DenyFix routes use `strongScoped`, which refuses any request until the step is done. The step is either a six-digit code (RFC 6238: SHA-1, 30 seconds, one step of drift), or a single sign-on login whose `amr` claim reports multi-factor (RFC 8176: `mfa`, or two or more known methods such as `pwd` plus `otp`). Five wrong codes lock the session. A code that was already used is refused. Synthetic people get a derived demo secret, and the code is shown on screen only when `AR_ENV=synthetic`. API keys are exempt, because they are machine credentials with their own scope.
- **2.1 Daily feed.** One file per practice per day (rule DFX-FEED v1, New York time, due 09:00 the next day, 60-day look-back). Loading the same file again changes nothing. A different file for a day already loaded is refused with 409, so a correction goes through Load. A missed day raises one alert, audited; closing it needs a reason. The pull from Oryx is Blocked: there is no known Oryx API.
- **2.2 Deadlines.** Rule DFX-PAY v2 adds an appeal deadline to short payments and code changes, taken only from a given appeal rule, as for denials. Open money due within 14 days (DFX-DUE v1) comes first, nearest deadline first; past deadlines are marked "window closed".
- **2.3 Appeals.** The draft is filled from a template (v1) with the claim's facts only. A person may edit it, but every number, date and code in the text must be one of those facts, or the save is refused. A different person with reviewer or supervisor rights approves the exact text (its SHA-256 and the finding's evidence hash). Sending requires that approval; in this version it is a Mocked hand-off to RevGen that records `transmitted: false`.
- **2.4 Letters.** Letter text is evidence, never instructions. A Mocked pattern reader stands in for Google Document AI or Gemini and proposes values with the line it read them from. Nothing reaches the claim until a person confirms or corrects every value; then the claim is recomputed. Letters with social security, card or personal-detail labels are refused.
- **2.5 Patterns.** Findings not marked wrong are grouped by insurer, treatment code and kind; a group counts when it covers 3 or more claims.

## Not claimed

No accuracy, recovery or certification is claimed. All data is invented.
