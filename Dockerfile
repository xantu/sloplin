FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS build

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY index.html tsconfig.json ./
COPY public ./public
COPY src ./src
COPY test ./test
RUN npm test && npm run build

FROM mcr.microsoft.com/playwright:v1.66.1-noble@sha256:6e51ecafc37cbc4a35e851b5610767561f89e7f0de7d2e91032b74a24f854199 AS e2e
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY index.html tsconfig.json playwright.config.ts ./
COPY public ./public
COPY src ./src
COPY test ./test
RUN npm run build && npm run test:e2e

FROM nginxinc/nginx-unprivileged:alpine-slim@sha256:a8cb0f33d51fa107c96fd2bd3a71aaf564ec131e9d2bdf8700944f0ed8b170d7

COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --chmod=755 docker/configure-server.sh /docker-entrypoint.d/40-configure-server.sh
COPY --from=build /app/dist /usr/share/nginx/html

EXPOSE 8080
