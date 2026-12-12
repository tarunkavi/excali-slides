# Production image. Build:  docker build -t excali-slides .
# Run:  docker run -p 4173:4173 -v "$HOME/Documents/Slides:/data" -e SLIDES_PASSWORD=change-me excali-slides
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY index.html vite.config.js ./
COPY src src
COPY server server
RUN npm run build

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=4173 SLIDES_DIR=/data
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist dist
COPY bin bin
COPY server server
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 4173
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:4173/healthz >/dev/null || exit 1
CMD ["node", "bin/excali-slides.js"]
