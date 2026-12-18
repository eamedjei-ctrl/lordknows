"""Write a browse-only copy of the site for static hosts such as Netlify.

  python -m app.export        (from backend/)

Writes the pages into netlify/; netlify.toml adds the files from frontend/ when
Netlify builds. The pages are as they were when this ran, so run it again, commit
and push after changing anything in the admin. No admin, API or online payment: those need the Python app.
"""
import json
import shutil
from pathlib import Path

from fastapi.testclient import TestClient

from .config import BACKEND_DIR, settings
from .main import app

KEEP = ("content-security-policy", "x-frame-options", "x-content-type-options", "referrer-policy",
        "permissions-policy", "cross-origin-opener-policy")


def export(out: Path) -> None:
    settings.paystack_secret_key = ""  # payment can't work without the server
    out.mkdir(exist_ok=True)
    shutil.rmtree(out / "media", ignore_errors=True)
    if any(settings.media_root.iterdir()):
        shutil.copytree(settings.media_root, out / "media")
    client = TestClient(app)
    for path, name in (("/", "index.html"), ("/checkout", "checkout.html")):
        r = client.get(path)
        r.raise_for_status()
        # orders from this copy go to the Telegram bot (functions/order.mjs)
        (out / name).write_text(r.text.replace('data-payments="off"', 'data-payments="request"'))
    site = client.get("/api/site").json()
    shop = {"currency": site["currency"], "contactEmail": site_block_email(client), "bundleSaving": site["bundleSaving"],
            "looks": [[i["id"] for i in look["items"]] for look in site["looks"]],
            "products": {k: {f: p[f] for f in ("name", "meta", "sizes", "price")} for k, p in site["products"].items()}}
    (out.parent / "orders" / "catalogue.mjs").write_text(
        "// Written by backend/app/export.py\nexport default " + json.dumps(shop, ensure_ascii=False, indent=1) + ";\n")
    rules = "".join(f"  {k}: {r.headers[k]}\n" for k in KEEP if k in r.headers)
    (out / "_headers").write_text(f"/*\n{rules}")


def site_block_email(client) -> str:
    return client.get("/api/site").json()["content"]["site"]["contact_email"]


if __name__ == "__main__":
    export(BACKEND_DIR.parent / "netlify")
