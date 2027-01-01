# Node.js 22 base image for Apify Actors (no browser needed; plain HTTP only).
FROM apify/actor-node:22

COPY --chown=myuser:myuser package*.json ./

RUN npm --quiet set progress=false \
    && npm ci --include=dev --omit=optional \
    && echo "Installed NPM packages:" \
    && (npm list --include=dev --all || true) \
    && echo "Node.js version:" \
    && node --version \
    && echo "NPM version:" \
    && npm --version

COPY --chown=myuser:myuser . ./

RUN npm run build \
    && npm prune --omit=dev

CMD ["node", "dist/main.js"]
