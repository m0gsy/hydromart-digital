# syntax=docker/dockerfile:1
FROM node:22.24.0-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400
# The runtime layer every NestJS service image shares: the production node_modules of the whole
# workspace, installed once. scripts/sync-node-base.mjs copies everything below the syntax line
# into each service Dockerfile as its `node-base` stage (so a plain `docker build` of a service
# works), and images.yml builds THIS file once per lockfile change and hands the result to every
# service build as the `node-base` named context, which replaces that stage. Edit it here, then
# run `node scripts/sync-node-base.mjs`; scripts/check-node-base.mjs fails CI when a copy differs.
# The block is the Dockerfile text from the FROM line on, with ` AS node-base` added to FROM.
RUN apk add --no-cache openssl
# Alpine fixed busybox after node:22.24.0-alpine was built (CVE-2026-124747 in 1.38.0-r12; r13 is
# current); see .trivyignore. busybox is asked for by version: `apk upgrade` alone is a cached layer
# that keeps whatever it found the first time, and this way a build without the fix fails instead of shipping.
RUN apk add --no-cache "busybox>=1.38.0-r13" "busybox-binsh>=1.38.0-r13" "ssl_client>=1.38.0-r13"
# hr-service pulls in onnxruntime-node, whose install script fetches GPU builds for linux x64.
ENV ONNXRUNTIME_NODE_INSTALL=skip
ENV NODE_ENV=production
WORKDIR /app

COPY package.json package-lock.json ./
COPY packages/platform/package.json ./packages/platform/
COPY packages/access/package.json ./packages/access/
COPY services/admin-service/package.json ./services/admin-service/
COPY services/auth-service/package.json ./services/auth-service/
COPY services/crm-service/package.json ./services/crm-service/
COPY services/customer-service/package.json ./services/customer-service/
COPY services/dashboard-service/package.json ./services/dashboard-service/
COPY services/delivery-service/package.json ./services/delivery-service/
COPY services/depot-service/package.json ./services/depot-service/
COPY services/forecast-service/package.json ./services/forecast-service/
COPY services/gateway-service/package.json ./services/gateway-service/
COPY services/hr-service/package.json ./services/hr-service/
COPY services/loyalty-service/package.json ./services/loyalty-service/
COPY services/order-service/package.json ./services/order-service/
COPY services/payment-service/package.json ./services/payment-service/
COPY services/payout-service/package.json ./services/payout-service/
COPY services/product-service/package.json ./services/product-service/
COPY services/promo-service/package.json ./services/promo-service/
COPY services/recommendation-service/package.json ./services/recommendation-service/
COPY services/referral-service/package.json ./services/referral-service/
# The two helpers `npm ci` runs as lifecycle hooks must exist, but with only package.json files
# here both do nothing and exit 0: `prepare` of access and platform finds no src/index.ts, and each
# service's `postinstall` finds no prisma/schema.prisma. The service images generate the Prisma
# client and compile the shared packages in their own builder stage.
COPY scripts/prisma-generate-if-stale.mjs ./scripts/
COPY scripts/build-shared-if-source.mjs ./scripts/
# Install and trim in ONE layer: a later `rm` would leave the files in the layer below. The Prisma
# CLI, @types and typescript are never loaded by a compiled service. ORT carries every platform's
# binaries and an image needs one: linux at the architecture it is built for.
RUN --mount=type=cache,target=/root/.npm,sharing=locked npm ci --include-workspace-root --omit=dev --prefer-offline \
  --fetch-retries=5 --fetch-retry-mintimeout=10000 --fetch-retry-maxtimeout=120000 \
  && rm -rf node_modules/prisma node_modules/.bin/prisma node_modules/@types node_modules/typescript \
    node_modules/onnxruntime-node/bin/napi-v*/darwin node_modules/onnxruntime-node/bin/napi-v*/win32 \
  && case "$(uname -m)" in \
       x86_64) rm -rf node_modules/onnxruntime-node/bin/napi-v*/linux/arm64 ;; \
       aarch64) rm -rf node_modules/onnxruntime-node/bin/napi-v*/linux/x64 ;; \
     esac

RUN addgroup -S app && adduser -S app -G app
# The base ends as the unprivileged user, the same user every image built on it runs as. The
# misconfiguration scan (trivy AVD-DS-0002) wants a non-root USER in every Dockerfile. The service
# runtime stages on top only COPY and set USER, WORKDIR and CMD, so nothing there needs root.
USER app
