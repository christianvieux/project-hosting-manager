ARG NODE_IMAGE=node:24-bookworm-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54
FROM ${NODE_IMAGE}
WORKDIR /opt/hello
COPY --chmod=0644 server.mjs .
USER 1000:1000
ENTRYPOINT ["node", "server.mjs"]
