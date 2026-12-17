# Mawica container image for Azure Container Apps (staging). Built on Linux x64 in CI so native modules (sharp/libvips, Prisma) match the runtime.
#   docker build --build-arg NEXT_PUBLIC_SITE_URL=https://<staging host> -t mawica-web .                 # web (target: runner)
#   docker build --target migrate -t mawica-migrate .                                                    # one-off migration job
#   docker build --target jobs -t mawica-jobs .                                                          # scheduled billing jobs (infra/staging/jobs.json)
# No secrets are baked in: runtime values come from Container Apps secrets (Key Vault references) and env vars.

# Official Docker image library/node, pulled from the AWS ECR Public mirror of Docker official images: anonymous Docker Hub pulls
# from GitHub-hosted runners were refused (auth.docker.io 429). PINNED by image index digest (multi-arch: linux/amd64, arm64, ppc64le;
# CI and Azure build and run linux/amd64), identical to docker.io/library/node:24-bookworm-slim at pinning (verified 18 Dec 2026).
# The three FROM lines below use the same reference (tests/pg2d-container-images.test.ts). Updating it is a reviewed change: see
# docs/security.md "Container base image updates" (the GnuTLS scan exception is bound to this image's library and must be re-verified).
# Base with OpenSSL and the system CA store: Prisma's migration engine needs OpenSSL and verifies the database certificate against the
# system CA store (the slim image ships neither). The web runtime and the scheduled jobs do not need them: node-postgres and the Stripe
# SDK verify with Node's bundled CA list (checked against the Azure server: trusted, TLS 1.3).
FROM public.ecr.aws/docker/library/node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS tls-base
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*

# Full dependency install from package-lock.json (development dependencies included). Used by the build stage and as the SOURCE of the
# runtime closures below; never shipped as is.
FROM tls-base AS deps
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY package.json package-lock.json prisma.config.ts ./
COPY prisma ./prisma
COPY src/lib/db-guard.ts ./src/lib/db-guard.ts
RUN npm ci --no-audit --no-fund

FROM deps AS build
COPY . .
# Standard video cards are Git LFS objects: refuse to build an image that would ship LFS pointer files instead of playable MP4s
# (the checkout must fetch LFS content: actions/checkout lfs: true, or git lfs pull locally). docs/standard-video-cards/GIT-LFS.md
RUN if [ -d public/art/cards/video ]; then \
      bad=$(find public/art/cards/video -name '*.mp4' -size -2k -exec grep -l '^version https://git-lfs' {} + 2>/dev/null || true); \
      if [ -n "$bad" ]; then echo "Git LFS pointer files instead of video (run git lfs pull):"; echo "$bad"; exit 1; fi; \
    fi
# NEXT_PUBLIC_SITE_URL is inlined into pages at build time, so each environment gets its own build.
ARG NEXT_PUBLIC_SITE_URL
# 1 = staging/preview build: X-Robots-Tag noindex, robots.txt disallows all, empty sitemap. Unset for production.
ARG MAWICA_NOINDEX=""
# "staging" = staging build: pages that differ on staging (the staging sandbox purchase path, C-2) are rendered per request instead of
# prerendered. The runtime value on the container must match (app.json sets MAWICA_DEPLOY_ENV=staging). Unset for production.
ARG MAWICA_DEPLOY_ENV=""
ENV NEXT_PUBLIC_SITE_URL=$NEXT_PUBLIC_SITE_URL NODE_ENV=production
# Build-time placeholders only, scoped to this RUN (not ARG/ENV, so not in the image config or later layers). `next build` imports the
# route modules to collect page data, and src/lib/auth.ts requires BETTER_AUTH_SECRET at import; nothing connects or signs during the
# build. Real values come from Azure Key Vault at runtime. Same shape as the CI dummies (.github/workflows/ci.yml).
RUN DATABASE_URL="postgresql://build:build@127.0.0.1:5433/build" RATE_LIMIT_SALT="build-time-placeholder-only" \
    BETTER_AUTH_SECRET="build-time-placeholder-not-a-secret-000000" WELCOME_PEPPER="build-time-placeholder-not-a-pepper-000000" \
    MAWICA_DEPLOY_ENV="$MAWICA_DEPLOY_ENV" \
    MAWICA_NOINDEX="$MAWICA_NOINDEX" npm run build \
 && mkdir -p .next/standalone/.next/static && cp -r .next/static/. .next/standalone/.next/static/ \
 && mkdir -p .next/standalone/public && cp -r public/. .next/standalone/public/ \
 && MAWICA_DEPLOY_ENV="$MAWICA_DEPLOY_ENV" npx tsx scripts/video-media-prune.mts .next/standalone/public

