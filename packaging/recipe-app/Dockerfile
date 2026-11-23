FROM node:24-bookworm-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54
WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm ["npm", "ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"]
COPY controllers/ controllers/
COPY middleware/ middleware/
COPY models/ models/
COPY public/ public/
COPY routes/ routes/
COPY views/ views/
COPY recipe.cjs ./
USER 1000:1000
EXPOSE 8080
ENTRYPOINT ["node", "recipe.cjs"]
