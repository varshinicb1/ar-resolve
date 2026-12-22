# DenyFix for Oryx: hosted invented-data demo (ADR 0131)

Live: https://denyfix-oryx-demo.cbvarshini1.workers.dev/#/denyfix (Cloudflare Workers + Containers, account of the owner).
Invented data only. Cloudflare holds no practice data: real practice data goes to Google Cloud US (docs/DENYFIX.md).

Sign-in has three steps: the demo password (Worker secret DEMO_PASSWORD), a DenyFix person, and the
second sign-in step (an invented authenticator code shown on screen in the synthetic environment only).

## How it was deployed (no Docker daemon, no API token)
1. `image/pull-base.mjs` pulls node:22-bookworm-slim (linux/amd64); the app layer is the Dockerfile
   runtime stage (package.json, server, shared, knowledge, evaluation, fixtures, scripts, web/dist) as a tar;
   `image/assemble.mjs` writes the OCI config and manifest; `image/push.mjs` pushes to
   registry.cloudflare.com/<account>/denyfix-demo:<commit> with a 30-minute registry credential.
2. `denyfix-worker.js` (no dependencies; Durable Object Container API) was uploaded as Worker
   `denyfix-oryx-demo` with a DO binding, an SQLite DO migration and the DEMO_PASSWORD secret.
3. A Containers application (instance type basic, max 1) was created for that DO namespace.

With Docker and a Cloudflare API token, `npx wrangler deploy -c denyfix.wrangler.jsonc` does the same.
The container disk is ephemeral: after 30 idle minutes it stops and the next visit starts with fresh invented data.

## Updating the demo
Rebuild `web/dist`, re-stage the app layer, run `assemble.mjs` and `push.mjs` with a new tag, then create a
rollout (POST /accounts/{id}/containers/applications/{app}/rollouts, strategy rolling, step 100,
target_configuration.image = the new tag). Live image since 2026-12-22: `denyfix-demo:e16456f` (phase 2 screens).
