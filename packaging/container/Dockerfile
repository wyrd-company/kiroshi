# syntax=docker/dockerfile:1
# Non-root foreground container image for Kiroshi (ghcr.io/wyrd-company/kiroshi).
# Installs the exact pinned @wyrd-company/kiroshi npm package and verifies its digest before install.
#
# Two build modes are supported:
#   1) Local candidate tarball (pre-publication / CI staging):
#        --build-arg KIROSHI_TARBALL=wyrd-company-kiroshi-0.1.0.tgz
#        --build-arg KIROSHI_TARBALL_SHA256=<64-hex>
#        --build-arg KIROSHI_PACKAGE_INTEGRITY=sha512-...
#   2) Pinned npm registry install (isolated test registry or release registry):
#        --build-arg KIROSHI_VERSION=0.1.0
#        --build-arg KIROSHI_NPM_REGISTRY=https://registry.npmjs.org
#        --build-arg KIROSHI_PACKAGE_INTEGRITY=sha512-...

FROM node:26.14.0-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c

ARG KIROSHI_VERSION=""
ARG KIROSHI_REVISION=""
ARG KIROSHI_TARBALL=""
ARG KIROSHI_TARBALL_SHA256=""
ARG KIROSHI_PACKAGE_INTEGRITY=""
ARG KIROSHI_NPM_REGISTRY="https://registry.npmjs.org"

LABEL org.opencontainers.image.title="Kiroshi" \
      org.opencontainers.image.description="Kiroshi plugin-host and signed frontend service for T3 Code Desktop" \
      org.opencontainers.image.source="https://github.com/wyrd-company/kiroshi" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.version="${KIROSHI_VERSION}" \
      org.opencontainers.image.revision="${KIROSHI_REVISION}" \
      io.wyrd.kiroshi.npm.version="${KIROSHI_VERSION}" \
      io.wyrd.kiroshi.npm.integrity="${KIROSHI_PACKAGE_INTEGRITY}"

# Create dedicated non-root user, private persistent state directory, and default /etc/kiroshi/config.yml.
RUN groupadd --gid 10001 kiroshi \
    && useradd --uid 10001 --gid 10001 --home-dir /var/lib/kiroshi --shell /usr/sbin/nologin --create-home kiroshi \
    && chmod 0700 /var/lib/kiroshi \
    && mkdir -p /etc/kiroshi \
    && printf 'role: combined\nstate: /var/lib/kiroshi\norigin: http://127.0.0.1:3780\nlisten: 0.0.0.0:3780\n' > /etc/kiroshi/config.yml \
    && chmod 0644 /etc/kiroshi/config.yml

# Copy foreground entrypoint and candidate tarball staging directory.
COPY --chmod=0755 entrypoint.sh /usr/local/bin/kiroshi-entrypoint.sh
COPY candidate/ /tmp/kiroshi-candidate/

# Require and verify BOTH SHA-256 and SHA-512 SRI digests of the selected tarball before install
# in either local candidate tarball mode or pinned npm registry mode.
RUN set -eu; \
    if [ -z "${KIROSHI_TARBALL_SHA256}" ]; then \
      echo "ERROR: KIROSHI_TARBALL_SHA256 build arg is required to verify the candidate npm package." >&2; \
      exit 1; \
    fi; \
    if [ -z "${KIROSHI_PACKAGE_INTEGRITY}" ]; then \
      echo "ERROR: KIROSHI_PACKAGE_INTEGRITY build arg is required to verify the candidate npm package." >&2; \
      exit 1; \
    fi; \
    if [ -n "${KIROSHI_TARBALL}" ]; then \
      TARBALL="/tmp/kiroshi-candidate/${KIROSHI_TARBALL}"; \
      test -f "${TARBALL}"; \
    else \
      test -n "${KIROSHI_VERSION}"; \
      mkdir -p /tmp/kiroshi-pack; \
      cd /tmp/kiroshi-pack; \
      PACKED="$(npm pack --registry="${KIROSHI_NPM_REGISTRY}" "@wyrd-company/kiroshi@${KIROSHI_VERSION}" | tail -n 1)"; \
      TARBALL="/tmp/kiroshi-pack/${PACKED}"; \
      test -f "${TARBALL}"; \
    fi; \
    echo "${KIROSHI_TARBALL_SHA256}  ${TARBALL}" | sha256sum -c -; \
    node -e 'const fs=require("node:fs"),c=require("node:crypto"),[t,e]=process.argv.slice(1),a="sha512-"+c.createHash("sha512").update(fs.readFileSync(t)).digest("base64");if(a!==e){console.error("Package integrity mismatch: expected "+e+", got "+a);process.exit(1);}' "${TARBALL}" "${KIROSHI_PACKAGE_INTEGRITY}"; \
    npm install --global --omit=dev --ignore-scripts --no-audit --no-fund --registry="${KIROSHI_NPM_REGISTRY}" "${TARBALL}"; \
    rm -rf /tmp/kiroshi-candidate /tmp/kiroshi-pack /root/.npm; \
    test -x /usr/local/bin/kiroshi; \
    test -x /usr/local/bin/kiroshi-service

VOLUME ["/var/lib/kiroshi"]
EXPOSE 3780

USER 10001:10001
WORKDIR /var/lib/kiroshi

HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e 'const fs=require("node:fs"),cp=require("node:child_process"),out=cp.execFileSync("kiroshi-service",["config","show","--json"],{encoding:"utf8"}),cfg=JSON.parse(out).config,r=cfg.role||"combined";if(r==="agent"){const s=(cfg.agent&&cfg.agent.state)||cfg.state||"/var/lib/kiroshi";process.exit(fs.existsSync(s+"/agent-key.pem")?0:1);}const listen=cfg.listen||"0.0.0.0:3780",p=listen.split(":").pop(),pr=cfg.tls&&cfg.tls.cert?"https":"http",m=require("node:"+pr),req=m.get(pr+"://127.0.0.1:"+p+"/healthz",{rejectUnauthorized:false},res=>process.exit(res.statusCode===200?0:1));req.on("error",()=>process.exit(1));'

ENTRYPOINT ["/usr/local/bin/kiroshi-entrypoint.sh"]
