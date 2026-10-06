# Build stage
FROM node:22-alpine AS build
WORKDIR /app

COPY package.json package-lock.json ./
# npm install (not ci): the lockfile omits transitive optional deps of the
# unused wasm rolldown fallback (@emnapi/core/runtime), which npm ci rejects.
# install respects pinned versions and tolerates that gap.
RUN npm install

COPY . .
RUN npm run build

# Serve stage
FROM nginxinc/nginx-unprivileged:alpine

COPY --from=build /app/dist /usr/share/nginx/html
COPY nginx.conf.template /etc/nginx/templates/default.conf.template

# Default target; override at runtime: -e IMMICH_URL=https://immich.example.com
ENV IMMICH_URL=http://immich-server:2283

EXPOSE 8080
