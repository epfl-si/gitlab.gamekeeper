# Zero runtime dependencies — and no build step either: node ≥24 strips
# the TypeScript types natively at startup, so the image ships the same
# .ts sources you read in the repo. The devDependencies (typescript,
# @types/node) exist for the CI typecheck and never enter this image;
# package.json rides along only so the module system stays explicit.
FROM node:24-alpine

WORKDIR /app

COPY package.json ./
COPY src ./src

# The official node image's non-root user. The service account token and
# CA cert are world-readable, which is all the program needs.
USER node

ENTRYPOINT ["node", "src/index.ts"]
