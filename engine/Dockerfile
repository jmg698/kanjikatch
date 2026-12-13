# KanjiKatch engine. One process, one data directory.
#
#   docker build -t kanjikatch .
#   docker run -p 127.0.0.1:8787:8787 -v kanjikatch-data:/data \
#     -e KK_PUBLIC_URL=https://your-address -e KK_PASSWORD=... kanjikatch
FROM node:24-slim

WORKDIR /app
COPY package.json package-lock.json ./
# Node runs the TypeScript sources directly, so the compiler and type packages stay out of the image.
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY src ./src

# Everything that must survive a restart lives in /data: the learner file,
# sign-in state, and the dictionary, which is downloaded on first start.
ENV NODE_ENV=production \
    KK_DATA_DIR=/data \
    KK_HOST=0.0.0.0 \
    PORT=8787 \
    KK_AUTO_PACK=1
VOLUME /data
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"

CMD ["node", "--disable-warning=ExperimentalWarning", "src/bin/http.ts"]
