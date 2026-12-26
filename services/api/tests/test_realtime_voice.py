import os

import pytest
from test_pilot import login, new_lot, new_offer
from test_pilot import pilot as pilot
from test_signup import staff

from app import realtime_voice
from app.auth import Role

pytestmark = pytest.mark.skipif(
    not os.environ.get("TEST_DATABASE_URL"),
    reason="requires disposable migrated PostgreSQL",
)

BASE = "/v1/voice/live"


def test_realtime_requires_enablement_and_a_demo_account(pilot, monkeypatch):
    client, engine, _ = pilot
    demo = login(client, "farmer")
    real = staff(client, engine, Role.FARMER)
    monkeypatch.setenv("GEMINI_LIVE_API_KEY", "fixture-only")
    monkeypatch.delenv("GENAI_LIVE_ENABLED", raising=False)
    assert client.get(f"{BASE}/availability", headers=demo).json() == {"enabled": False}
    assert client.post(f"{BASE}/session", headers=demo).status_code == 503

    monkeypatch.setenv("GENAI_LIVE_ENABLED", "true")
    assert client.get(f"{BASE}/availability", headers=demo).json() == {"enabled": True}
    assert client.post(f"{BASE}/session").status_code == 401
    assert client.get(f"{BASE}/availability", headers=real).json() == {"enabled": False}
    assert client.post(f"{BASE}/session", headers=real).status_code == 403


def test_realtime_token_and_read_tools_stay_scoped(pilot, monkeypatch):
    client, _, _ = pilot
    farmer = login(client, "farmer")
    buyer = login(client, "buyer")
    monkeypatch.setenv("GENAI_LIVE_ENABLED", "true")
    monkeypatch.setenv("GEMINI_API_KEY", "other-provider-key")
    monkeypatch.setenv("GEMINI_LIVE_API_KEY", "server-only-live-key")
    calls = []

    def provider(key, path, payload):
        assert key == "server-only-live-key"
        calls.append((path, payload))
        return (
            {"id": "fixture_interaction"}
            if not path
            else {"auth_token": "auth_tokens/fixture"}
        )

    monkeypatch.setattr(realtime_voice, "provider_post", provider)
    created = client.post(f"{BASE}/session", headers=farmer)
    assert created.status_code == 201, created.text
    assert created.headers["Cache-Control"] == "private, no-store"
    session = created.json()
    assert session["auth_token"] == "auth_tokens/fixture"
    assert "server-only-live-key" not in created.text
    assert calls[0][1]["store"] is False
    assert {tool["name"] for tool in calls[0][1]["tools"]} == {
        "get_market_price",
        "get_stock",
        "get_offers",
        "get_workspace",
        "stage_workspace_action",
    }
    assert calls[1][0] == "/fixture_interaction/auth_tokens"

    lookup = f"{BASE}/calls/{session['call_id']}/lookup"
    assert (
        client.post(lookup, headers=buyer, json={"name": "get_stock"}).status_code
        == 404
    )
    assert (
        client.post(lookup, headers=farmer, json={"name": "accept_offer"}).status_code
        == 422
    )
    assert (
        client.post(lookup, headers=farmer, json={"name": "get_stock"}).status_code
        == 200
    )


def test_workspace_agent_reads_scoped_data_and_confirms_an_offer(pilot, monkeypatch):
    client, _, _ = pilot
    farmer = login(client, "farmer")
    buyer = login(client, "buyer")
    other_farmer = login(client, "farmer-two")
    monkeypatch.setenv("GENAI_LIVE_ENABLED", "true")
    monkeypatch.setenv("GEMINI_LIVE_API_KEY", "fixture-only")
    monkeypatch.setattr(
        realtime_voice,
        "provider_post",
        lambda key, path, payload: (
            {"auth_token": "auth_tokens/fixture"}
            if path
            else {"id": "fixture_interaction"}
        ),
    )
    lot = new_lot(client, farmer, label="Voice demo lot")
    offer = new_offer(client, buyer, lot, 250)
    created = client.post(f"{BASE}/session", headers=farmer)
    assert created.status_code == 201, created.text
    call_id = created.json()["call_id"]
    tool = f"{BASE}/calls/{call_id}"

    def lookup(area, **values):
        return client.post(
            f"{tool}/lookup",
            headers=farmer,
            json={"name": "get_workspace", "workspace": {"area": area, **values}},
        )

    assert (
        lookup("stock", record_id=lot).json()["records"][0]["label"] == "Voice demo lot"
    )
    assert lookup("operations").status_code == 403
    result = lookup("offers", record_id=offer["id"])
    assert result.json()["records"][0]["awaiting_your_reply"]
    assert (
        client.post(
            f"{tool}/lookup",
            headers=other_farmer,
            json={"name": "get_workspace", "workspace": {"area": "stock"}},
        ).status_code
        == 404
    )

    def stage(phrase):
        return client.post(
            f"{tool}/stage",
            headers=farmer,
            json={"action": "accept", "record_id": offer["id"], "phrase": phrase},
        )

    denied = stage("অফার গ্রহণ করব না")
    assert denied.status_code == 422
    assert denied.json()["detail"] == "voice_negated"
    mismatch = stage("অফার গ্রহণ ২০০ কেজি")
    assert mismatch.json()["detail"] == "voice_quantity_mismatch"
    staged = stage("অফার গ্রহণ ২৫০ কেজি")
    assert staged.status_code == 200, staged.text
    pending = staged.json()
    assert pending["entry"]["state"] == "pending"
    assert "250.000" in pending["entry"]["readback_bn"]
    assert (
        lookup("offers", record_id=offer["id"]).json()["records"][0]["status"] == "sent"
    )

    confirm = f"/v1/voice/calls/{call_id}/confirm"
    credentials = {"action_id": pending["entry"]["id"], "digits": pending["demo_code"]}
    assert (
        client.post(confirm, headers=other_farmer, json=credentials).status_code == 404
    )
    receipt = client.post(confirm, headers=farmer, json=credentials)
    assert receipt.status_code == 200, receipt.text
    assert receipt.json()["state"] == "committed"
    assert (
        lookup("offers", record_id=offer["id"]).json()["records"][0]["status"]
        == "accepted"
    )
    orders = lookup("orders").json()["records"]
    assert any(item["offer"]["id"] == offer["id"] for item in orders)
