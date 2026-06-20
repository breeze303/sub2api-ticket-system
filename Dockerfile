FROM node:24-bookworm-slim

WORKDIR /app

COPY package.json ./
COPY server.js ./
COPY src ./src
COPY public ./public

EXPOSE 8787

CMD ["npm", "start"]
