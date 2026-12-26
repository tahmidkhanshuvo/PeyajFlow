"""Role-scoped records and prepared commands for the demo voice call."""

from typing import Annotated, Literal
from uuid import UUID

from fastapi import HTTPException
from pydantic import Field
from sqlalchemy.orm import Session

from app import (
    admin,
    demand,
    forecast,
    inspection,
    knowledge,
    logistics,
    lots,
    notifications,
    phone_sim,
    risk,
    settlement,
    trade,
    voice,
)
from app.auth import Input, Profile

Area = Literal[
    "stock",
    "offers",
    "orders",
    "demand",
    "supply",
    "logistics",
    "settlement",
    "inspections",
    "storage_risk",
    "hold_or_sell",
    "notifications",
    "support",
    "operations",
    "forecast",
    "help",
]
StageAction = Literal[
    "accept",
    "reject",
    "counter",
    "movement",
    "register",
    "send_offer",
    "transport",
    "inspection",
    "support",
]
Short = Annotated[str, Field(max_length=200)]
PAGE_SIZE = 6
ACTION_FIELDS = {
    "counter": {"price_bdt_kg"},
    "register": {
        "label",
        "district",
        "variety",
        "grade",
        "storage_type",
        "harvest_on",
        "stored_on",
    },
    "send_offer": {"price_bdt_kg", "delivery_district", "delivery_on", "transport"},
    "transport": {"pickup_on", "handling"},
}


class WorkspaceQuery(Input):
    area: Area
    record_id: UUID | None = None
    market: Annotated[str, Field(max_length=100)] = ""
    question: Annotated[str, Field(max_length=300)] = ""
    horizon: Literal[7, 14, 28] = 7


class StageRequest(Input):
    phrase: voice.ShortText
    action: StageAction
    record_id: UUID | None = None
    fields: dict[str, Short] = Field(default_factory=dict, max_length=12)


def offer_record(row: trade.OfferView, actor: Profile) -> dict:
    return {
        **row.model_dump(mode="json", exclude={"proposer_id", "version"}),
        "awaiting_your_reply": (
            row.status in trade.ACTIVE_OFFERS
            and row.proposer_id != actor.membership_id
            and row.expires_at > trade.now()
        ),
    }


def require_record(query: WorkspaceQuery, code: str = "voice_choose_lot") -> UUID:
    if query.record_id is None:
        raise HTTPException(422, code)
    return query.record_id


def workspace_records(db: Session, actor: Profile, query: WorkspaceQuery) -> dict:
    area, record_id = query.area, query.record_id
    if area == "stock":
        rows = (
            [lots.view(lots.get_lot(db, actor, record_id))]
            if record_id
            else lots.list_lots(actor, db)[:PAGE_SIZE]
        )
        return {"records": [row.model_dump(mode="json") for row in rows]}
    if area == "offers":
        if record_id:
            rows = [trade.read_offer(record_id, actor, db)]
        else:
            rows = trade.list_offers(actor, db)[:PAGE_SIZE]
        return {"records": [offer_record(row, actor) for row in rows]}
    if area == "orders":
        rows = (
            [trade.read_order(record_id, actor, db)]
            if record_id
            else trade.list_orders(actor, db)[:PAGE_SIZE]
        )
        return {
            "records": [
                {
                    **row.model_dump(mode="json", exclude={"offer"}),
                    "offer": offer_record(row.offer, actor),
                }
                for row in rows
            ]
        }
    if area == "demand":
        rows = (
            [demand.read_demand(record_id, actor, db)]
            if record_id
            else demand.list_demands(actor, db).items[:PAGE_SIZE]
        )
        return {"records": [row.model_dump(mode="json") for row in rows]}
    if area == "supply":
        rows = demand.browse_supply(actor, db, request_id=record_id).items
        return {"records": [row.model_dump(mode="json") for row in rows[:PAGE_SIZE]]}
    if area == "logistics":
        view = logistics.order_logistics(
            require_record(query, "voice_live_choose_order"), actor, db
        )
        return {
            **view.model_dump(mode="json", exclude={"requests"}),
            "requests": [
                {
                    **row.model_dump(mode="json", exclude={"quotes"}),
                    "quotes": [
                        quote.model_dump(mode="json", exclude={"source_ref"})
                        for quote in row.quotes[:PAGE_SIZE]
                    ],
                }
                for row in view.requests[:PAGE_SIZE]
            ],
        }
    if area == "settlement":
        return settlement.settlement(
            require_record(query, "voice_live_choose_order"), actor, db
        ).model_dump(mode="json", exclude={"reports"})
    if area == "inspections":
        rows = inspection.list_inspections(require_record(query), actor, db)
        return {
            "records": [
                row.model_dump(
                    mode="json",
                    include={
                        "id",
                        "observed_on",
                        "humidity_pct",
                        "temperature_c",
                        "effective_flags",
                        "provenance",
                        "quality_assessment",
                    },
                )
                for row in rows[:PAGE_SIZE]
            ]
        }
    if area == "storage_risk":
        return risk.lot_risk(require_record(query), actor, db).model_dump(mode="json")
    if area == "hold_or_sell":
        return {
            "answer_bn": voice.read_tool(
                db, actor, "advice", voice.Lookup(lot_id=require_record(query))
            )
        }
    if area == "notifications":
        inbox = notifications.inbox(actor, db)
        return {
            "unread": inbox.unread,
            "records": [
                row.model_dump(mode="json", include={"kind", "created_at", "read_at"})
                for row in inbox.items[:PAGE_SIZE]
            ],
        }
    if area == "support":
        return {
            "records": [
                item.model_dump(mode="json", exclude={"note"})
                for item in voice.list_tasks(actor, db)[:PAGE_SIZE]
            ]
        }
    if area == "operations":
        return admin.overview(actor, db).model_dump(mode="json")
    if area == "help":
        if len(query.question) < 3:
            raise HTTPException(422, "invalid_input")
        result = knowledge.read_answer(actor, db, query.question, "bn")
        return {
            "answer_bn": result["answer"][:1500],
            "status": result["status"],
            "sources": [
                {"title": item["title"], "url": item["source_url"]}
                for item in result["citations"][:3]
            ],
        }
    raise HTTPException(422, "invalid_input")


