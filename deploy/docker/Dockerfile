# SPDX-License-Identifier: AGPL-3.0-only
FROM node:26.15.1-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e

WORKDIR /app
ENV AGENT_DEPLOY_ROOT=/data
COPY . .
RUN node apps/scripts/export/verify-agent-public.cjs --strict-files \
    && AGENT_DEPLOY_PROFILE=example node deploy/install-profile \
    && install -d -m 0700 -o node -g node /data /run/wakeweave \
      "$AGENT_DEPLOY_ROOT/memory" "$AGENT_DEPLOY_ROOT/memory/folds" \
      "$AGENT_DEPLOY_ROOT/memory/cards" "$AGENT_DEPLOY_ROOT/memory/semantic" \
    && install -m 0600 -o node -g node deploy/selection.example.json "$AGENT_DEPLOY_ROOT/selection.json"

ENV AGENT_DEPLOY_PROFILE=/app/deploy/profiles/example/docker.cjs \
    AGENT_DEPLOY_SELECTION_FILE=${AGENT_DEPLOY_ROOT}/selection.json \
    CONSOLE_SUPERVISOR_SOCKET=/run/wakeweave/control.sock
USER node
VOLUME ["/data"]
EXPOSE 8787
HEALTHCHECK --interval=5s --timeout=3s --start-period=15s --retries=12 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8787/api/v1/session').then(r => { if (!r.ok) process.exitCode = 1 }).catch(() => { process.exitCode = 1 })"]
CMD ["node", "apps/supervisor/index.cjs"]
