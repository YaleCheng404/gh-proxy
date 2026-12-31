import json
import re
import time
from collections import deque
from contextlib import asynccontextmanager
from html import escape
from http.cookiejar import CookieJar, DefaultCookiePolicy
from pathlib import Path
from urllib.parse import unquote, urljoin

import httpx
from fastapi import FastAPI, Request, Response
from fastapi.responses import FileResponse, PlainTextResponse, RedirectResponse, StreamingResponse
from starlette.background import BackgroundTask

MAX_REDIRECTS = 3
MAX_FILE_SIZE = 100 * 1024 * 1024
METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]
FORBIDDEN_TEXT = "Forbidden: Invalid resource target."
PUBLIC_DIR = Path(__file__).resolve().parent.parent / "public"
SITE = json.loads((PUBLIC_DIR.parent / "site.json").read_text(encoding="utf-8"))
SITE_ORIGIN = SITE["origin"]
PUBLIC_FILES = {
    **{unquote(path): filename for path, filename in SITE["pages"].items()},
    "/index.html": "index.html",
    "/github.svg": "github.svg",
}
SITEMAP_XML = (
    '<?xml version="1.0" encoding="UTF-8"?>\n'
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
    + "".join(f"  <url><loc>{escape(SITE_ORIGIN + path)}</loc></url>\n" for path in SITE["pages"])
    + "</urlset>\n"
)
STATIC_RESPONSES = {
    "/healthz": ("GitHub Proxy is running.", "text/plain"),
    "/robots.txt": (f"User-agent: *\nAllow: /\n\nSitemap: {SITE_ORIGIN}/sitemap.xml\n", "text/plain"),
    "/sitemap.xml": (SITEMAP_XML, "application/xml"),
}

OWNER_REPO = r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+"
BLOB_PATH = re.compile(rf"^(/{OWNER_REPO}/)blob/")
HOST_PATTERNS = [
    (("github.com",), re.compile(rf"^/{OWNER_REPO}/(?:releases|archive|blob|raw|info|git-upload-pack|git-receive-pack|tags)(?:/|$)", re.I)),
    (("raw.githubusercontent.com", "raw.github.com"), re.compile(rf"^/{OWNER_REPO}/.+", re.I)),
    (("gist.githubusercontent.com", "gist.github.com"), re.compile(r"^/[A-Za-z0-9_.-]+/.+", re.I)),
    (("api.github.com", "git.io", "gitlab.com", "gitlab.net", "*.github.io", "*.gitlab.io"), re.compile(r"^/.+")),
]
REDIRECT_HOSTS = {
    "codeload.github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
    "github-releases.githubusercontent.com",
}
REQUEST_HEADERS_TO_DROP = {
    "cf-connecting-ip", "cf-ipcountry", "connection", "cookie", "forwarded", "host",
    "origin", "proxy-authorization", "referer", "transfer-encoding", "true-client-ip",
    "upgrade", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip",
}
RESPONSE_HEADERS_TO_DROP = {
    "clear-site-data", "content-security-policy-report-only", "set-cookie", "transfer-encoding",
}


@asynccontextmanager
async def lifespan(app: FastAPI):
    async with httpx.AsyncClient(
        limits=httpx.Limits(max_keepalive_connections=200, max_connections=1000),
        timeout=httpx.Timeout(15, read=60),
        follow_redirects=False,
        cookies=CookieJar(policy=DefaultCookiePolicy(allowed_domains=())),
    ) as client:
        app.state.client = client
        yield


app = FastAPI(lifespan=lifespan)

_per_ip_requests: dict[str, deque[float]] = {}
_global_requests: deque[float] = deque()


def _prune(timestamps: deque[float], window: float, now: float) -> None:
    while timestamps and timestamps[0] <= now - window:
        timestamps.popleft()


def client_ip(request: Request) -> str:
    forwarded = request.headers.get("x-forwarded-for")
    if forwarded:
        return forwarded.split(",")[0].strip()
    return request.client.host if request.client else "unknown"


def allow_request(ip: str, now: float | None = None) -> bool:
    now = time.monotonic() if now is None else now
    _prune(_global_requests, 1, now)
    if len(_global_requests) >= 5:
        return False

    for key, bucket in list(_per_ip_requests.items()):
        _prune(bucket, 60, now)
        if not bucket:
            del _per_ip_requests[key]
    bucket = _per_ip_requests.setdefault(ip, deque())
    if len(bucket) >= 10:
        return False
    _global_requests.append(now)
    bucket.append(now)
    return True


