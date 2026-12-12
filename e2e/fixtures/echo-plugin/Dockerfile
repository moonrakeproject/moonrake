FROM node:24-alpine@sha256:21f403ab171f2dc89bad4dd69d7721bfd15f084ccb46cdd225f31f2bc59b5c9a

WORKDIR /src
RUN corepack enable

COPY . .
RUN pnpm install --frozen-lockfile --filter @moonrake/plugin --filter @moonrake/cli
RUN pnpm --filter @moonrake/plugin build && pnpm --filter @moonrake/cli build

RUN mkdir -p /app/node_modules/@moonrake \
  && cp -r /src/e2e/fixtures/echo-plugin/package.json /src/e2e/fixtures/echo-plugin/src /app/ \
  && ln -s /src/packages/plugin /app/node_modules/@moonrake/plugin \
  && ln -s /src/packages/plugin/node_modules/zod /app/node_modules/zod

WORKDIR /app
USER node
ENV NODE_ENV=production
ENV PORT=8080
ENV HOST=0.0.0.0

EXPOSE 8080

CMD ["node", "/src/packages/cli/dist/bin.js", "serve", "--dir", "/app"]