FROM public.ecr.aws/docker/library/node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS runner
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 HOSTNAME=0.0.0.0 PORT=8080
COPY --from=build --chown=node:node /app/.next/standalone ./
USER node
EXPOSE 8080
CMD ["node", "server.js"]

# PG2D: the migrate and jobs images ship only their runtime dependency closure (scripts/docker/runtime-closure.mjs): the packages their
# entry points import plus those packages' declared dependencies, copied unmodified from the lockfile install above and checked against
# package-lock.json. Nothing is installed and then deleted: the final stages start from a clean base and receive only the closure.

# Migrate closure: the Prisma CLI (prisma migrate deploy) and its declared dependency tree, with its schema engine.
FROM deps AS migrate-deps
COPY scripts/docker/runtime-closure.mjs ./scripts/docker/runtime-closure.mjs
RUN node scripts/docker/runtime-closure.mjs --out /out --package prisma --bin prisma

# Jobs closure: what the scheduled billing jobs and the operator CLI import (scripts/billing-job.mts, scripts/billing-reconcile.mts,
# scripts/ops.mts, following tsconfig paths and literal dynamic imports, react-server conditions as at runtime), plus tsx, which runs them.
FROM deps AS jobs-deps
COPY tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
RUN npx prisma generate \
 && node scripts/docker/runtime-closure.mjs --out /out --conditions react-server \
      --entry scripts/billing-job.mts --entry scripts/billing-reconcile.mts --entry scripts/ops.mts --package tsx --bin tsx

# Prisma migrations, run as a manually triggered Container Apps job inside the VNet (the database has no public endpoint).
FROM tls-base AS migrate
WORKDIR /app
COPY --from=migrate-deps /out/node_modules ./node_modules
COPY --from=migrate-deps /out/runtime-closure.json ./runtime-closure.json
COPY package.json prisma.config.ts ./
COPY prisma ./prisma
COPY src/lib/db-guard.ts ./src/lib/db-guard.ts
ENV NODE_ENV=production
USER node
CMD ["npx", "prisma", "migrate", "deploy"]

# Scheduled billing jobs (staging readiness I-5; infra/staging/jobs.json): the server modules run with tsx, exactly as
# `npm run billing:reconcile -- --scheduled` and `npm run billing:job -- <job>` do locally. No web server, no build output, no secrets:
# DATABASE_URL, RATE_LIMIT_SALT and STRIPE_SECRET_KEY come from Key Vault references on the job. The job's command stays
# node_modules/.bin/tsx --conditions=react-server <script> (infra/staging/jobs.json, infra/production/billing.json).
FROM public.ecr.aws/docker/library/node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS jobs
WORKDIR /app
COPY --from=jobs-deps /out/node_modules ./node_modules
COPY --from=jobs-deps /out/runtime-closure.json ./runtime-closure.json
COPY package.json tsconfig.json ./
COPY --from=jobs-deps /app/src ./src
COPY scripts ./scripts
ENV NODE_ENV=production
USER node
CMD ["node_modules/.bin/tsx", "--conditions=react-server", "scripts/billing-job.mts"]
