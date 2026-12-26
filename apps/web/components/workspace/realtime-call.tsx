"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  endRealtimeCall,
  lookupRealtimeCall,
  startRealtimeCall,
} from "../../app/[locale]/call-simulator/[[...id]]/live-actions";
import type { Locale } from "../../lib/copy";
import { LiveAudio } from "../../lib/live-audio";
import { errorText, local } from "../../lib/workspace-copy";
import { PhoneDialer } from "./phone-dialer";

type Phase = "ready" | "connecting" | "listening" | "speaking";
type Connection = {
  callId?: string;
  audio: LiveAudio;
  timeout?: number;
};

const MINUTES = 5;
const toolNames = new Set(["get_market_price", "get_stock", "get_offers"]);
const keypadRequests: Readonly<Record<string, string>> = {
  "1": "আজকের পেঁয়াজের দর কত?",
  "2": "আমার মজুত কত?",
  "3": "আমার সক্রিয় অফার কী কী?",
};

function dispose(connection: Connection) {
  window.clearTimeout(connection.timeout);
  connection.audio.close();
  if (connection.callId) void endRealtimeCall(connection.callId);
}

export function RealtimeCall({
  locale,
  initialTime,
}: {
  locale: Locale;
  initialTime: string;
}) {
  const router = useRouter();
  const active = useRef<Connection | null>(null);
  const [phase, setPhase] = useState<Phase>("ready");
  const [muted, setMuted] = useState(false);
  const [speaker, setSpeaker] = useState(true);
  const [problem, setProblem] = useState("");
  const t = (bn: string, en: string) => local(locale, bn, en);

  useEffect(() => {
    return () => {
      const connection = active.current;
      active.current = null;
      if (connection) dispose(connection);
    };
  }, []);

  function end(code = "") {
    const connection = active.current;
    active.current = null;
    if (connection) dispose(connection);
    setPhase("ready");
    setMuted(false);
    setSpeaker(true);
    setProblem(code);
  }

  async function start(number: string) {
    if (active.current) return;
    if (number === "*7392#") {
      router.push("/" + locale + "/call-simulator/basic");
      return;
    }
    if (number !== "7392") {
      setProblem("voice_live_dial");
      return;
    }
    let connection: Connection;
    try {
      connection = { audio: new LiveAudio() };
    } catch {
      setProblem("voice_live_unavailable");
      return;
    }
    active.current = connection;
    setPhase("connecting");
    setProblem("");
    const current = () => active.current === connection;
    connection.timeout = window.setTimeout(
      () => end("voice_live_unavailable"),
      25000,
    );

    try {
      await connection.audio.openMic();
      if (!current()) return;
      const issued = await startRealtimeCall();
      if (!current()) {
        if (issued.data) void endRealtimeCall(issued.data.call_id);
        return;
      }
      if (!issued.data) {
        end(issued.error);
        return;
      }
      const session = issued.data;
      connection.callId = session.call_id;
      const answered = new Set<string>();
      const send = (event: object) => {
        if (current()) connection.audio.send(event);
      };
      let connected = false;

      connection.audio.connect(
        session.interaction_id,
        session.auth_token,
        (event) => {
          if (!current()) return;
          if (event.event_type === "interaction.connected" && !connected) {
            connected = true;
            window.clearTimeout(connection.timeout);
            connection.timeout = window.setTimeout(
              () => end("voice_live_ended"),
              MINUTES * 60_000,
            );
            setPhase("listening");
            send({
              event_type: "input",
              content: [
                { type: "text", text: "Greet the caller briefly in Bangla." },
              ],
            });
          } else if (
            event.event_type === "output.audio.append" &&
            typeof event.data === "string"
          ) {
            setPhase("speaking");
            connection.audio.play(event.data, () => {
              if (current()) setPhase("listening");
            });
          } else if (event.event_type === "output.interrupted") {
            connection.audio.interrupt();
            setPhase("listening");
          } else if (
            event.event_type === "function_call" &&
            event.call_id &&
            event.name
          ) {
            const { call_id, name } = event;
            if (answered.has(call_id)) return;
            answered.add(call_id);
            const market = event.arguments?.market;
            const task = toolNames.has(name)
              ? lookupRealtimeCall(
                  session.call_id,
                  name,
                  typeof market === "string" ? market.slice(0, 100) : "",
                )
              : Promise.resolve({
                  data: undefined,
                  error: "voice_unsupported",
                });
            void task
              .then(({ data, error }) => {
                send({
                  event_type: "function_result",
                  call_id,
                  name,
                  is_error: !data,
                  result: data ?? {
                    answer_bn: errorText("bn", error ?? "service_unavailable"),
                  },
                });
              })
              .catch(() => {
                send({
                  event_type: "function_result",
                  call_id,
                  name,
                  is_error: true,
                  result: { answer_bn: errorText("bn", "service_unavailable") },
                });
              });
          } else if (event.event_type === "error") {
            end("voice_live_unavailable");
          } else if (
            event.event_type === "interaction.completed" ||
            event.event_type === "interaction.cancelled" ||
            event.event_type === "interaction.requires_reconnection"
          ) {
            end("voice_live_ended");
          }
        },
        () => {
          if (current())
            end(connected ? "voice_live_ended" : "voice_live_unavailable");
        },
      );
    } catch (error) {
      if (!current()) return;
      end(
        error instanceof DOMException &&
          ["NotAllowedError", "NotFoundError", "NotReadableError"].includes(
            error.name,
          )
          ? "voice_live_mic"
          : "voice_live_unavailable",
      );
    }
  }

  function toggleMute() {
    if (!active.current) return;
    active.current.audio.setMuted(!muted);
    setMuted(!muted);
  }

  function toggleSpeaker() {
    if (!active.current) return;
    active.current.audio.setSpeaker(!speaker);
    setSpeaker(!speaker);
  }

  function pressKey(digit: string) {
    const request = keypadRequests[digit];
    if (!request) return;
    active.current?.audio.send({
      event_type: "input",
      content: [{ type: "text", text: request }],
    });
  }

  const status =
    phase === "connecting"
      ? t("কল সংযোগ হচ্ছে", "Connecting")
      : muted
        ? t("মাইক্রোফোন বন্ধ", "Microphone muted")
        : phase === "speaking"
          ? t("পেঁয়াজফ্লো কথা বলছে", "PeyajFlow is speaking")
          : phase === "listening"
            ? t("শুনছি", "Listening")
            : "";

  return (
    <PhoneDialer
      locale={locale}
      initialNumber="7392"
      initialTime={initialTime}
      live={{
        state:
          phase === "ready"
            ? "idle"
            : phase === "connecting"
              ? "ringing"
              : "connected",
        status,
        muted,
        speaker,
        error: problem ? errorText(locale, problem) : "",
        keys: Object.keys(keypadRequests),
        start: (number) => void start(number),
        end: () => end(),
        toggleMute,
        toggleSpeaker,
        pressKey,
      }}
    />
  );
}
