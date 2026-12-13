FROM node:24-bookworm-slim
WORKDIR /workspace
ENV NODE_ENV=production MEMORY_DB=/data/memory.sqlite MEMRIZE_CONTAINER=1
COPY --chmod=644 package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
 && node -e "require.resolve('@strands-agents/stash-linux-' + process.arch + '-gnu/bin/stash')" \
 && mkdir /data && chown node:node /data
COPY --chmod=755 src/ src/
COPY --chmod=755 public/ public/
USER node
EXPOSE 4317
HEALTHCHECK --interval=15s --timeout=5s --start-period=5s --retries=4 \
  CMD ["node","-e","fetch('http://127.0.0.1:4317/api/config').then(r=>{if(!r.ok)process.exit(1)})"]
CMD ["node","src/start.js"]
