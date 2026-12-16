# Mawica container image for Azure Container Apps (staging). Built on Linux x64 in CI so native modules (sharp/libvips, Prisma) match the runtime.
#   docker build --build-arg NEXT_PUBLIC_SITE_URL=https://<staging host> -t mawica-web .                 # web (target: runner)
#   docker build --target migrate -t mawica-migrate .                                                    # one-off migration job
#   docker build --target jobs -t mawica-jobs .                                                          # scheduled billing jobs (infra/staging/jobs.json)
# No secrets are baked in: runtime values come from Container Apps secrets (Key Vault references) and env vars.

# Official Docker image library/node, pulled from the AWS ECR Public mirror of Docker official images: anonymous Docker Hub pulls
# from GitHub-hosted runners were refused (auth.docker.io 429). Same image index digest as docker.io/library/node:24-bookworm-slim.
FROM public.ecr.aws/docker/library/node:24-bookworm-slim AS deps
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
# Prisma's migration engine needs OpenSSL, and verifies the database certificate against the system CA store (the slim image ships neither).
# The web runtime does not need them: node-postgres verifies with Node's bundled CA list (checked against the Azure server: trusted, TLS 1.3).
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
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

FROM public.ecr.aws/docker/library/node:24-bookworm-slim AS runner
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 HOSTNAME=0.0.0.0 PORT=8080
COPY --from=build --chown=node:node /app/.next/standalone ./
USER node
EXPOSE 8080
CMD ["node", "server.js"]

# Prisma migrations, run as a manually triggered Container Apps job inside the VNet (the database has no public endpoint).
FROM deps AS migrate
ENV NODE_ENV=production
USER node
CMD ["npx", "prisma", "migrate", "deploy"]

# Scheduled billing jobs (staging readiness I-5; infra/staging/jobs.json): the server modules run with tsx, exactly as
# `npm run billing:reconcile -- --scheduled` and `npm run billing:job -- <job>` do locally. No web server, no build output, no secrets:
# DATABASE_URL, RATE_LIMIT_SALT and STRIPE_SECRET_KEY come from Key Vault references on the job. The command is set by the job.
FROM deps AS jobs
COPY tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
RUN npx prisma generate
ENV NODE_ENV=production
USER node
CMD ["node_modules/.bin/tsx", "--conditions=react-server", "scripts/billing-job.mts"]
