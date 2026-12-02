# gh-proxy

GitHub 资源代理，支持 Cloudflare Workers 和 FastAPI/Docker 部署。在首页粘贴资源链接，或在原链接前加上代理地址。

```text
https://proxy.example.com/https://github.com/user/repo/archive/main.zip
https://proxy.example.com/https://raw.githubusercontent.com/user/repo/main/file.txt
```

```bash
git clone https://proxy.example.com/https://github.com/user/repo.git
```

## 支持范围

- GitHub Release、源码压缩包、单个文件、标签和 Git smart HTTP。
- `raw.githubusercontent.com`、`raw.github.com`、`gist.githubusercontent.com`、`gist.github.com`。
- `api.github.com`、`git.io`、`gitlab.com`、`gitlab.net`、`*.github.io`、`*.gitlab.io`。

链接可省略协议头。HTTP 自动升级为 HTTPS。GitHub 文件页 `/所有者/仓库/blob/…` 会自动转为对应的原始文件下载。项目文件夹不能直接下载。未列出的主机、非标准 HTTPS 端口和不匹配的 GitHub 路径返回 `403`。

首页接收 `/?q=<资源链接>`。健康检查地址为 `/healthz`。

`site.json` 的 `pages` 将公开页面的规范路径映射到 `public/` 下的文件。发布或移除页面时更新对应条目，重新部署后 `/sitemap.xml` 会同步更新。

## Cloudflare Workers

使用 Node.js 26 LTS 和 npm 12。具体版本见 `.node-version` 和 `package.json`。

```bash
npm ci
npm run dev
```

通过 `npm run deploy` 部署。首页和图标由 Workers Static Assets 提供。

Workers 首页的 `Link` 响应头指向 `/.well-known/api-catalog`、`/openapi.json`、`/api-docs.md` 和 `/auth.md`。

## Python / Docker

在仓库根目录用 Python 3.15 创建虚拟环境。

```bash
python -m venv .venv
```

Windows PowerShell 使用 `.venv\Scripts\Activate.ps1` 激活环境，Linux/macOS 使用 `source .venv/bin/activate`。

```bash
python -m pip install -r requirements.txt
python -m uvicorn app.main:app --host 127.0.0.1 --port 8000
```

容器内的服务监听 80 端口。

```bash
docker build -t gh-proxy .
docker run -d --name gh-proxy -p 80:80 --restart=always gh-proxy
```

## 限制

- 每 IP 每分钟 10 次，每进程或 Worker 实例每秒 5 次，超限返回 `429`。各实例独立计数。首页、静态资源和健康检查不计数。
- 大小检查只读取请求和上游响应的有效 `Content-Length`。声明值超过 100 MiB 时返回 `413`。
- 服务端最多跟随 3 次 GitHub 官方下载域名重定向。白名单资源重定向会改写为代理链接，其它地址交由客户端处理。
- 首次上游请求保留 `Authorization`，服务端跟随下载重定向时移除。Cookie、代理认证和客户端转发头不会传给上游。

## 测试

```bash
npm test
npm run check
python -m unittest discover -s tests -p "test_*.py"
python -m pip check
```

[MIT License](LICENSE)
