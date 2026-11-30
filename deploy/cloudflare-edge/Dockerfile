FROM node:22-bookworm-slim
WORKDIR /app
COPY app/package.json app/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY app/wasm ./wasm
COPY app/templates ./templates
COPY app/dist ./dist
ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=8080
# Do not point live Telnyx routing or voice.hikd.ai here until cutover is approved.
EXPOSE 8080
CMD ["node", "dist/cli-edge.js"]
