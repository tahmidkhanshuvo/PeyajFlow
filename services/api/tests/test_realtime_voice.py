import os

import pytest
from test_pilot import login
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
