FROM node:24-alpine@sha256:21f403ab171f2dc89bad4dd69d7721bfd15f084ccb46cdd225f31f2bc59b5c9a

WORKDIR /src
RUN corepack enable

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/plugin/package.json ./packages/plugin/
RUN pnpm install --frozen-lockfile --filter @moonrake/plugin

COPY tsconfig.json ./
COPY packages/plugin ./packages/plugin
RUN pnpm --filter @moonrake/plugin build

COPY e2e/fixtures/echo-plugin/package.json /app/
COPY e2e/fixtures/echo-plugin/src /app/src
RUN mkdir -p /app/node_modules/@moonrake /app/node_modules/.bin \
  && ln -s /src/packages/plugin /app/node_modules/@moonrake/plugin \
  && ln -s /src/packages/plugin/node_modules/zod /app/node_modules/zod \
  && chmod +x /src/packages/plugin/dist/serve-bin.js \
  && ln -s /src/packages/plugin/dist/serve-bin.js /app/node_modules/.bin/moonrake-serve

WORKDIR /app
USER 1000:1000
ENV NODE_ENV=production
ENV PORT=8080
ENV HOST=0.0.0.0

EXPOSE 8080

CMD ["./node_modules/.bin/moonrake-serve"]
