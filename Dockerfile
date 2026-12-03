FROM node:20-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY bin bin
COPY src src
ENV HW_DATA_DIR=/data
VOLUME /data
USER node
EXPOSE 8883 1883
CMD ["node", "bin/hw-bridge.js", "start"]
