"use server";

import type { VoiceEntry } from "../../../../lib/pilot-types";
import { api, ApiError, json } from "../../../../lib/workspace-api";

type Result<T> = { data?: T; error?: string };

async function call<T>(task: () => Promise<T>): Promise<Result<T>> {
  try {
    return { data: await task() };
  } catch (error) {
    return {
      error: error instanceof ApiError ? error.code : "service_unavailable",
    };
  }
}

export async function startRealtimeCall() {
  return call(() =>
    api<{ call_id: string; interaction_id: string; auth_token: string }>(
      "/v1/voice/live/session",
      { method: "POST" },
    ),
  );
}

export async function lookupRealtimeCall(
  callId: string,
  name: string,
  args: Record<string, unknown>,
) {
  return call(() =>
    api<Record<string, unknown>>(
      "/v1/voice/live/calls/" + encodeURIComponent(callId) + "/lookup",
      json(
        name === "get_workspace"
          ? { name, workspace: args }
          : {
              name,
              market: typeof args.market === "string" ? args.market : "",
            },
      ),
    ),
  );
}

export async function stageRealtimeAction(
  callId: string,
  phrase: string,
  args: Record<string, unknown>,
) {
  return call(() =>
    api<{ entry: VoiceEntry; demo_code: string | null }>(
      "/v1/voice/live/calls/" + encodeURIComponent(callId) + "/stage",
      json({
        phrase,
        action: args.action,
        record_id: args.record_id,
        fields: args.fields,
      }),
    ),
  );
}

export async function confirmRealtimeAction(
  callId: string,
  actionId: string,
  digits: string,
) {
  return call(() =>
    api<VoiceEntry>(
      "/v1/voice/calls/" + encodeURIComponent(callId) + "/confirm",
      json({ action_id: actionId, digits }),
    ),
  );
}

export async function cancelRealtimeAction(callId: string, actionId: string) {
  return call(() =>
    api<VoiceEntry>(
      "/v1/voice/calls/" +
        encodeURIComponent(callId) +
        "/actions/" +
        encodeURIComponent(actionId) +
        "/cancel",
      { method: "POST" },
    ),
  );
}

export async function endRealtimeCall(callId: string) {
  return call(() =>
    api<void>("/v1/voice/calls/" + encodeURIComponent(callId), {
      method: "DELETE",
    }),
  );
}
