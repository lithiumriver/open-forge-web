# syntax=docker/dockerfile:1

# Multi-stage build producing a small runtime image from Next.js standalone
# output. Target: a long-lived container host (Fly.io / Render / Cloud Run /
# ECS) that keeps SSE streams open without serverless timeouts (NF-02/NF-04).

# ---- Base -------------------------------------------------------------------
FROM node:22-alpine AS base
# Prisma needs OpenSSL / libc compat for its query engine on Alpine.
RUN apk add --no-cache libc6-compat openssl
WORKDIR /app

# ---- Dependencies -----------------------------------------------------------
FROM base AS deps
# Copy manifests + Prisma files first so the `postinstall` (prisma generate)
# step has the schema and config it needs, and to maximize layer caching.
COPY package.json package-lock.json ./
COPY prisma ./prisma
COPY prisma.config.ts ./
RUN npm ci

# ---- Build ------------------------------------------------------------------
FROM base AS builder
ENV NEXT_TELEMETRY_DISABLED=1
# Build-time PLACEHOLDER env. `next build` evaluates route modules to collect
# page data — including /api/auth/[...nextauth], which reads the required
# DB/Anthropic/AUTH_SECRET getters. SSO provider vars are optional (a provider
# is only constructed when its env is set), so no provider placeholders are
# needed here. These dummies only satisfy build-time evaluation; they never
# reach any service and are NOT in the runner stage (real values at runtime).
ENV ANTHROPIC_API_KEY=build-placeholder \
    DATABASE_URL=postgresql://build:build@localhost:5432/build \
    AUTH_SECRET=build-placeholder-secret-build-placeholder-secret
COPY --from=deps /app/node_modules ./node_modules
COPY . .
# The generated Prisma client (lib/generated/prisma) is .dockerignored and not
# committed, so regenerate it from the schema before building — otherwise
# `lib/db.ts`'s `./generated/prisma/client` import fails at `next build`.
RUN npx prisma generate
RUN npm run build

# ---- Runtime ----------------------------------------------------------------
FROM base AS runner
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=3000
ENV HOSTNAME=0.0.0.0

RUN addgroup --system --gid 1001 nodejs \
  && adduser --system --uid 1001 nextjs

# Standalone server bundle + static assets. `server.js` is emitted by Next.
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static
COPY --from=builder --chown=nextjs:nodejs /app/public ./public

USER nextjs
EXPOSE 3000

CMD ["node", "server.js"]
