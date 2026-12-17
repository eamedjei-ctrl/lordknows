"""Attacks the app should shrug off: script injection, hostile uploads,
cross-site requests, file-system escapes and information leaks."""
import re
from io import BytesIO

from PIL import Image

XSS = '"><script>alert(1)</script><img src=x onerror=alert(2)>'


def test_public_security_headers(client):
    r = client.get("/")
    csp = r.headers["content-security-policy"]
    assert "script-src 'self' 'sha256-" in csp and "unsafe-inline" not in csp.split("script-src")[1].split(";")[0]
    assert "frame-ancestors 'self'" in csp and "object-src 'none'" in csp
    assert r.headers["x-frame-options"] == "SAMEORIGIN"
    assert r.headers["x-content-type-options"] == "nosniff"
    assert "referrer-policy" in r.headers and "permissions-policy" in r.headers


def test_api_docs_are_off_by_default(client):
    assert client.get("/api/docs").status_code == 404
    assert client.get("/api/openapi.json").status_code == 404


def test_no_file_system_escape(client):
    for path in ["/../backend/.env", "/..%2fbackend%2f.env", "/%2e%2e/%2e%2e/etc/passwd", "/assets/..%2f..%2f..%2fbackend%2fapp%2fconfig.py",
                 "/media/..%2f..%2fapp%2fconfig.py", "/admin/assets/..%2fconfig.py", "/.git/config", "/backend/.env"]:
        assert client.get(path).status_code == 404, path


def test_stored_script_injection_is_neutralised(admin):
    # hostile text in every kind of field the public page shows
    prod = admin.get("/api/admin/products").json()[0]
    look = admin.get("/api/admin/looks").json()[0]
    media = admin.get("/api/admin/media").json()[0]
    site = admin.get("/api/admin/content/site").json()
    shop = admin.get("/api/admin/content/shop").json()
    try:
        assert admin.patch(f"/api/admin/products/{prod['id']}", json={"name": XSS, "meta": XSS}).status_code == 200
        assert admin.patch(f"/api/admin/looks/{look['id']}", json={"name": XSS}).status_code == 200
        assert admin.patch(f"/api/admin/media/{media['id']}", json={"alt": XSS}).status_code == 200
        assert admin.put("/api/admin/content/site", json={**site, "title": XSS, "ticker": XSS, "footer_note": XSS}).status_code == 200
        assert admin.put("/api/admin/content/shop", json={**shop, "title": XSS, "sub": XSS}).status_code == 200
        html = admin.get("/").text
        assert "<script>alert(1)" not in html
        assert "onerror=alert(2)>" not in html.replace("onerror=alert(2)&gt;", "")
        # the data block can't be broken out of
        block = re.search(r'id="lk-data">(.*?)</script>', html, re.S).group(1)
        assert "</script" not in block.lower() and "<" not in block
    finally:
        admin.patch(f"/api/admin/products/{prod['id']}", json={"name": prod["name"], "meta": prod["meta"]})
        admin.patch(f"/api/admin/looks/{look['id']}", json={"name": look["name"]})
        admin.patch(f"/api/admin/media/{media['id']}", json={"alt": media["alt"]})
        admin.put("/api/admin/content/site", json=site)
        admin.put("/api/admin/content/shop", json=shop)


def test_social_links_must_be_https(admin):
    site = admin.get("/api/admin/content/site").json()
    for bad in ["javascript:alert(1)", "data:text/html,hi", "http://insecure.example", 'https://x.com/" onmouseover="alert(1)', "//evil.example"]:
        assert admin.put("/api/admin/content/site", json={**site, "instagram": bad}).status_code == 422, bad
    admin.put("/api/admin/content/site", json=site)


def test_hostile_uploads_are_refused(admin):
    svg = b'<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'
    html = b"<html><script>alert(1)</script></html>"
    eps = b"%!PS-Adobe-3.0 EPSF-3.0\n%%BoundingBox: 0 0 10 10\n"
    for name, data, ctype in [("x.svg", svg, "image/svg+xml"), ("x.png", html, "image/png"), ("x.eps", eps, "image/png")]:
        assert admin.post("/api/admin/media", files={"file": (name, data, ctype)}).status_code == 422, name
    # decompression bomb: tiny file, huge pixel count
    buf = BytesIO()
    Image.new("L", (12000, 12000)).save(buf, "PNG")
    assert admin.post("/api/admin/media", files={"file": ("bomb.png", buf.getvalue(), "image/png")}).status_code == 422
    # path tricks in the file name don't matter: files are saved under random names
    ok = BytesIO()
    Image.new("RGB", (300, 300), (10, 20, 30)).save(ok, "PNG")
    r = admin.post("/api/admin/media", files={"file": ("../../../../etc/passwd.png", ok.getvalue(), "image/png")})
    assert r.status_code == 201
    m = r.json()
    assert all(re.fullmatch(r"/media/\d{4}/\d{2}/[0-9a-f]{16}/\d+\.webp", u) for u in m["variants"].values())
    assert admin.delete(f"/api/admin/media/{m['id']}").status_code == 204