def outlook(db: Session, actor: Profile, series: str, horizon: int) -> dict:
    return forecast.read_forecast(series, actor, db, horizon).model_dump(
        mode="json", exclude={"backtest", "model_preview"}
    )


def stage(db: Session, actor: Profile, call_id: UUID, body: StageRequest) -> voice.Turn:
    # Never pass a model-authored command into the grammar or use its fallback.
    interpretation = voice.grammar.interpret(body.phrase)
    action, spoken = voice.accepted(interpretation)
    if action != body.action:
        raise HTTPException(422, "voice_tool_mismatch")
    if body.fields.keys() - ACTION_FIELDS.get(action, set()):
        raise HTTPException(422, "invalid_input")
    params = body.fields.copy()
    record_id = body.record_id
    if action in voice.RESPONSES:
        candidates = phone_sim.actionable_offers(db, actor)
        if record_id is not None:
            candidates = [offer for offer in candidates if offer.id == record_id]
        if len(candidates) != 1:
            raise HTTPException(422, "voice_live_choose_offer")
        offer = candidates[0]
        params.update(offer_id=offer.id, lot_id=offer.lot_id, version=offer.version)
    if action in {"inspection", "movement", "send_offer"}:
        if record_id is None:
            raise HTTPException(422, "voice_choose_lot")
        params["lot_id"] = record_id
    if action == "transport":
        if record_id is None:
            raise HTTPException(422, "voice_live_choose_order")
        params["order_id"] = record_id
    if action in {"inspection", "support"}:
        params = {"lot_id": record_id, "note": body.phrase[:200]}
    if action in {"movement", "register", "send_offer", "counter"}:
        if spoken is None:
            raise HTTPException(422, "voice_say_quantity")
        amount, unit = spoken
        if action == "movement":
            if not interpretation.loss:
                raise HTTPException(422, "voice_live_loss_only")
            params.update(
                quantity=-amount,
                unit=unit,
                event_type="LOSS_REPORTED",
                reason=body.phrase[:200],
            )
        elif action == "register":
            params.update(quantity=amount, unit=unit)
        elif action == "send_offer":
            if unit != "kg":
                raise HTTPException(422, "voice_live_offer_kg")
            params["quantity_kg"] = amount
        else:
            conversion = (
                voice.lot_conversion(db, params["lot_id"]) if unit == "maund" else None
            )
            params["quantity_kg"] = lots.kilograms(amount, unit, conversion)
    if action == "movement" and spoken and spoken[1] == "maund":
        params["kg_per_maund"] = voice.lot_conversion(db, params["lot_id"])
    if action == "register":
        params["listed"] = False
    return voice.intent(
        call_id, voice.Intent(phrase=body.phrase, params=params, tool=action), actor, db
    )
