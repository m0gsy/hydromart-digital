# syntax=docker/dockerfile:1
# Multi-stage build for the Hydromart hr-service (HRIS Lite).

# >>> node-base (docker/node-base.Dockerfile; scripts/sync-node-base.mjs writes this) >>>
FROM node:22.24.0-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS node-base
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
# <<< node-base <<<

FROM node:22.24.0-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS builder
RUN apk add --no-cache openssl
# hr loads onnxruntime-node only through optionalRequire, for the in-process ArcFace engine.
# Production verifies faces through NEO. The package's install script also fetches GPU builds
# for linux x64, and this box has no GPU: measured on prod 2026-11-29, the CUDA provider alone
# was 260 MB of hr's 884 MB node_modules. face-service already skips it the same way.
ENV ONNXRUNTIME_NODE_INSTALL=skip
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/platform/package.json ./packages/platform/
COPY packages/access/package.json ./packages/access/
COPY services/hr-service/package.json ./services/hr-service/
COPY tsconfig.base.json ./
# CI-3: each service's `postinstall` runs this instead of `prisma generate` — it skips
# when the schema hash and CLI version already match what is on disk. It must land
# BEFORE `npm ci`, which is what runs postinstall.
COPY scripts/prisma-generate-if-stale.mjs ./scripts/
# M14: `prepare` on the shared packages calls this, and `npm ci` runs `prepare` — so it
# has to be here, above the install, exactly like the postinstall helper on the line up.
COPY scripts/build-shared-if-source.mjs ./scripts/
COPY services/hr-service/prisma ./services/hr-service/prisma
# BuildKit cache mount: every image bakes the whole monorepo, so a cold rebuild used to
# be N x a full `npm ci` download from Indonesia. The mount keeps the npm cache on the
# builder between images and between runs; it never lands in a layer, so images stay the
# same size. `npm ci` still deletes node_modules first, so builds remain reproducible.
# CI builds these in batches of three now (test/integration/run.mjs and the e2e job), so
# the first batch fills this cache and the rest read it — `--prefer-offline` then keeps
# them off the network altogether. Built all at once, each image pulling the whole
# workspace, they were N cold downloads in the same instant: that is what produced EEXIST
# in cacache's tmp dir, and then ECONNRESET and ETIMEDOUT on different services each time.
# sharing=locked stops concurrent writers; it does NOT serialise separate compose builds,
# which is why the batching is what actually removes the burst. The retry flags below are
# the last line of defence for whichever batch does have to fetch.
RUN --mount=type=cache,target=/root/.npm,sharing=locked npm ci --include-workspace-root --prefer-offline \
  --fetch-retries=5 --fetch-retry-mintimeout=10000 --fetch-retry-maxtimeout=120000
