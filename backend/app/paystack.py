"""The two Paystack calls checkout needs. Card and mobile money details are
typed on Paystack's own page, never on this site.  https://paystack.com/docs/api/transaction
"""
import json
import logging
import urllib.error
import urllib.request

from .config import settings

log = logging.getLogger("lordknows.paystack")
API = "https://api.paystack.co"


class PaystackError(Exception):
    pass


def _call(method: str, path: str, body: dict | None = None) -> dict:
    req = urllib.request.Request(
        API + path, method=method, data=json.dumps(body).encode() if body is not None else None,
        headers={"Authorization": f"Bearer {settings.paystack_secret_key}",
                 "Content-Type": "application/json", "User-Agent": "checkout/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            out = json.load(r)
    except urllib.error.HTTPError as e:
        log.error("paystack %s %s -> %s %s", method, path, e.code, e.read(500).decode(errors="replace"))
        raise PaystackError from e
    except (OSError, ValueError) as e:
        log.error("paystack %s %s failed: %s", method, path, e)
        raise PaystackError from e
    if not out.get("status") or not isinstance(out.get("data"), dict):
        raise PaystackError
    return out["data"]


def start(**payment) -> str:
    """Open a payment; returns the Paystack page to send the customer to."""
    return _call("POST", "/transaction/initialize", payment)["authorization_url"]


def verify(reference: str) -> dict:
    return _call("GET", f"/transaction/verify/{reference}")
