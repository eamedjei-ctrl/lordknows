"""Checkout: /checkout, the price of a bag, and the hand-off to Paystack.

Prices always come from the database; the browser only says which pieces.
The order (pieces, name, phone, address) travels with the payment, so it is
read in the Paystack dashboard. Nothing about the customer is stored here.
"""
import secrets
from decimal import ROUND_HALF_UP, Decimal
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import HTMLResponse
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy.orm import Session

from .. import paystack
from ..auth import check_origin
from ..config import settings
from ..db import get_db
from ..site import Site, load_site, payload
from .public import page_json, templates

router = APIRouter()
CENT = Decimal("0.01")


class Item(BaseModel):
    id: Annotated[str, Field(max_length=120)]  # "product-slug/size", as the bag stores it
    quantity: Annotated[int, Field(ge=1, le=20)]


class BagIn(BaseModel):
    items: Annotated[list[Item], Field(min_length=1, max_length=50)]


class CheckoutIn(BagIn):
    model_config = ConfigDict(str_strip_whitespace=True)
    name: Annotated[str, Field(min_length=2, max_length=120)]
    email: Annotated[str, Field(max_length=254, pattern=r"^[^@\s]+@[^@\s]+\.[^@\s]+$")]
    phone: Annotated[str, Field(pattern=r"^\+?[0-9 ()\-]{7,20}$")]
    address: Annotated[str, Field(min_length=3, max_length=300)]
    city: Annotated[str, Field(min_length=2, max_length=120)]
    total: Decimal  # what the customer was shown


def quote(site: Site, items: list[Item]) -> dict:
    """Price a bag. `total` is None while any piece in it has no price."""
    products = {p.slug: p for p in site.products if p.image}
    left: dict[str, int] = {}
    lines, subtotal, priced = [], Decimal(0), True
    for it in items:
        slug, _, size = it.id.partition("/")
        p = products.get(slug)
        if p is None or size not in p.sizes:
            raise HTTPException(409, "A piece in your bag is no longer available. Reload the page to update your bag.")
        left[slug] = left.get(slug, 0) + it.quantity
        lines.append(f"{it.quantity} × {p.name} ({p.meta}), {size}")
        if p.price is None:
            priced = False
        else:
            subtotal += p.price * it.quantity
    if not priced:
        return {"lines": lines, "subtotal": None, "saving": None, "total": None}

    # The runway offers each full look at a saving: honour it for every complete look in the bag.
    rate = Decimal(str(site.block("site")["bundle_saving"]))
    offers = []
    for look in site.looks:
        slugs = [i.product.slug for i in look.items if i.product.slug in products]
        if slugs and all(s in left for s in slugs):
            full = sum(products[s].price for s in slugs)
            offers.append((full - (full * (1 - rate)).quantize(CENT, ROUND_HALF_UP), slugs))
    saving = Decimal(0)
    for off, slugs in sorted(offers, key=lambda o: o[0], reverse=True):
        sets = min(left[s] // slugs.count(s) for s in slugs)
        saving += off * sets
        for s in slugs:
            left[s] -= sets
    return {"lines": lines, "subtotal": subtotal, "saving": saving, "total": subtotal - saving}


@router.get("/checkout", response_class=HTMLResponse)
def checkout_page(request: Request, db: Session = Depends(get_db)):
    site = load_site(db)
    return templates.TemplateResponse(request, "checkout.html", {
        "S": site.block("site"), "data_json": page_json(payload(site)), "result": None,
        "payments_on": bool(settings.paystack_secret_key)})


@router.post("/api/checkout/quote")
def checkout_quote(bag: BagIn, db: Session = Depends(get_db)):
    q = quote(load_site(db), bag.items)
    return {k: float(q[k]) if q[k] is not None else None for k in ("subtotal", "saving", "total")}


@router.post("/api/checkout")
def start_checkout(order: CheckoutIn, request: Request, db: Session = Depends(get_db)):
    check_origin(request)
    if not settings.paystack_secret_key:
        raise HTTPException(503, "Online payment isn’t available yet.")
    site = load_site(db)
    q = quote(site, order.items)
    if not q["total"]:
        raise HTTPException(409, "Some pieces in your bag don’t have a price yet.")
    if q["total"] != order.total:
        raise HTTPException(409, "A price has changed. Reload the page to see the new total.")
    reference = f"LK-{secrets.token_hex(10)}"
    base = str(request.base_url)
    fields = {"Order": "; ".join(q["lines"]), "Name": order.name, "Phone": order.phone,
              "Deliver to": f"{order.address}, {order.city}"}
    try:
        url = paystack.start(
            email=order.email, amount=int(q["total"] * 100), currency=site.block("site")["currency"],
            reference=reference, callback_url=f"{base}checkout/complete",
            metadata={"cancel_action": f"{base}checkout", "custom_fields": [
                {"display_name": k, "variable_name": k.lower().replace(" ", "_"), "value": v} for k, v in fields.items()]})
    except paystack.PaystackError:
        raise HTTPException(502, "We couldn’t open the payment page. You haven’t been charged. Please try again.")
    return {"url": url, "reference": reference}


Reference = Annotated[str, Field(pattern=r"^LK-[0-9a-f]{20}$")]


def payment_result(reference: str) -> tuple[str, str | None]:
    """(paid | failed | pending | unknown, amount paid). Only Paystack's own answer counts as paid."""
    if not settings.paystack_secret_key:
        return "unknown", None
    try:
        tx = paystack.verify(reference)
    except paystack.PaystackError:
        return "unknown", None
    status = tx.get("status")
    if status == "success":
        return "paid", f"{tx['currency']} {Decimal(tx['amount']) / 100:,.2f}"
    return ("failed" if status in ("failed", "abandoned", "reversed") else "pending"), None


@router.get("/api/checkout/status")
def checkout_status(reference: Reference):
    """Lets the checkout page notice an earlier payment before starting another."""
    return {"result": payment_result(reference)[0]}


@router.get("/checkout/complete", response_class=HTMLResponse)
def complete(request: Request, reference: Reference, db: Session = Depends(get_db)):
    """Where Paystack sends the customer back."""
    site = load_site(db)
    result, amount = payment_result(reference)
    return templates.TemplateResponse(request, "checkout.html", {
        "S": site.block("site"), "data_json": page_json(payload(site)), "result": result,
        "amount": amount, "reference": reference}, headers={"Cache-Control": "no-store"})
