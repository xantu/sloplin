FROM node:22-alpine AS build

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY index.html tsconfig.json ./
COPY src ./src
COPY test ./test
RUN npm test && npm run build

FROM mcr.microsoft.com/playwright:v1.56.1-noble AS e2e
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY index.html tsconfig.json playwright.config.ts ./
COPY src ./src
COPY test ./test
RUN npm run build && npm run test:e2e

FROM nginxinc/nginx-unprivileged:alpine-slim

COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html

EXPOSE 8080