def test_cross_site_requests_are_refused(admin):
    token = admin.headers.pop("X-CSRF-Token")
    try:
        # a forged request from another site carries the cookie but not the token
        assert admin.post("/api/admin/users", json={"email": "evil@example.com", "password": "a long password"}).status_code == 403
        assert admin.delete("/api/admin/products/1").status_code == 403
    finally:
        admin.headers["X-CSRF-Token"] = token


def test_session_cookie_and_logout(client):
    r = client.post("/api/auth/login", json={"email": "admin@example.com", "password": "correct horse battery"})
    cookie = r.headers["set-cookie"].lower()
    assert "httponly" in cookie and "samesite=lax" in cookie and "path=/" in cookie
    old = client.cookies.get("lk_session")
    client.headers["X-CSRF-Token"] = r.json()["csrf"]
    client.post("/api/auth/logout")
    # the old cookie is dead even if someone kept a copy
    client.cookies.set("lk_session", old)
    assert client.get("/api/auth/me").status_code == 401


def test_no_user_enumeration(client):
    a = client.post("/api/auth/login", json={"email": "admin@example.com", "password": "nope"})
    b = client.post("/api/auth/login", json={"email": "nobody@example.com", "password": "nope"})
    assert a.status_code == b.status_code == 401 and a.json() == b.json()


def test_errors_do_not_leak_internals(admin):
    r = admin.get("/api/admin/products/999999")
    assert r.status_code == 404 and "Traceback" not in r.text and "sqlalchemy" not in r.text.lower()
    r = admin.patch("/api/admin/products/abc", json={})
    assert r.status_code == 422 and "Traceback" not in r.text


def test_requests_from_other_websites_are_refused(client, admin):
    # a sign-in form on another site can't sign a visitor in or out
    r = client.post("/api/auth/login", json={"email": "admin@example.com", "password": "correct horse battery"},
                    headers={"Origin": "https://evil.example"})
    assert r.status_code == 403
    assert client.post("/api/auth/login", json={"email": "x@example.com", "password": "x"}, headers={"Origin": "null"}).status_code == 403
    # even with the right token, a change sent from another site is refused
    assert admin.post("/api/admin/lines", json={"key": "evil", "label": "x", "tag": "x"}, headers={"Origin": "https://evil.example"}).status_code == 403
    # the site itself is fine
    assert admin.get("/api/admin/lines", headers={"Origin": "http://testserver"}).status_code == 200


def test_oversized_requests_are_refused(admin):
    big_json = '{"name": "' + "x" * (2 * 1024 * 1024) + '"}'
    r = admin.patch("/api/admin/products/1", content=big_json, headers={"Content-Type": "application/json"})
    assert r.status_code == 413
    huge = b"\0" * (26 * 1024 * 1024)
    assert admin.post("/api/admin/media", files={"file": ("big.png", huge, "image/png")}).status_code == 413
    assert admin.post("/api/admin/lines", content=b"{}", headers={"Content-Length": "abc", "Content-Type": "application/json"}).status_code in (400, 413)


def test_idle_sessions_expire(admin):
    from datetime import timedelta
    from sqlalchemy import update
    from app.auth import now
    from app.db import SessionLocal
    from app.models import AdminSession
    with SessionLocal() as db:
        db.execute(update(AdminSession).values(last_seen_at=now() - timedelta(days=4)))
        db.commit()
    assert admin.get("/api/auth/me").status_code == 401


def test_uploaded_files_are_served_locked_down(admin):
    from io import BytesIO
    from PIL import Image
    buf = BytesIO()
    Image.new("RGB", (300, 300)).save(buf, "PNG")
    m = admin.post("/api/admin/media", files={"file": ("ok.png", buf.getvalue(), "image/png")}).json()
    r = admin.get(m["variants"]["240"])
    assert r.status_code == 200 and r.headers["content-type"] == "image/webp"
    assert "sandbox" in r.headers["content-security-policy"] and r.headers["x-content-type-options"] == "nosniff"
    admin.delete(f"/api/admin/media/{m['id']}")


def test_admin_and_api_are_isolated(client):
    for path in ["/admin/", "/api/auth/me"]:
        r = client.get(path)
        assert r.headers["cross-origin-opener-policy"] == "same-origin"
        assert r.headers["x-frame-options"] == "DENY"
