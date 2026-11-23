# Recipe local acceptance

Use Node.js 24 and a local Linux Docker Engine with BuildKit. The build uses
the tracked [source pin](source.json), [file allowlist](files.json),
[application patch](application.patch), and npm lockfile. It disables npm
lifecycle scripts and runs the image as UID and GID 1000.

```sh
recipe_image=$(node packaging/recipe-app/build.mjs)
docker pull --platform linux/amd64 mongo@sha256:479e85ced54ffb8a40dade1dcde2da2a9ae858515b9415e9cc54bfb8f0575d01
node packaging/recipe-app/verify.mjs "$recipe_image"
```

The runner uses disposable MongoDB on a Docker-internal network. It checks
the app through the PHM forwarding code at `/app`, recreates both containers
to verify persistence, and removes the containers, network, and volume.

Use `build.mjs --archive` to retain the checksum-addressed archive under
`.phm/recipe-artifacts/`. The public Recipe deployment is blocked pending
review and approval of app selection, scoped secret retrieval, and durable
MongoDB access.
