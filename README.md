# Sloplin

- Browser-based Joplin client that connects directly to Joplin Server
- No separate backend or database
- 100% vibe coded, use at your own risk

## Docker

```yaml
services:
  sloplin:
    image: ghcr.io/xantu/sloplin:latest
    ports:
      - "8080:8080"
    restart: unless-stopped
```

Or

```sh
docker run -d --name sloplin --restart unless-stopped -p 8080:8080 ghcr.io/xantu/sloplin:latest
```

## Configuration

| Environment variable | Values |
| --- | --- |
| `JOPLIN_SERVER_URL` | Optional Joplin Server URL preset |
| `LOCK_SERVER_URL` | `true` hides the URL field, requires `JOPLIN_SERVER_URL` |

```yaml
environment:
  JOPLIN_SERVER_URL: https://joplin.example.com
  LOCK_SERVER_URL: "true"
```

On Joplin Server, make sure to allow the remote URL of Sloplin:

```text
CORS_ALLOWED_DOMAINS=https://sloplin.example.com
```

## Dependency maintenance

Dependabot checks npm dependencies, Docker base images, and GitHub Actions monthly. Security updates for supported dependencies can open pull requests independently of that schedule. Docker base-image vulnerabilities do not trigger Dependabot security pull requests.

The Playwright package and test image versions must match. Review and merge dependency updates before publishing a new image.