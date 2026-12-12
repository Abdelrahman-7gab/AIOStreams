---
name: deploy-server
description: Change and deploy the owner's AIOStreams server (the fork Abdelrahman-7gab/AIOStreams) on Coolify. Use when a fix belongs on the server (sign-in, profiles, tags, subtitles, streams) or when asked to deploy, roll back or check the server.
---

# Deploy the AIOStreams server

The live server runs the fork's **`subtitle-sync-release`** branch. `subtitle-sync` follows upstream's newest
code; land changes on `subtitle-sync` and cherry-pick to `subtitle-sync-release` (or the other way round), keep both
in step. This repo's CLAUDE.md covers the code, commands and tests.

1. Change, test (`pnpm -F core test`, `pnpm -F server test`, or `npx tsx --test <file>` for one core file),
   commit, push both branches.
2. Every push to those branches runs the **"Subtitle sync image"** workflow, which publishes
   `ghcr.io/abdelrahman-7gab/aiostreams:<branch>-<full commit sha>`. Wait for it:
   `gh run watch <id> -R Abdelrahman-7gab/AIOStreams --exit-status`.
3. Coolify (ask the owner for the dashboard address if it isn't in the conversation; use the owner's browser
   through Claude in Chrome, the owner signs in): project `aiostreams` → app `aiostreams` → Configuration →
   Build & deploy → **Tag** = `subtitle-sync-release-<full sha>` → Save changes → **Redeploy**.
4. The deployment log should end with "Healthcheck status: healthy" and "Rolling update completed". Then
   `curl -s -o /dev/null -w '%{http_code}' https://aiostreams.abdelrahman-hegab.com/api/v1/status` → 200.
5. Rollback: put the previous tag back and Redeploy. Tell the owner the old tag in your report.

Deploying changes a live service: only when the owner asked for this deploy. Check no other session is deploying
the same thing first (the Coolify deployment history shows one in progress).
