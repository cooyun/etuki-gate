FROM node:22-alpine
WORKDIR /app
# Copy the whole published tree (see .dockerignore); optional folders no longer break the build.
COPY . .
RUN npm install --omit=dev --ignore-scripts --no-audit --no-fund && chown -R node:node /app
USER node
ENTRYPOINT ["node", "index.mjs"]
