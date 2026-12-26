"""Streaming voice sessions for a conversational Bangla call over synthetic demo data."""

import json
import os
import re
from datetime import timedelta
from typing import Annotated, Literal
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen
from uuid import UUID

from fastapi import APIRouter, HTTPException, Response
from pydantic import BaseModel, Field

from app import market_data, trade, voice
from app.auth import Actor, Input
from app.database import DB
from app.rate_limits import enforce

router = APIRouter(prefix="/v1/voice/live", tags=["Realtime Bangla call"])

GEMINI_INTERACTIONS = "https://generativelanguage.googleapis.com/v1beta/interactions"
MODEL = "gemini-live-1"
CALL_MINUTES = 5
INSTRUCTIONS = """You are PeyajFlow's conversational onion-market assistant. Speak
short, natural Bangladeshi Bangla as on a phone call. Greet the caller briefly.
Remember the market and topic during this call, including when the caller asks
"And in Pabna?" or compares a previous answer. Ask one short spoken question
when a market is ambiguous. Call a PeyajFlow function before answering anything
about prices, stock or offer terms. Never guess a price, ignore a date, or
present sample numbers as real prices. Quote the date and distinguish stale
prices. The tools only retrieve demo data. For orders, payments and changes,
tell the caller to use the workspace's existing confirmation workflow. Never
request or speak a PIN or claim a change was made."""

TOOLS = [
    {
        "type": "function",
        "name": "get_market_price",
        "description": "Read the latest approved sample onion price for a market.",
        "parameters": {
            "type": "object",
            "properties": {
                "market": {
                    "type": "string",
                    "description": (
                        "The market or district the caller named, transliterated "
                        "into English when possible. Leave blank if unspecified."
                    ),
                },
            },
        },
    },
    {
        "type": "function",
        "name": "get_stock",
        "description": "Read the caller's available sample onion stock.",
        "parameters": {"type": "object", "properties": {}},
    },
    {
        "type": "function",
        "name": "get_offers",
        "description": "Read the caller's active sample offers and terms.",
        "parameters": {"type": "object", "properties": {}},
    },
]


class LiveSession(BaseModel):
    call_id: UUID
    interaction_id: str
    auth_token: str


class LiveQuery(Input):
    name: Literal["get_market_price", "get_stock", "get_offers"]
    market: Annotated[str, Field(max_length=100)] = ""


def configured_key() -> str:
    return (
        os.getenv("GEMINI_LIVE_API_KEY", "").strip()
        or os.getenv("GEMINI_API_KEY", "").strip()
    )


def provider_key(actor: Actor) -> str:
    if not actor.is_demo:
        raise HTTPException(403, "role_forbidden")
    key = configured_key()
    if os.getenv("GENAI_LIVE_ENABLED") != "true" or not key:
        raise HTTPException(503, "voice_live_unavailable")
    return key


def provider_post(api_key: str, path: str, payload: dict) -> dict:
    request = Request(
        GEMINI_INTERACTIONS + path,
        data=json.dumps(payload).encode(),
        headers={"Content-Type": "application/json", "x-goog-api-key": api_key},
        method="POST",
    )
    try:
        with urlopen(request, timeout=8) as response:
            body = json.load(response)
    except HTTPError as error:
        if error.code == 429:
            raise HTTPException(429, "voice_live_quota") from error
        raise HTTPException(502, "voice_live_unavailable") from error
    except (URLError, TimeoutError, ValueError) as error:
        raise HTTPException(502, "voice_live_unavailable") from error
    if not isinstance(body, dict):
        raise HTTPException(502, "voice_live_unavailable")
    return body


@router.get("/availability")
def live_availability(actor: Actor):
    return {
        "enabled": actor.is_demo
        and os.getenv("GENAI_LIVE_ENABLED") == "true"
        and bool(configured_key())
    }


@router.post("/session", response_model=LiveSession, status_code=201)
def start_live_call(actor: Actor, db: DB, response: Response):
    api_key = provider_key(actor)
    enforce(db, "voice-live-session", str(actor.membership_id), limit=3, seconds=60)
    interaction = provider_post(
        api_key,
        "",
        {
            "model": MODEL,
            "store": False,
            "system_instruction": INSTRUCTIONS,
            "tools": TOOLS,
            "generation_config": {"thinking_level": "minimal"},
        },
    )
    interaction_id = interaction.get("id")
    if not isinstance(interaction_id, str) or not re.fullmatch(
        r"[A-Za-z0-9_-]{1,255}", interaction_id
    ):
        raise HTTPException(502, "voice_live_unavailable")
    token = provider_post(
        api_key,
        f"/{interaction_id}/auth_tokens",
        {"expire_time": (trade.now() + timedelta(minutes=CALL_MINUTES)).isoformat()},
    ).get("auth_token")
    if not isinstance(token, str) or not token.startswith("auth_tokens/"):
        raise HTTPException(502, "voice_live_unavailable")
    response.headers["Cache-Control"] = "private, no-store"
    call = voice.start_call(actor, db)
    return LiveSession(call_id=call.id, interaction_id=interaction_id, auth_token=token)


@router.post("/calls/{call_id}/lookup")
def live_lookup(call_id: UUID, body: LiveQuery, actor: Actor, db: DB):
    provider_key(actor)
    if not voice.active(voice.call_for(db, actor, call_id)):
        raise HTTPException(409, "voice_call_expired")
    enforce(db, "voice-live-lookup", str(actor.membership_id), limit=30, seconds=60)
    if body.name == "get_stock":
        return {"answer_bn": voice.read_tool(db, actor, "stock", voice.Lookup())}
    if body.name == "get_offers":
        return {"answer_bn": voice.read_tool(db, actor, "offers", voice.Lookup())}
    available = [
        item for item in market_data.list_series(actor, db) if item["synthetic"]
    ]
    place = body.market.casefold()
    if place:
        matches = [
            item
            for item in available
            if place
            in {
                item["district"].casefold(),
                item["market"].casefold(),
                item["market"].split("·", 1)[0].strip().casefold(),
            }
        ]
    else:
        matches = [
            item
            for item in available
            if item["district"].casefold() == actor.district.casefold()
        ] or available
    if len(matches) == 1:
        return {
            "answer_bn": voice.read_tool(
                db, actor, "prices", voice.Lookup(series=matches[0]["series"])
            )
        }
    return {
        "answer_bn": ("বাজারের নাম বলুন।" if available else "অনুমোদিত নমুনা বাজারদর নেই।"),
        "markets": list(dict.fromkeys(item["market"] for item in matches or available))[
            :8
        ],
    }
