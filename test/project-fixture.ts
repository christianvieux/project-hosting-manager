import type { ProjectConfig } from '../src/config.ts';

export const projectFixture: ProjectConfig = {
  "id": "demo-website",
  "services": [
    {
      "id": "web",
      "repository": {
        "url": "https://example.invalid/owner/website",
        "commit": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      },
      "runtime": "nodejs24",
      "startup": [
        "node",
        "server.js"
      ],
      "port": 3000,
      "environment": {
        "NODE_ENV": "production",
        "PORT": "3000"
      },
      "health": {
        "method": "GET",
        "path": "/",
        "expectedStatus": 200,
        "intervalSeconds": 30,
        "timeoutSeconds": 2,
        "failureThreshold": 3
      },
      "volumes": []
    }
  ],
  "lifecycle": {
    "idleTimeoutMinutes": 20,
    "maxRuntimeMinutes": 60
  },
  "deployment": {
    "public": "blocked",
    "reason": "Reviewed fixture with public deployment blocked."
  }
};
