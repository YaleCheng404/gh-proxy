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
METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]
HEALTH_TEXT = "GitHub Proxy is running."
FORBIDDEN_TEXT = "Forbidden: Invalid resource target."
PUBLIC_DIR = Path(__file__).resolve().parent.parent / "public"
SITE = json.loads((PUBLIC_DIR.parent / "site.json").read_text(encoding="utf-8"))
SITE_ORIGIN = SITE["origin"]
PUBLIC_PAGES = {unquote(path): filename for path, filename in SITE["pages"].items()}
ROBOTS_TEXT = f"User-agent: *\nAllow: /\n\nSitemap: {SITE_ORIGIN}/sitemap.xml\n"
SITEMAP_XML = (
    '<?xml version="1.0" encoding="UTF-8"?>\n'
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
    + "".join(f"  <url><loc>{escape(SITE_ORIGIN + path)}</loc></url>\n" for path in SITE["pages"])
    + "</urlset>\n"
)

IP_WINDOW_SECONDS = 60
IP_MAX_REQUESTS = 10
GLOBAL_WINDOW_SECONDS = 1
GLOBAL_MAX_REQUESTS = 5
MAX_FILE_SIZE = 100 * 1024 * 1024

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
    "cf-connecting-ip",
    "cf-ipcountry",
    "connection",
    "cookie",
    "forwarded",
    "host",
    "origin",
    "proxy-authorization",
    "referer",
    "transfer-encoding",
    "true-client-ip",
    "upgrade",
    "x-forwarded-for",
    "x-forwarded-host",
    "x-forwarded-proto",
    "x-real-ip",
}
RESPONSE_HEADERS_TO_DROP = {
    "clear-site-data",
    "content-security-policy-report-only",
    "set-cookie",
    "transfer-encoding",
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
    _prune(_global_requests, GLOBAL_WINDOW_SECONDS, now)
    if len(_global_requests) >= GLOBAL_MAX_REQUESTS:
        return False

    for key, bucket in list(_per_ip_requests.items()):
        _prune(bucket, IP_WINDOW_SECONDS, now)
        if not bucket:
            del _per_ip_requests[key]
    bucket = _per_ip_requests.setdefault(ip, deque())
    if len(bucket) >= IP_MAX_REQUESTS:
        return False
    _global_requests.append(now)
    bucket.append(now)
    return True


def reset_rate_limits() -> None:
    _per_ip_requests.clear()
    _global_requests.clear()


def is_too_large(content_length: str | None) -> bool:
    return bool(content_length and re.fullmatch(r"[0-9]+", content_length) and float(content_length) > MAX_FILE_SIZE)


@app.api_route("/", methods=["GET", "HEAD"])
async def index(request: Request, q: str | None = None):
    target = (q or "").strip()
    if target:
        return RedirectResponse(f"{str(request.base_url).rstrip('/')}/{target.lstrip('/')}", 301)
    return FileResponse(PUBLIC_DIR / PUBLIC_PAGES["/"])


@app.api_route("/healthz", methods=["GET", "HEAD"])
async def health(request: Request):
    return PlainTextResponse("" if request.method == "HEAD" else HEALTH_TEXT)


@app.api_route("/sitemap.xml", methods=["GET", "HEAD"])
async def sitemap():
    return Response(SITEMAP_XML, media_type="application/xml")


@app.api_route("/robots.txt", methods=["GET", "HEAD"])
async def robots():
    return PlainTextResponse(ROBOTS_TEXT)


@app.api_route("/index.html", methods=["GET", "HEAD"])
async def homepage():
    return FileResponse(PUBLIC_DIR / "index.html")


@app.api_route("/github.svg", methods=["GET", "HEAD"])
async def icon():
    return FileResponse(PUBLIC_DIR / "github.svg")


@app.api_route("/{raw_target:path}", methods=METHODS)
async def handler(request: Request, raw_target: str):
    if request.method in {"GET", "HEAD"}:
        page = PUBLIC_PAGES.get(f"/{raw_target}")
        if page:
            return FileResponse(PUBLIC_DIR / page)

    if not allow_request(client_ip(request)):
        return PlainTextResponse("Too Many Requests", 429, headers={"retry-after": "1"})
    if is_too_large(request.headers.get("content-length")):
        return PlainTextResponse("Request Entity Too Large", 413)
    if request.method == "OPTIONS" and "access-control-request-headers" in request.headers:
        return preflight(request)

    target_url = parse_target(raw_target, request.url.query)
    if not target_url or not is_allowed(target_url):
        return PlainTextResponse(FORBIDDEN_TEXT, 403)
    if target_url.host == "github.com":
        path = target_url.path
        download_path = BLOB_PATH.sub(r"\1raw/", path)
        if download_path != path:
            target_url = target_url.copy_with(path=download_path)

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


def _host_matches(host: str, pattern: str) -> bool:
    if pattern.startswith("*."):
        return host.endswith(pattern[1:])
    return host == pattern


def is_allowed(url: httpx.URL) -> bool:
    return url.scheme == "https" and url.port in {None, 443} and any(
        any(_host_matches(url.host, pattern) for pattern in hosts) and path.match(url.path)
        for hosts, path in HOST_PATTERNS
    )


async def proxy(request: Request, target: httpx.URL, redirects: int = 0) -> Response:
    client = request.app.state.client
    request_headers = {
        key: value
        for key, value in request.headers.items()
        if key.lower() not in REQUEST_HEADERS_TO_DROP
    }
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
    headers.update({
        "access-control-allow-origin": "*",
        "access-control-expose-headers": "*",
    })
    if request.method == "HEAD":
        await response.aclose()
        return Response(status_code=response.status_code, headers=headers)
    return StreamingResponse(
        response.aiter_raw(),
        status_code=response.status_code,
        headers=headers,
        background=BackgroundTask(response.aclose),
    )


def preflight(request: Request) -> Response:
    return Response(status_code=204, headers={
        "access-control-allow-origin": "*",
        "access-control-allow-methods": ",".join(METHODS),
        "access-control-allow-headers": request.headers.get("access-control-request-headers", "*"),
        "access-control-max-age": "1728000",
    })
