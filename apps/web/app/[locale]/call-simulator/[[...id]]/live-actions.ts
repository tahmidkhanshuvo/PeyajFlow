"use server";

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
  market: string,
) {
  return call(() =>
    api<{ answer_bn: string; markets?: string[] }>(
      "/v1/voice/live/calls/" + encodeURIComponent(callId) + "/lookup",
      json({ name, market }),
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
