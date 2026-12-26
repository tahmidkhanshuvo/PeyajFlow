const INPUT_RATE = 16000;
const OUTPUT_RATE = 24000;
const SOCKET =
  "wss://generativelanguage.googleapis.com/v1beta/interactions/live";

export type LiveEvent = {
  event_type?: string;
  status?: string;
  data?: string;
  call_id?: string;
  name?: string;
  arguments?: Record<string, unknown>;
  transcript_id?: string;
  source?: "user" | "model";
  transcription_type?: "interim" | "final";
  text?: string;
};

export class LiveAudio {
  private readonly context = new AudioContext({ sampleRate: INPUT_RATE });
  private readonly queued = new Set<AudioBufferSourceNode>();
  private readonly speaker = this.context.createGain();

  constructor() {
    this.speaker.connect(this.context.destination);
  }
  private playAt = 0;
  private mic?: MediaStream;
  private capture?: AudioWorkletNode;
  private socket?: WebSocket;
  private attached = false;
  private closed = false;
  private muted = false;

  async openMic() {
    await this.context.resume();
    const audio = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    if (this.closed) {
      audio.getTracks().forEach((track) => track.stop());
      return;
    }
    this.mic = audio;
    await this.context.audioWorklet.addModule("/realtime-capture.js");
    if (this.closed) return;
    const source = this.context.createMediaStreamSource(audio);
    const capture = new AudioWorkletNode(
      this.context,
      "peyajflow-realtime-mic",
    );
    this.capture = capture;
    capture.port.onmessage = ({ data }: MessageEvent<ArrayBuffer>) => {
      if (
        !this.attached ||
        this.muted ||
        this.socket?.readyState !== WebSocket.OPEN
      )
        return;
      if (this.socket.bufferedAmount > 65536) return;
      const bytes = new Uint8Array(data);
      this.send({
        event_type: "input.audio.append",
        data: btoa(String.fromCharCode(...bytes)),
      });
    };
    source.connect(capture).connect(this.context.destination);
  }

  connect(
    interactionId: string,
    token: string,
    onEvent: (event: LiveEvent) => void,
    onDisconnect: () => void,
  ) {
    if (this.closed) return;
    const url = new URL(SOCKET);
    url.searchParams.set("auth_token", token);
    const socket = new WebSocket(url);
    this.socket = socket;
    socket.binaryType = "arraybuffer";
    const decoder = new TextDecoder();
    socket.onopen = () =>
      this.send({ event_type: "interaction.connect", id: interactionId });
    socket.onmessage = ({ data }: MessageEvent<string | ArrayBuffer>) => {
      let event: LiveEvent;
      try {
        event = JSON.parse(
          typeof data === "string" ? data : decoder.decode(data),
        ) as LiveEvent;
      } catch {
        return;
      }
      if (this.closed || !event || typeof event !== "object") return;
      if (event.event_type === "interaction.connected") this.attached = true;
      onEvent(event);
    };
    socket.onerror = socket.onclose = () => {
      if (!this.closed) onDisconnect();
    };
  }

  send(event: object) {
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify(event));
    }
  }

  play(data: string, onDrain: () => void) {
    if (this.closed || !data) return;
    const pcm = atob(data);
    const count = Math.floor(pcm.length / 2);
    if (!count) return;
    const buffer = this.context.createBuffer(1, count, OUTPUT_RATE);
    const samples = buffer.getChannelData(0);
    for (let index = 0; index < count; index++) {
      const value =
        pcm.charCodeAt(index * 2) | (pcm.charCodeAt(index * 2 + 1) << 8);
      samples[index] = ((value << 16) >> 16) / 32768;
    }
    const source = this.context.createBufferSource();
    source.buffer = buffer;
    source.connect(this.speaker);
    const start = Math.max(this.context.currentTime, this.playAt);
    this.playAt = start + buffer.duration;
    this.queued.add(source);
    source.onended = () => {
      this.queued.delete(source);
      source.disconnect();
      if (!this.closed && this.queued.size === 0) onDrain();
    };
    source.start(start);
  }

  interrupt() {
    for (const source of this.queued) {
      source.onended = null;
      source.stop();
      source.disconnect();
    }
    this.queued.clear();
    this.playAt = 0;
  }

  setSpeaker(enabled: boolean) {
    this.speaker.gain.setValueAtTime(enabled ? 1 : 0, this.context.currentTime);
  }

  setMuted(muted: boolean) {
    this.muted = muted;
    this.mic?.getAudioTracks().forEach((track) => {
      track.enabled = !muted;
    });
    if (muted) this.send({ event_type: "input.audio.stop" });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.mic?.getTracks().forEach((track) => track.stop());
    this.capture?.port.close();
    this.interrupt();
    void this.context.close().catch(() => {});
    const socket = this.socket;
    if (socket?.readyState === WebSocket.OPEN) {
      this.send({ event_type: "interaction.complete" });
      window.setTimeout(() => socket.close(), 400);
    } else {
      socket?.close();
    }
  }
}