# M14. Everything above this line depends only on the lockfile and the package.json
# files, so it survives a change to packages/ and to this service's own source. `npm ci`
# used to sit BELOW `COPY packages/*`, so one line in @hydromart/platform invalidated it in
# all nineteen images, and a deploy touching packages/ took ~39 minutes.
#
# What made the move possible is `prepare` learning about the case, not a flag:
# `npm ci --ignore-scripts` was tried first and npm ran `prepare` anyway, dying on
# `TS5058 ... '../access/tsconfig.json'` (measured 2026-08-25). So `prepare` now compiles
# only when the source is present, and here it is not — the source arrives next, and the
# same `tsc` runs explicitly below.
#
# access first: platform imports it, and .dockerignore strips **/dist so nothing is prebuilt.
COPY packages/access ./packages/access
COPY packages/platform ./packages/platform
RUN npm run build --workspace @hydromart/access && npm run build --workspace @hydromart/platform
COPY services/hr-service ./services/hr-service
# CI-8: @hydromart/access and @hydromart/platform are ALREADY compiled at this point —
# `npm ci` runs their `prepare` scripts. Rebuilding them here compiled access three
# times and platform twice, in every one of the nineteen images.
RUN cd services/hr-service && npx prisma generate && npm run build
# CI-6: `npm prune --omit=dev` alone left three build-only trees in the runtime image.
# The Prisma CLI is the big one (26 MB): `prisma generate` runs in the builder above and
# the generated client lives under prisma/generated/, so the CLI is never loaded again —
# production migrations are run from the host by scripts/migrate-prod.sh, not in here.
# @types and typescript are declaration files a compiled image cannot require at all.
# Measured on order-service: 155 MB -> 126 MB of node_modules, and the whole app module
# graph still resolves. `npm prune --workspace` was tried first and changes nothing —
# npm computes the same tree with or without it.
# The mkdir keeps the COPY below valid for a service with no nested node_modules.
#
# onnxruntime-node also ships every platform's binaries (win32 134 MB, darwin 86 MB, measured
# 2026-11-29). The image needs one: linux at the architecture it is built for, kept exactly as
# before, so the optional engine behaves the same. That is the same pruning face-service does.
# The last two lines fail the build if a future onnxruntime-node fetches the GPU build again, or
# if the pruning ever takes the one library the image does need.
RUN npm prune --omit=dev \
  && rm -rf node_modules/prisma node_modules/.bin/prisma node_modules/@types node_modules/typescript \
    node_modules/onnxruntime-node/bin/napi-v*/darwin node_modules/onnxruntime-node/bin/napi-v*/win32 \
  && case "$(uname -m)" in \
       x86_64) rm -rf node_modules/onnxruntime-node/bin/napi-v*/linux/arm64 ;; \
       aarch64) rm -rf node_modules/onnxruntime-node/bin/napi-v*/linux/x64 ;; \
     esac \
  && if ls node_modules/onnxruntime-node/bin/napi-v*/linux/*/libonnxruntime_providers_cuda.so >/dev/null 2>&1; then echo "onnxruntime-node fetched its GPU build" >&2; exit 1; fi \
  && ls node_modules/onnxruntime-node/bin/napi-v*/linux/*/onnxruntime_binding.node >/dev/null \
  && mkdir -p /app/services/hr-service/node_modules

# The runtime starts from node-base: the production node_modules of the whole workspace, openssl,
# NODE_ENV and the `app` user are already in it. Only what belongs to this service is copied here.
FROM node-base AS runtime
# CI-7: only the compiled output and its manifest. The runtime never reads the shared
# packages' src/, test/ or tsconfigs, and shipping them put source in a production image.
COPY --from=builder --chown=app:app /app/packages/access/dist ./packages/access/dist
COPY --from=builder --chown=app:app /app/packages/access/package.json ./packages/access/
COPY --from=builder --chown=app:app /app/packages/platform/dist ./packages/platform/dist
COPY --from=builder --chown=app:app /app/packages/platform/package.json ./packages/platform/
COPY --from=builder --chown=app:app /app/services/hr-service/dist ./services/hr-service/dist
COPY --from=builder --chown=app:app /app/services/hr-service/prisma ./services/hr-service/prisma
COPY --from=builder --chown=app:app /app/services/hr-service/package.json ./services/hr-service/
# The attendance photo stamp is SVG text drawn by sharp. Alpine ships no fonts, and without one the
# date and address come out as nothing, so the build renders a line and fails if it is blank.
USER root
RUN apk add --no-cache fontconfig ttf-dejavu font-roboto \
  && cd /app && node -e "require('sharp')(Buffer.from('<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"300\" height=\"60\"><text x=\"4\" y=\"45\" font-family=\"Roboto\" font-size=\"40\" fill=\"#fff\">14 Des 2026</text></svg>')).flatten({background:'#000'}).stats().then((s) => { if (!(s.channels[0].max > 200)) throw new Error('the photo stamp font does not render'); })"
USER app
WORKDIR /app/services/hr-service
EXPOSE 3018
CMD ["node", "dist/src/main.js"]
