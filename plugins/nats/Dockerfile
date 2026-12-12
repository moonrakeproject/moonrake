FROM node:24-alpine

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev

COPY src ./src

ENV NODE_ENV=production
ENV PORT=8080
ENV HOST=0.0.0.0

USER node
EXPOSE 8080

CMD ["node", "src/server.ts"]
