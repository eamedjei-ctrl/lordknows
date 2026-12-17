"""Lord Knows: the site and its CMS.

  /               the page, rendered from the database
  /checkout       pay for the bag (card details are entered on Paystack, not here)
  /admin          the admin dashboard (sign in required for its API)
  /api/site       the page content as JSON
  /api/auth/*     sign in / out
  /api/admin/*    the CMS API (create / edit / reorder / delete)
  /media/*        uploaded images (persistent volume)
  /*              static site files: CSS, JS, fonts, built-in images
"""
import base64
import hashlib
import re
from pathlib import Path

import logging

from fastapi import FastAPI, Request
from fastapi.responses import FileResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles
from starlette.middleware.trustedhost import TrustedHostMiddleware

from .config import settings
from .routers import admin, auth, checkout, public

ADMIN_DIR = Path(__file__).with_name("admin")
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")

MB = 1024 * 1024


class BodyLimit:
    """Refuse oversized request bodies before they're read into memory:
    photo uploads up to the upload limit, everything else 1 MB."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        limit = settings.max_upload_mb * MB + 64 * 1024 if scope["path"] == "/api/admin/media" else MB
        declared = dict(scope["headers"]).get(b"content-length")
        if declared is not None and (not declared.isdigit() or int(declared) > limit):
            return await self._refuse(send, 413 if declared.isdigit() else 400)
        seen, started = 0, False

        async def counted():
            nonlocal seen
            message = await receive()
            if message["type"] == "http.request":
                seen += len(message.get("body", b""))
                if seen > limit:
                    raise _TooLarge
            return message

        async def tracked(message):
            nonlocal started
            started = started or message["type"] == "http.response.start"
            await send(message)

        try:
            await self.app(scope, counted, tracked)
        except _TooLarge:
            if not started:
                await self._refuse(send, 413)

    @staticmethod
    async def _refuse(send, status):
        body = b'{"detail":"That request is too large."}' if status == 413 else b'{"detail":"Bad request."}'
        await send({"type": "http.response.start", "status": status,
                    "headers": [(b"content-type", b"application/json"), (b"content-length", str(len(body)).encode())]})
        await send({"type": "http.response.body", "body": body})


class _TooLarge(Exception):
    pass


docs = settings.api_docs
app = FastAPI(title="Lord Knows CMS", docs_url="/api/docs" if docs else None, redoc_url=None,
              openapi_url="/api/openapi.json" if docs else None)


def _inline_script_hashes() -> str:
    """CSP hashes for the page's small inline scripts (JSON data blocks don't run, so they're skipped)."""
    html = (Path(__file__).with_name("templates") / "index.html").read_text()
    out = []
    for attrs, body in re.findall(r"<script([^>]*)>(.*?)</script>", html, re.S):
        if "src=" in attrs or "application/json" in attrs:
            continue
        out.append("'sha256-" + base64.b64encode(hashlib.sha256(body.encode()).digest()).decode() + "'")
    return " ".join(out)


SITE_CSP = (
    "default-src 'self'; "
    f"script-src 'self' {_inline_script_hashes()}; "
    "style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; "
    "connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'"
)
app.include_router(public.router)
app.include_router(checkout.router)
app.include_router(auth.router)
app.include_router(admin.router)


@app.middleware("http")
async def security_headers(request: Request, call_next):
    response = await call_next(request)
    path = request.url.path
    if path.startswith(("/admin", "/api/admin", "/api/auth")):
        response.headers["X-Robots-Tag"] = "noindex, nofollow"
        response.headers["Cache-Control"] = "no-store"
        response.headers["X-Frame-Options"] = "DENY"
        response.headers["Referrer-Policy"] = "same-origin"
        response.headers["Cross-Origin-Opener-Policy"] = "same-origin"
        response.headers["Cross-Origin-Resource-Policy"] = "same-origin"
    elif path.startswith("/media/"):
        # uploads are only ever images; even if one were opened directly it can't run anything
        response.headers["Content-Security-Policy"] = "default-src 'none'; img-src 'self'; sandbox"
    elif "text/html" in response.headers.get("content-type", ""):
        response.headers["Content-Security-Policy"] = SITE_CSP
        response.headers["X-Frame-Options"] = "SAMEORIGIN"
        response.headers["Cross-Origin-Opener-Policy"] = "same-origin"
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("Referrer-Policy", "strict-origin-when-cross-origin")
    response.headers.setdefault("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()")
    if request.url.scheme == "https":
        response.headers["Strict-Transport-Security"] = "max-age=31536000; includeSubDomains"
    return response


# Outermost first: size limit, then (once the domain is set) only answer to your own host names.
if settings.allowed_hosts.strip():
    hosts = [h.strip() for h in settings.allowed_hosts.split(",") if h.strip()]
    app.add_middleware(TrustedHostMiddleware, allowed_hosts=[*hosts, "localhost", "127.0.0.1"])
app.add_middleware(BodyLimit)


@app.get("/admin", include_in_schema=False)
def admin_redirect():
    return RedirectResponse("/admin/")


@app.get("/admin/", include_in_schema=False)
def admin_app():
    return FileResponse(ADMIN_DIR / "index.html", headers={
        "Content-Security-Policy": "default-src 'self'; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; "
                                   "frame-ancestors 'none'; base-uri 'none'; form-action 'self'"})


app.mount("/admin/assets", StaticFiles(directory=ADMIN_DIR), name="admin")
settings.media_root.mkdir(parents=True, exist_ok=True)
app.mount("/media", StaticFiles(directory=settings.media_root), name="media")
# last: everything else is a static file from frontend/ (only that folder is exposed)
app.mount("/", StaticFiles(directory=settings.frontend_dir), name="static")
