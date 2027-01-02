# gh-proxy

GitHub 资源代理，支持 Cloudflare Workers 和 FastAPI/Docker 部署。在首页粘贴链接，或在原链接前加上代理地址。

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

`/robots.txt` 指向 `/sitemap.xml`。站点地图使用 `site.json` 中的规范域名和页面路径。

## Cloudflare Workers

使用 Node.js 26 LTS 和 npm 12（版本见 `.node-version` 和 `package.json`）。

```bash
npm ci
npm run dev
```

通过 `npm run deploy` 部署。首页 `Link` 响应头指向 `/.well-known/api-catalog`、`/openapi.json`、`/api-docs.md` 和 `/auth.md`。

## Python / Docker

使用 Python 3.15 创建并激活虚拟环境（Windows PowerShell：`.venv\Scripts\Activate.ps1`；Linux/macOS：`source .venv/bin/activate`）。

```bash
python -m venv .venv
python -m pip install -r requirements.txt
python -m uvicorn app.main:app --host 127.0.0.1 --port 8000
```

```bash
docker build -t gh-proxy .
docker run -d --name gh-proxy -p 80:80 --restart=always gh-proxy
```

## 限制

- 每 IP 每分钟 10 次，每进程或 Worker 实例每秒 5 次，超限返回 `429`。站点页面、元数据和健康检查免限流。
- 请求或上游响应的 `Content-Length` 声明超过 100 MiB 时返回 `413`。
- 服务端最多跟随 3 次 GitHub 官方下载域名重定向。白名单资源重定向会改写为代理链接，其它地址交由客户端处理。
- 首次上游请求保留 `Authorization`，服务端跟随下载重定向时移除。Cookie、代理认证和客户端转发头不会传给上游。

## 测试

```bash
npm test
npm run check
npm run bench
python -m unittest discover -s tests -p "test_*.py"
python -m pip check
```

压测红线使用进程内 Mock 上游对比 [bench/baseline.json](bench/baseline.json)：任一核心场景吞吐下降超过 15%，或 P95 延迟升高超过 20%（且高于 5 µs 噪声下限）时返回非零退出码。可通过 `npm run bench:update` 更新基线，或运行 `node bench/run.mjs --compare-ref <git-ref>` 执行同机 A/B 对比（CI 中 PR 自动对比 base 分支）。

[MIT License](LICENSE)
