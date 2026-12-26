"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  cancelRealtimeAction,
  confirmRealtimeAction,
  endRealtimeCall,
  lookupRealtimeCall,
  stageRealtimeAction,
  startRealtimeCall,
} from "../../app/[locale]/call-simulator/[[...id]]/live-actions";
import type { Locale } from "../../lib/copy";
import { LiveAudio, type LiveEvent } from "../../lib/live-audio";
import type { VoiceEntry } from "../../lib/pilot-types";
import { errorText, local } from "../../lib/workspace-copy";
import { PhoneDialer } from "./phone-dialer";

type Phase = "ready" | "connecting" | "listening" | "speaking";
type Connection = {
  callId?: string;
  audio: LiveAudio;
  timeout?: number;
  pending?: ActionReview;
  confirming?: boolean;
  muted: boolean;
};

type ActionReview = {
  entry: VoiceEntry;
  code: string;
};

type CallerTranscript = {
  id: string;
  text: string;
  finishedAt?: number;
};

const transcriptLifetime = 10000;
const confirmationKeys = "123456789*0#".split("");

function updateTranscript(
  previous: CallerTranscript | undefined,
  event: LiveEvent,
): CallerTranscript | undefined {
  if (
    !event.event_type?.startsWith("output.transcript.") ||
    !event.transcript_id ||
    event.source === "model"
  )
    return previous;
  if (event.source !== "user" && previous?.id !== event.transcript_id)
    return previous;
  const current =
    previous?.id === event.transcript_id
      ? previous
      : { id: event.transcript_id, text: "" };
  if (event.transcription_type === "interim") return current;
  if (event.event_type === "output.transcript.delta")
    return {
      ...current,
      text: (current.text + (event.text ?? "")).slice(0, 501),
    };
  if (event.event_type === "output.transcript.stop")
    return {
      ...current,
      text: (event.text ?? current.text).trim(),
      finishedAt: Date.now(),
    };
  return current;
}

