#!/usr/bin/env bash
# Produce a Vercel Build Output API bundle (.vercel/output) for this site, then
# deploy it with:  bunx vercel deploy --prebuilt
#
# Why Build Output API instead of Vercel's Vite/framework detection:
#  - TanStack Start emits a host-agnostic fetch handler (dist/server/server.js)
#    that dynamic-imports its own ./assets chunks and externalizes node deps.
#    Letting Vercel trace/detect that is fragile.
#  - Bundling it into one self-contained file (deps + dynamic chunks inlined) in a
#    single render.func removes all tracing/detection risk. vercel-entry.ts adapts
#    the Node (req,res) launcher to the web fetch handler.
set -euo pipefail
cd "$(dirname "$0")"
umask 002

# NEXT_PUBLIC_* vars are inlined by Vite at build time. The Clerk publishable key
# is mandatory: a missing/empty value produces a bundle that SSRs the "DocSnap is
# not configured for authentication" page (served with HTTP 200, so it is easy to
# ship unnoticed). Fail loudly here instead. Export it before building, e.g.:
#   export NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_test_...
#   export NEXT_PUBLIC_PLAUSIBLE_DOMAIN=docsnapapp.com
if [ -z "${NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY:-}" ]; then
  echo "ERROR: NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY is not set." >&2
  echo "Set it (real Clerk publishable key) before building - see go-live.sh." >&2
  exit 1
fi

echo "[1/3] vite build (light — safe under the sandbox memory cap)"
# The workspace starts as sources only (deps live with the image's pre-built
# placeholder copy); no-op once node_modules is current.
bun install
bun run build

echo "[2/3] assemble .vercel/output (Build Output API v3)"
rm -rf .vercel/output
mkdir -p .vercel/output/functions/render.func
cp -R dist/client .vercel/output/static
rm -f .vercel/output/static/index.html   # SSR owns "/", not a static shell

echo "[3/3] bundle SSR handler + deps into the render function"
# vercel-entry now also mounts the Stripe webhook, which imports source
# subscription/serverAuth helpers that pull in the real @tanstack/react-start +
# @clerk server runtime. Those reference TanStack Start's Vite-injected VIRTUAL
# module ids (#tanstack-*, tanstack-start-manifest:v). Bun's bundler cannot
# resolve them, but they only ever execute inside createStartHandler.loadEntries
# — never reached by the webhook flow — so we keep just those virtual ids
# external. The webhook + stripe/db/subscription deps are still fully bundled;
# the dist SSR bundle references none of these virtual ids (Vite already
# inlined them as ./assets/* relative imports), so SSR is unaffected.
bun build vercel-entry.ts --target node \
  --external "#tanstack-*" \
  --external "tanstack-start-manifest:*" \
  --external "tanstack-start-*" \
  --outfile .vercel/output/functions/render.func/index.mjs

cat > .vercel/output/functions/render.func/.vc-config.json <<'JSON'
{ "runtime": "nodejs22.x", "handler": "index.mjs", "launcherType": "Nodejs", "supportsResponseStreaming": true }
JSON
# Cron: the BillSnap reminder run, once a day at 14:00 UTC.
# This repo deploys with `vercel deploy --prebuilt` (Build Output API), where
# Vercel reads `.vercel/output/config.json` — a root vercel.json is not part of
# that path, so the schedule is declared here, in the mechanism this repo
# already uses, rather than adding a second deployment path. The endpoint
# (/api/billsnap-reminder-run) is bearer-gated by CRON_SECRET, which Vercel
# sends automatically for cron invocations; with CRON_SECRET unset it 401s.
cat > .vercel/output/config.json <<'JSON'
{
  "version": 3,
  "routes": [ { "handle": "filesystem" }, { "src": "/(.*)", "dest": "/render" } ],
  "crons": [ { "path": "/api/billsnap-reminder-run", "schedule": "0 14 * * *" } ]
}
JSON

echo "done -> .vercel/output ready for: bunx vercel deploy --prebuilt"
