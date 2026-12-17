from decimal import Decimal

import pytest

from app import paystack
from app.config import settings
from app.db import SessionLocal
from app.models import Product

WHO = {"name": "Ama Test", "email": "ama@example.com", "phone": "024 123 4567", "address": "1 Ring Road", "city": "Accra"}
BAG = [{"id": "red-trucker/One size", "quantity": 2}]
REF = "LK-" + "a" * 20


@pytest.fixture()
def prices():
    with SessionLocal() as db:
        for p in db.query(Product):
            p.price = Decimal("100.00")
        db.commit()
    yield
    with SessionLocal() as db:
        for p in db.query(Product):
            p.price = None
        db.commit()


@pytest.fixture()
def live(monkeypatch):
    sent = {}
    monkeypatch.setattr(settings, "paystack_secret_key", "sk_test_x")
    monkeypatch.setattr(paystack, "start", lambda **kw: sent.update(kw) or "https://checkout.paystack.com/x")
    return sent


def total(client, items):
    return client.post("/api/checkout/quote", json={"items": items}).json()


def test_page_and_unpriced_bag(client, live):
    assert client.get("/checkout").status_code == 200
    assert total(client, BAG)["total"] is None
    assert client.post("/api/checkout", json={**WHO, "items": BAG, "total": "0"}).status_code == 409


def test_off_without_a_key(client, prices, monkeypatch):
    monkeypatch.setattr(settings, "paystack_secret_key", "")
    assert client.post("/api/checkout", json={**WHO, "items": BAG, "total": "200"}).status_code == 503


def test_server_sets_the_amount(client, prices, live):
    t = total(client, BAG)["total"]
    assert client.post("/api/checkout", json={**WHO, "items": BAG, "total": "1"}).status_code == 409
    assert not live
    r = client.post("/api/checkout", json={**WHO, "items": BAG, "total": str(t)})
    assert r.status_code == 200, r.text
    assert live["amount"] == round(t * 100) and live["currency"] == "GHS"
    assert live["reference"] == r.json()["reference"]
    assert "1 Ring Road, Accra" in str(live["metadata"])


def test_full_look_saving(client, prices):
    look = max(client.get("/api/site").json()["looks"], key=lambda x: len(x["items"]))
    sizes = {k: v["sizes"][0] for k, v in client.get("/api/site").json()["products"].items()}
    q = total(client, [{"id": f"{i['id']}/{sizes[i['id']]}", "quantity": 1} for i in look["items"]])
    n = len(look["items"])
    assert n > 1 and q == {"subtotal": 100.0 * n, "saving": 10.0 * n, "total": 90.0 * n}


def test_bad_orders_refused(client, prices, live):
    assert client.post("/api/checkout/quote", json={"items": [{"id": "nope/M", "quantity": 1}]}).status_code == 409
    assert client.post("/api/checkout/quote", json={"items": [{**BAG[0], "quantity": -1}]}).status_code == 422
    assert client.post("/api/checkout", json={**WHO, "email": "x", "items": BAG, "total": "200"}).status_code == 422
    assert client.post("/api/checkout", json={**WHO, "items": BAG, "total": "200"},
                       headers={"Origin": "https://evil.example"}).status_code == 403


@pytest.mark.parametrize("status,text", [("success", "You paid GHS 200.00"), ("abandoned", "go through"), ("ongoing", "processing")])
def test_return_page_trusts_only_paystack(client, live, monkeypatch, status, text):
    monkeypatch.setattr(paystack, "verify", lambda ref: {"status": status, "amount": 20000, "currency": "GHS"})
    assert text in client.get(f"/checkout/complete?reference={REF}").text
    result = {"success": "paid", "abandoned": "failed", "ongoing": "pending"}[status]
    assert client.get(f"/api/checkout/status?reference={REF}").json() == {"result": result}


def test_return_page_when_paystack_is_down(client, live, monkeypatch):
    def down(ref):
        raise paystack.PaystackError
    monkeypatch.setattr(paystack, "verify", down)
    page = client.get(f"/checkout/complete?reference={REF}").text
    assert "check your payment" in page and "Payment received" not in page
    assert client.get("/checkout/complete?reference=../../x").status_code == 422