const MINUTES = 5;
const toolNames = new Set([
  "get_market_price",
  "get_stock",
  "get_offers",
  "get_workspace",
]);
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
  const [review, setReview] = useState<ActionReview>();
  const [digits, setDigits] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [notice, setNotice] = useState("");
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
    setReview(undefined);
    setDigits("");
    setConfirming(false);
    setNotice("");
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
      connection = { audio: new LiveAudio(), muted: false };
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
      let transcript: CallerTranscript | undefined;
      let finishTranscript: (() => void) | undefined;
      let staging = false;
      const awaitTranscript = async () => {
        if (!transcript?.finishedAt) {
          await new Promise<void>((resolve) => {
            const timer = window.setTimeout(() => {
              finishTranscript = undefined;
              resolve();
            }, 2500);
            finishTranscript = () => {
              window.clearTimeout(timer);
              finishTranscript = undefined;
              resolve();
            };
          });
        }
        const utterance = transcript;
        transcript = undefined;
        return utterance?.finishedAt &&
          Date.now() - utterance.finishedAt < transcriptLifetime
          ? utterance.text
          : "";
      };
      const send = (event: object) => {
        if (current()) connection.audio.send(event);
      };
      let connected = false;

      connection.audio.connect(
        session.interaction_id,
        session.auth_token,
        (event) => {
          if (!current()) return;
          if (event.event_type?.startsWith("output.transcript.")) {
            if (!connection.pending && !connection.muted) {
              transcript = updateTranscript(transcript, event);
              if (transcript?.finishedAt) finishTranscript?.();
            }
            return;
          }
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
            const respond = (data?: object, error = "service_unavailable") =>
              send({
                event_type: "function_result",
                call_id,
                name,
                is_error: !data,
                result: data ?? { answer_bn: errorText("bn", error) },
              });
            const args = event.arguments ?? {};
            if (name === "stage_workspace_action") {
              if (staging || connection.pending) {
                respond(undefined, "voice_pending");
                return;
              }
              staging = true;
              void (async () => {
                try {
                  const phrase = await awaitTranscript();
                  if (!current()) return;
                  if (!phrase || phrase.length > 100) {
                    respond(undefined, "voice_live_repeat_action");
                    return;
                  }
                  const { data, error } = await stageRealtimeAction(
                    session.call_id,
                    phrase,
                    args,
                  );
                  if (!current()) return;
                  if (!data?.demo_code || data.entry.state !== "pending") {
                    respond(undefined, error);
                    return;
                  }
                  const pending = { entry: data.entry, code: data.demo_code };
                  connection.pending = pending;
                  setReview(pending);
                  setNotice("");
                  setDigits("");
                  connection.audio.setMuted(true);
                  // The code is only rendered on the caller's device.
                  respond({
                    status: "pending",
                    answer_bn: data.entry.readback_bn,
                  });
                } catch {
                  respond();
                } finally {
                  staging = false;
                }
              })();
            } else if (toolNames.has(name)) {
              void lookupRealtimeCall(session.call_id, name, args)
                .then(({ data, error }) => respond(data, error))
                .catch(() => respond());
            } else {
              respond(undefined, "voice_unsupported");
            }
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
    active.current.muted = !muted;
    active.current.audio.setMuted(!muted);
    setMuted(!muted);
  }

  function toggleSpeaker() {
    if (!active.current) return;
    active.current.audio.setSpeaker(!speaker);
    setSpeaker(!speaker);
  }

  async function finishAction(cancel = false) {
    const connection = active.current;
    const pending = connection?.pending;
    if (
      !connection?.callId ||
      !pending ||
      connection.confirming ||
      (!cancel && digits.length !== pending.code.length)
    )
      return;
    connection.confirming = true;
    setConfirming(true);
    const submission = cancel
      ? cancelRealtimeAction(connection.callId, pending.entry.id)
      : confirmRealtimeAction(connection.callId, pending.entry.id, digits);
    const { data, error } = await submission.catch(() => ({
      data: undefined,
      error: "service_unavailable",
    }));
    if (active.current !== connection) return;
    connection.confirming = false;
    setConfirming(false);
    setDigits("");
    if (
      error &&
      !["voice_confirmation_cancelled", "voice_confirmation_expired"].includes(
        error,
      )
    ) {
      setNotice(errorText(locale, error));
      return;
    }
    connection.pending = undefined;
    setReview(undefined);
    connection.audio.setMuted(connection.muted);
    const success = data?.state === "committed";
    const text = success
      ? t("কাজটি সম্পন্ন হয়েছে।", "Action completed.")
      : cancel && data?.state === "cancelled"
        ? t("কাজটি বাতিল হয়েছে।", "Action cancelled.")
        : errorText(
            locale,
            error ?? data?.result?.error ?? "invalid_transition",
          );
    setNotice(text);
    connection.audio.send({
      event_type: "input",
      content: [
        {
          type: "text",
          text:
            "The app reports the keypad action state is " +
            (data?.state ?? "expired_or_cancelled") +
            ". Briefly tell the caller in Bangla. Do not mention codes.",
        },
      ],
    });
  }

  function pressKey(digit: string) {
    if (review) {
      if (confirming) return;
      if (digit === "#") void finishAction();
      else if (digit === "*") setDigits((value) => value.slice(0, -1));
      else
        setDigits((value) =>
          value.length < review.code.length ? value + digit : value,
        );
      return;
    }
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
        keys: review ? confirmationKeys : Object.keys(keypadRequests),
        review: review ? (
          <section
            className="phone-live-review"
            aria-label={t("কাজ পর্যালোচনা", "Review action")}
          >
            <strong>{t("কী-প্যাডে নিশ্চিত করুন", "Confirm on the keypad")}</strong>
            <p lang="bn">{review.entry.readback_bn}</p>
            <p>
              {t("নমুনা কোড", "Demo code")} <strong>{review.code}</strong>
            </p>
            <output aria-label={t("দেওয়া অঙ্ক", "Entered digits")}>
              {"●".repeat(digits.length)}
              {"○".repeat(review.code.length - digits.length)}
            </output>
            <div>
              <button
                className="phone-hide-keypad-btn"
                type="button"
                disabled={confirming || digits.length !== review.code.length}
                onClick={() => void finishAction()}
              >
                {t("নিশ্চিত করুন", "Confirm")}
              </button>
              <button
                className="phone-hide-keypad-btn"
                type="button"
                disabled={confirming}
                onClick={() => void finishAction(true)}
              >
                {t("বাতিল", "Cancel")}
              </button>
            </div>
          </section>
        ) : undefined,
        notice,
        start: (number) => void start(number),
        end: () => end(),
        toggleMute,
        toggleSpeaker,
        pressKey,
      }}
    />
  );
}
