# GitHub Accelerator auth.md

This guide is for agents fetching GitHub and GitLab resources through `https://github.sukii.net`.

## Anonymous access

Request public resources directly without credentials or proxy registration.

```http
GET /api.github.com/repos/octocat/Hello-World HTTP/1.1
Host: github.sukii.net
```

## Upstream credential provisioning

For private REST API requests, provision credentials in the upstream account with permission to read the target resource.

- For GitHub, create a personal access token in [GitHub token settings](https://github.com/settings/personal-access-tokens). Send `Authorization: Bearer <github-token>` on the request whose upstream is `api.github.com`.
- For GitLab.com, create a personal access token in [GitLab token settings](https://gitlab.com/-/user_settings/personal_access_tokens). Send `Authorization: Bearer <gitlab-token>` on the request whose upstream is `gitlab.com/api/v4/...`.

Keep tokens in the request header and scope them to the intended upstream host. The proxy forwards the `Authorization` header on the initial upstream request and removes it when following download redirects itself. GitHub and GitLab manage token issuance and revocation.

See the [proxy API guide](/api-docs.md) for the URL format.
