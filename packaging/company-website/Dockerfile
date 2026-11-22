FROM node:24-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN ["npm", "ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"]
COPY . .
USER node
ENTRYPOINT ["node"]