def reset_rate_limits() -> None:
    _per_ip_requests.clear()
    _global_requests.clear()


def is_too_large(content_length: str | None) -> bool:
    return bool(content_length and content_length.isascii() and content_length.isdigit() and int(content_length) > MAX_FILE_SIZE)


@app.api_route("/{raw_target:path}", methods=METHODS)
async def handler(request: Request, raw_target: str):
    path = f"/{raw_target}"
    if request.method in {"GET", "HEAD"}:
        if path == "/":
            target = request.query_params.get("q", "").strip()
            if target:
                return RedirectResponse(f"{str(request.base_url).rstrip('/')}/{target.lstrip('/')}", 301)
        static = STATIC_RESPONSES.get(path)
        if static:
            body, media_type = static
            return Response("" if request.method == "HEAD" else body, media_type=media_type)
        filename = PUBLIC_FILES.get(path)
        if filename:
            return FileResponse(PUBLIC_DIR / filename)

    if not allow_request(client_ip(request)):
        return PlainTextResponse("Too Many Requests", 429, headers={"retry-after": "1"})
    if is_too_large(request.headers.get("content-length")):
        return PlainTextResponse("Request Entity Too Large", 413)
    if request.method == "OPTIONS" and "access-control-request-headers" in request.headers:
        return Response(status_code=204, headers={
            "access-control-allow-origin": "*",
            "access-control-allow-methods": ",".join(METHODS),
            "access-control-allow-headers": request.headers["access-control-request-headers"],
            "access-control-max-age": "1728000",
        })

    target_url = parse_target(raw_target, request.url.query)
    if not target_url or not is_allowed(target_url):
        return PlainTextResponse(FORBIDDEN_TEXT, 403)
    if target_url.host == "github.com":
        target_url = target_url.copy_with(path=BLOB_PATH.sub(r"\1raw/", target_url.path))

    try:
        return await proxy(request, target_url)
    except httpx.RequestError:
        return PlainTextResponse("Bad Gateway: Target server error or timeout.", 502)


def parse_target(raw_target: str, query: str = "") -> httpx.URL | None:
    target = raw_target.strip()
    if not target or (re.match(r"^[a-z][a-z\d+.-]*:", target, re.I) and not re.match(r"^https?:", target, re.I)):
        return None
    target = re.sub(r"^https?:/*", "https://", target, count=1, flags=re.I)
    if not target.startswith("https://"):
        target = f"https://{target}"
    if query and "?" not in target:
        target = f"{target}?{query}"
    try:
        return httpx.URL(target)
    except httpx.InvalidURL:
        return None


def is_allowed(url: httpx.URL) -> bool:
    return url.scheme == "https" and url.port in {None, 443} and any(
        any(url.host.endswith(p[1:]) if p.startswith("*.") else url.host == p for p in hosts)
        and path.match(url.path)
        for hosts, path in HOST_PATTERNS
    )


async def proxy(request: Request, target: httpx.URL, redirects: int = 0) -> Response:
    client = request.app.state.client
    request_headers = {k: v for k, v in request.headers.items() if k.lower() not in REQUEST_HEADERS_TO_DROP}
    if redirects:
        request_headers.pop("authorization", None)
    content = request.stream() if request.method not in {"GET", "HEAD"} else None
    upstream = client.build_request(request.method, target, headers=request_headers, content=content)
    response = await client.send(upstream, stream=True)
    if is_too_large(response.headers.get("content-length")):
        await response.aclose()
        return PlainTextResponse("Request Entity Too Large", 413)

    headers = dict(response.headers)
    location = headers.get("location")
    redirect = parse_target(urljoin(str(target), location)) if location else None
    if redirect:
        if is_allowed(redirect):
            headers["location"] = f"/{redirect}"
        elif (
            redirects < MAX_REDIRECTS
            and request.method in {"GET", "HEAD"}
            and redirect.port in {None, 443}
            and redirect.host in REDIRECT_HOSTS
        ):
            await response.aclose()
            return await proxy(request, redirect, redirects + 1)
        else:
            headers["location"] = str(redirect)

    for header in RESPONSE_HEADERS_TO_DROP:
        headers.pop(header, None)
    headers.update({"access-control-allow-origin": "*", "access-control-expose-headers": "*"})
    if request.method == "HEAD":
        await response.aclose()
        return Response(status_code=response.status_code, headers=headers)
    return StreamingResponse(
        response.aiter_raw(),
        status_code=response.status_code,
        headers=headers,
        background=BackgroundTask(response.aclose),
    )
