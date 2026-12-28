# syntax=docker/dockerfile:1
# Multi-stage build for the Hydromart face-service (the face embedder behind hr-service's
# fallback when NEO is down).
#
# Debian bookworm-slim, not alpine like the other services, in BOTH stages: onnxruntime-node
# ships glibc binaries only, and sharp's prebuilt libvips for glibc is the one the self-test
# below was measured with. No apt packages are needed — sharp brings its own libvips, ORT its
# own runtime, and the compose healthcheck that will run it can be `node -e fetch(...)`, so
# there is no curl to install either.

FROM node:22.24.0-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS builder
# The onnxruntime-node install script fetches GPU builds for linux x64; this is a CPU engine.
ENV ONNXRUNTIME_NODE_INSTALL=skip
WORKDIR /app
# The two models first, so this layer depends on the fetch script alone and stays cached
# through every code change. Pinned by sha256 to opencv_zoo's files at one commit, with
# opencv's Hugging Face mirror behind the LFS host — see the script for why not `ADD`.
COPY services/face-service/scripts/fetch-models.mjs /tmp/fetch-models.mjs
RUN node /tmp/fetch-models.mjs /app/models
COPY package.json package-lock.json ./
COPY packages/platform/package.json ./packages/platform/
COPY packages/access/package.json ./packages/access/
COPY services/face-service/package.json ./services/face-service/
COPY tsconfig.base.json ./
# Same install shape as every other image (see services/hr-service/Dockerfile for the why of
# each line): the helpers `npm ci` runs land first, the cache mount keeps downloads off the
# network between images, and the retries are the last line of defence.
COPY scripts/prisma-generate-if-stale.mjs ./scripts/
COPY scripts/build-shared-if-source.mjs ./scripts/
RUN --mount=type=cache,target=/root/.npm,sharing=locked npm ci --include-workspace-root --prefer-offline \
  --fetch-retries=5 --fetch-retry-mintimeout=10000 --fetch-retry-maxtimeout=120000
COPY packages/access ./packages/access
COPY packages/platform ./packages/platform
RUN npm run build --workspace @hydromart/access && npm run build --workspace @hydromart/platform
COPY services/face-service ./services/face-service
RUN cd services/face-service && npm run build

# The image is not built unless the pipeline, with these exact sharp and ORT binaries, still
# matches OpenCV's embeddings of the fixtures (cosine ≥ 0.99, same person ≥ 0.5, different
# people ≤ 0.3, no face found where there is none). See src/selftest.ts.
RUN cd services/face-service && node dist/src/selftest.js /app/models test/fixtures

# Runtime deps only. ORT carries every platform's binaries; this image needs one: linux, at
# the architecture it is being built for (amd64 in CI, arm64 on an ARM builder). The mkdir
# keeps the COPY below valid when the service has no nested node_modules.
RUN npm prune --omit=dev \
  && rm -rf node_modules/@types node_modules/typescript \
    node_modules/onnxruntime-node/bin/napi-v*/darwin node_modules/onnxruntime-node/bin/napi-v*/win32 \
  && case "$(uname -m)" in \
       x86_64) rm -rf node_modules/onnxruntime-node/bin/napi-v*/linux/arm64 ;; \
       aarch64) rm -rf node_modules/onnxruntime-node/bin/napi-v*/linux/x64 ;; \
     esac \
  && mkdir -p /app/services/face-service/node_modules

FROM node:22.24.0-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS runtime
ENV NODE_ENV=production
WORKDIR /app
# Debian security fixes this tag (debian 12.15; rebuilt 2026-12-09, measured 2026-12-18) does not carry yet, so the
# image we ship takes just these packages from bookworm-security. Each one goes away, with its
# .trivyignore entry, once the tag carries the fix:
#   CVE-2026-85091 (zlib gz_vacate, HIGH): zlib1g 1:1.2.13.dfsg-1+deb12u1.
#   CVE-2026-53613 (util-linux mount TOCTOU, HIGH): the util-linux packages, 2.38.1-5+deb12u4.
#   CVE-2026-136270 (glibc AT_SECURE OUTPUT_CHARSET, HIGH): libc6 and libc-bin, 2.36-9+deb12u15.
#   CVE-2026-150246 (shadow-utils LPE via AccountsService, HIGH): login and passwd, 1:4.13.1+dfsg1-0+deb12u1.
# --only-upgrade never installs anything new: a name that is not in the image is skipped.
RUN apt-get update && apt-get install -y --no-install-recommends --only-upgrade \
    zlib1g \
    bsdutils libblkid1 libmount1 libsmartcols1 libuuid1 mount util-linux util-linux-extra \
    libc6 libc-bin \
    login passwd \
  && rm -rf /var/lib/apt/lists/*
RUN groupadd --system app && useradd --system --gid app --no-create-home app
COPY --from=builder --chown=app:app /app/node_modules ./node_modules
COPY --from=builder --chown=app:app /app/packages/access/dist ./packages/access/dist
COPY --from=builder --chown=app:app /app/packages/access/package.json ./packages/access/
COPY --from=builder --chown=app:app /app/packages/platform/dist ./packages/platform/dist
COPY --from=builder --chown=app:app /app/packages/platform/package.json ./packages/platform/
COPY --from=builder --chown=app:app /app/services/face-service/node_modules ./services/face-service/node_modules
COPY --from=builder --chown=app:app /app/services/face-service/dist ./services/face-service/dist
COPY --from=builder --chown=app:app /app/services/face-service/package.json ./services/face-service/
# Read-only for the app user: the engine refuses anything but the pinned bytes anyway.
COPY --from=builder /app/models /app/models
USER app
WORKDIR /app/services/face-service
ENV FACE_MODEL_DIR=/app/models
EXPOSE 3019
CMD ["node", "dist/src/main.js"]
