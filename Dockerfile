# syntax=docker/dockerfile:1

FROM oven/bun:1.4.2-alpine@sha256:d888c0ae6c86d7866ff10c5aafdd9077b36aee6455b33dd270fb93c0dd5cef6f AS base
WORKDIR /app

# The pinned Bun image contains vulnerable Alpine 3.22.5 OpenSSL, zlib, musl and BusyBox packages.
# Fetch the patched packages from versioned artifact paths and verify their
# checksums before installing them. Installing local artifacts with an empty
# repository file keeps the image independent of mutable APK indexes.
ARG TARGETARCH
RUN set -eux; \
	case "$TARGETARCH" in \
		amd64) \
			alpine_arch=x86_64; \
			busybox_sha256=24beea10e625112dce3cec6cfedffa016416e5ad6a24abb81ab90563fc814f05; \
			busybox_binsh_sha256=f6fba07eb9d3bcab3c7e07db5edf84241e2aca04064b4f28d113038bb230770d; \
			ssl_client_sha256=ed2258c6b66e253d6af00ebd863901f61bc7f69577fd4c1c7aaaeeab747f36ab; \
			libcrypto_sha256=762d658b351f5854816a2586af41b0f260797359208c29bf211aabf592829ae9; \
			libssl_sha256=15d086380f44305b1d40ebed3baeaa27985a7db03045dc0c0e3f586baac71da6; \
			zlib_sha256=a271d6491037f7037010ac98b40f7d2b81c733f425b20294ee771b6ed7571038; \
			musl_sha256=359890bc7c4dc5fee7a85192de60a471c987e4664767288578beca60a44db2c8; \
			musl_utils_sha256=0fb52d1d72f34cd69027258adca48db5d75b20872374c5f6bd00600f0279ddd6; \
			;; \
		arm64) \
			alpine_arch=aarch64; \
			busybox_sha256=895c2730bdc4197fb3d1da33b8727bb03e9a9df898f73af72e249595930b6cd3; \
			busybox_binsh_sha256=e49ab2f806786b4cacde3ce8c6bc21ce185272d505b7f89002f7a74e1fe096ae; \
			ssl_client_sha256=dcd5a53dfaa2b031a5f347b319c6067efd8466d14e14ffd2ef064442e971e929; \
			libcrypto_sha256=a22ab2d4e0413ea6ac2d2050b84c7ac609b581d1ecdb3abbc86a350c5fc37c64; \
			libssl_sha256=2a45d4a4023329815c6fc1c4a18ad59584f00b9cd82a8d64b90519b1034ab399; \
			zlib_sha256=279972bab4f817182d9617984880bc29471f1d3016f92265be10d71e6f95ca74; \
			musl_sha256=d616c430bcbe0bf452b7f6ea2669f2cad14e85644a7599f4f495115d021742ef; \
			musl_utils_sha256=70d21b7898d61993d528525c80c630077803e478727e00edb182d92bf6ac7395; \
			;; \
		*) echo "Unsupported TARGETARCH: $TARGETARCH" >&2; exit 1 ;; \
	esac; \
	base_url="https://dl-cdn.alpinelinux.org/alpine/v3.22/main/$alpine_arch"; \
	wget --no-verbose --output-document=/tmp/busybox.apk "$base_url/busybox-1.37.0-r21.apk"; \
	wget --no-verbose --output-document=/tmp/busybox-binsh.apk "$base_url/busybox-binsh-1.37.0-r21.apk"; \
	wget --no-verbose --output-document=/tmp/ssl_client.apk "$base_url/ssl_client-1.37.0-r21.apk"; \
	wget --no-verbose --output-document=/tmp/libcrypto3.apk "$base_url/libcrypto3-3.5.10-r0.apk"; \
	wget --no-verbose --output-document=/tmp/libssl3.apk "$base_url/libssl3-3.5.10-r0.apk"; \
	wget --no-verbose --output-document=/tmp/zlib.apk "$base_url/zlib-1.4-r0.apk"; \
	wget --no-verbose --output-document=/tmp/musl.apk "$base_url/musl-1.2.5-r13.apk"; \
	wget --no-verbose --output-document=/tmp/musl-utils.apk "$base_url/musl-utils-1.2.5-r13.apk"; \
	echo "$busybox_sha256  /tmp/busybox.apk" | sha256sum -c -; \
	echo "$busybox_binsh_sha256  /tmp/busybox-binsh.apk" | sha256sum -c -; \
	echo "$ssl_client_sha256  /tmp/ssl_client.apk" | sha256sum -c -; \
	echo "$libcrypto_sha256  /tmp/libcrypto3.apk" | sha256sum -c -; \
	echo "$libssl_sha256  /tmp/libssl3.apk" | sha256sum -c -; \
	echo "$zlib_sha256  /tmp/zlib.apk" | sha256sum -c -; \
	echo "$musl_sha256  /tmp/musl.apk" | sha256sum -c -; \
	echo "$musl_utils_sha256  /tmp/musl-utils.apk" | sha256sum -c -; \
	apk add --no-cache --repositories-file /dev/null /tmp/busybox.apk /tmp/busybox-binsh.apk /tmp/ssl_client.apk /tmp/libcrypto3.apk /tmp/libssl3.apk /tmp/zlib.apk /tmp/musl.apk /tmp/musl-utils.apk; \
	rm -f /tmp/busybox.apk /tmp/busybox-binsh.apk /tmp/ssl_client.apk /tmp/libcrypto3.apk /tmp/libssl3.apk /tmp/zlib.apk /tmp/musl.apk /tmp/musl-utils.apk

FROM base AS deps
COPY bun.lock package.json ./
COPY patches ./patches
RUN bun install --frozen-lockfile --production

FROM base AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV RATE_LIMIT_TELEMETRY_SPOOL_DIR=/var/lib/letletme-graphql/rate-limit-telemetry

ARG VCS_REVISION=unknown
ENV DEPLOY_SHA=${VCS_REVISION}
LABEL org.opencontainers.image.source="https://github.com/tonglam/letletme-graphql" \
	org.opencontainers.image.revision="${VCS_REVISION}"

COPY --from=deps --chown=bun:bun /app/package.json ./
COPY --from=deps --chown=bun:bun /app/bun.lock ./
COPY --from=deps --chown=bun:bun /app/node_modules ./node_modules
COPY --chown=bun:bun src ./src
COPY --chown=bun:bun scripts/check-database-execution.ts ./scripts/check-database-execution.ts
COPY --chown=bun:bun scripts/check-database-contract.ts ./scripts/check-database-contract.ts
COPY --chown=bun:bun scripts/check-redis-connectivity.ts ./scripts/check-redis-connectivity.ts
COPY --chown=bun:bun scripts/lib ./scripts/lib
COPY --chown=bun:bun scripts/rate-limit-report.ts ./scripts/rate-limit-report.ts
COPY --chown=bun:bun scripts/rate-limit-serving-process-check.ts ./scripts/rate-limit-serving-process-check.ts

RUN mkdir -p "$RATE_LIMIT_TELEMETRY_SPOOL_DIR" && \
	chown -R bun:bun "$RATE_LIMIT_TELEMETRY_SPOOL_DIR"

USER bun

EXPOSE 4000

CMD ["bun", "src/index.ts"]
