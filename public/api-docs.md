# GitHub Accelerator Proxy API

Prefix a supported upstream URL with `https://github.sukii.net/`. Preserve the upstream path and query string. You can omit the upstream scheme.

```sh
curl https://github.sukii.net/api.github.com/repos/octocat/Hello-World
curl -L https://github.sukii.net/https://github.com/octocat/Hello-World/archive/refs/heads/master.zip
```

For GET requests, the homepage also accepts an encoded upstream URL in `/?q=<url>` and returns a redirect to its proxy URL.

## Supported targets

- GitHub releases, archives, file links, tags, and Git over HTTPS.
- Raw GitHub files, Gists, and the GitHub API.
- GitLab, GitHub Pages, GitLab Pages, and `git.io` links.

The proxy forwards the request method and generally returns the upstream status and body. Use `/healthz` to check the proxy itself. The proxy can return `403` for unsupported targets, `413` when a declared body size exceeds 100 MiB, `429` when the proxy rate limit is reached, and `502` when an upstream request fails.

For client integration, use the [OpenAPI document](/openapi.json) and the [agent authentication guide](/auth.md).
