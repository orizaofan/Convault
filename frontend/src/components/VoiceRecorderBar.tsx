import { useEffect, useRef, useState } from "react";
import { tr } from "../i18n";
import { encodeMonoWav16k } from "../wav";
import Icon from "./Icon";

const MIC_STORAGE_KEY = "cv_mic_id";
const BAR_COUNT = 32;
const SILENCE_RMS = 0.006;
const SILENCE_GRACE_MS = 3000;
const MAX_PCM_SECONDS = 15 * 60; // cap in-memory PCM at 15 minutes

interface AudioDevice {
  deviceId: string;
  label: string;
}

function savedMicId(): string {
  try {
    return localStorage.getItem(MIC_STORAGE_KEY) ?? "";
  } catch {
    return "";
  }
}

function saveMicId(id: string): void {
  try {
    if (id) localStorage.setItem(MIC_STORAGE_KEY, id);
    else localStorage.removeItem(MIC_STORAGE_KEY);
  } catch {
    /* ignore private-mode storage errors */
  }
}

function shortMicLabel(raw: string): string {
  const cleaned = raw.replace(/^(?:Default|Communications|默认|通讯)\s*[-–—:]\s*/i, "").trim();
  return cleaned || raw;
}

function buildVoiceFilename(ext: string): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return tr("语音速记-{y}{mo}{da}-{h}{mi}{s}.{ext}", {
    y: String(d.getFullYear()),
    mo: p(d.getMonth() + 1),
    da: p(d.getDate()),
    h: p(d.getHours()),
    mi: p(d.getMinutes()),
    s: p(d.getSeconds()),
    ext,
  });
}

export default function VoiceRecorderBar({
  onComplete,
  onCancel,
  onError,
}: {
  onComplete: (file: File) => void;
  onCancel: () => void;
  onError: (message: string) => void;
}) {
  const [deviceId, setDeviceId] = useState<string>(() => savedMicId());
  const [activeDeviceId, setActiveDeviceId] = useState<string>("");
  const [activeLabel, setActiveLabel] = useState<string>("");
  const [devices, setDevices] = useState<AudioDevice[]>([]);
  const [ready, setReady] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const [bars, setBars] = useState<number[]>(() => Array(BAR_COUNT).fill(0.14));
  const [hasSignal, setHasSignal] = useState(false);
  const [silentWarn, setSilentWarn] = useState(false);

  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const pcmChunksRef = useRef<Float32Array[]>([]);
  const sampleRateRef = useRef<number>(48000);
  const cleanupRef = useRef<() => void>(() => {});
  const actionRef = useRef<"discard" | "finish">("discard");
  const callbacksRef = useRef({ onComplete, onCancel, onError });
  callbacksRef.current = { onComplete, onCancel, onError };

  useEffect(() => {
    let cancelled = false;
    let stream: MediaStream | null = null;
    let audioCtx: AudioContext | null = null;
    let processor: ScriptProcessorNode | null = null;
    let silentGain: GainNode | null = null;
    let rafId = 0;
    let secTimer: number | null = null;
    let heardSound = false;
    let startedAt = Date.now();
    let lastMeterAt = 0;
    let collectedSamples = 0;

    async function refreshDevices() {
      if (!navigator.mediaDevices?.enumerateDevices) return;
      try {
        const list = await navigator.mediaDevices.enumerateDevices();
        if (cancelled) return;
        const inputs = list
          .filter((d) => d.kind === "audioinput" && d.deviceId)
          .map((d, idx) => ({
            deviceId: d.deviceId,
            label: d.label.trim() || tr("麦克风 {n}", { n: idx + 1 }),
          }));
        setDevices(inputs);
      } catch {
        /* device enumeration unavailable */
      }
    }

    function cleanup() {
      if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      if (secTimer !== null) {
        window.clearInterval(secTimer);
        secTimer = null;
      }
      if (processor) {
        processor.onaudioprocess = null;
        try {
          processor.disconnect();
        } catch {
          /* ignore */
        }
        processor = null;
      }
      if (silentGain) {
        try {
          silentGain.disconnect();
        } catch {
          /* ignore */
        }
        silentGain = null;
      }
      if (audioCtx) {
        audioCtx.close().catch(() => {});
        audioCtx = null;
      }
      if (stream) {
        stream.getTracks().forEach((t) => t.stop());
        stream = null;
      }
      recorderRef.current = null;
    }
    cleanupRef.current = cleanup;

    async function start() {
      setReady(false);
      setSeconds(0);
      setHasSignal(false);
      setSilentWarn(false);
      setBars(Array(BAR_COUNT).fill(0.14));
      chunksRef.current = [];
      pcmChunksRef.current = [];
      actionRef.current = "discard";

      try {
        const preferred = deviceId ? { audio: { deviceId: { exact: deviceId } } } : { audio: true };
        try {
          stream = await navigator.mediaDevices.getUserMedia(preferred);
        } catch (err) {
          if (deviceId && err instanceof DOMException && (err.name === "OverconstrainedError" || err.name === "NotFoundError")) {
            saveMicId("");
            stream = await navigator.mediaDevices.getUserMedia({ audio: true });
          } else {
            throw err;
          }
        }
        if (cancelled) {
          cleanup();
          return;
        }

        const track = stream.getAudioTracks()[0];
        const trackSettings = track?.getSettings?.();
        setActiveDeviceId(trackSettings?.deviceId ?? deviceId);
        setActiveLabel(track?.label ?? "");
        if (track?.muted) setSilentWarn(true);
        await refreshDevices();
        if (cancelled) {
          cleanup();
          return;
        }

        // Primary capture: universal 16 kHz mono WAV via Web Audio (playable natively on iPhone Safari,
        // macOS Safari, Chrome, Edge, Firefox, and Android with exact duration & instant seeking).
        const AudioCtx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (AudioCtx) {
          try {
            audioCtx = new AudioCtx();
            if (audioCtx.state === "suspended") void audioCtx.resume().catch(() => {});
            sampleRateRef.current = audioCtx.sampleRate || 48000;
            const maxSamples = sampleRateRef.current * MAX_PCM_SECONDS;
            const source = audioCtx.createMediaStreamSource(stream);
            const analyser = audioCtx.createAnalyser();
            analyser.fftSize = 256;
            analyser.smoothingTimeConstant = 0.65;
            source.connect(analyser);

            if (typeof audioCtx.createScriptProcessor === "function") {
              processor = audioCtx.createScriptProcessor(4096, 1, 1);
              silentGain = audioCtx.createGain();
              silentGain.gain.value = 0;
              processor.onaudioprocess = (ev) => {
                if (cancelled || collectedSamples >= maxSamples) return;
                const ch = ev.inputBuffer.getChannelData(0);
                pcmChunksRef.current.push(new Float32Array(ch));
                collectedSamples += ch.length;
              };
              source.connect(processor);
              processor.connect(silentGain);
              silentGain.connect(audioCtx.destination);
            }

            const samples = new Uint8Array(analyser.fftSize);
            const tick = (now: number) => {
              if (cancelled) return;
              if (now - lastMeterAt >= 65) {
                lastMeterAt = now;
                analyser.getByteTimeDomainData(samples);
                let sum = 0;
                for (let i = 0; i < samples.length; i++) {
                  const v = (samples[i] - 128) / 128;
                  sum += v * v;
                }
                const rms = Math.sqrt(sum / samples.length);
                if (rms >= SILENCE_RMS) {
                  if (!heardSound) {
                    heardSound = true;
                    setHasSignal(true);
                    setSilentWarn(false);
                  }
                }
                const norm = Math.max(0.14, Math.min(1, rms * 6.5));
                setBars((prev) => [...prev.slice(1), norm]);
              }
              rafId = window.requestAnimationFrame(tick);
            };
            rafId = window.requestAnimationFrame(tick);
          } catch {
            /* fall back to MediaRecorder below */
          }
        }

        // Secondary fallback: MediaRecorder (preferring AAC-LC MP4 for iOS Safari compatibility).
        if (typeof MediaRecorder !== "undefined") {
          const mime =
            ["audio/mp4;codecs=mp4a.40.2", "audio/mp4", "audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/ogg"].find((t) =>
              typeof MediaRecorder.isTypeSupported === "function" ? MediaRecorder.isTypeSupported(t) : false,
            ) ?? "";
          try {
            const rec = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
            recorderRef.current = rec;
            rec.ondataavailable = (ev) => {
              if (ev.data && ev.data.size > 0) chunksRef.current.push(ev.data);
            };
            rec.onstop = () => {
              const mode = actionRef.current;
              const chunks = chunksRef.current;
              chunksRef.current = [];
              const actualMime = (rec.mimeType || mime || "audio/mp4").split(";")[0].trim() || "audio/mp4";
              cleanup();
              if (cancelled || mode !== "finish" || chunks.length === 0) {
                if (!cancelled && mode === "finish") callbacksRef.current.onCancel();
                return;
              }
              const ext =
                actualMime.includes("mp4") || actualMime.includes("aac") || actualMime.includes("m4a")
                  ? "m4a"
                  : actualMime.includes("ogg")
                    ? "ogg"
                    : actualMime.includes("wav")
                      ? "wav"
                      : "webm";
              callbacksRef.current.onComplete(new File(chunks, buildVoiceFilename(ext), { type: actualMime }));
            };
            rec.start(250);
          } catch {
            /* PCM WAV capture still handles recording */
          }
        }

        startedAt = Date.now();
        setReady(true);
        secTimer = window.setInterval(() => {
          const elapsed = Date.now() - startedAt;
          setSeconds(Math.floor(elapsed / 1000));
          if (!heardSound && elapsed >= SILENCE_GRACE_MS) {
            setSilentWarn(true);
          }
        }, 500);
      } catch (err) {
        cleanup();
        if (!cancelled) {
          callbacksRef.current.onError(tr("无法开始录音：{message}。请检查麦克风权限。", { message: (err as Error).message }));
        }
      }
    }

    start();
    const onDeviceChange = () => void refreshDevices();
    navigator.mediaDevices?.addEventListener?.("devicechange", onDeviceChange);

    return () => {
      cancelled = true;
      navigator.mediaDevices?.removeEventListener?.("devicechange", onDeviceChange);
      actionRef.current = "discard";
      const rec = recorderRef.current;
      if (rec && rec.state !== "inactive") {
        try {
          rec.stop();
        } catch {
          cleanup();
        }
      } else {
        cleanup();
      }
    };
  }, [deviceId]);

  function finish() {
    const pcm = pcmChunksRef.current;
    if (pcm.length > 0) {
      actionRef.current = "discard";
      const copy = pcm.slice();
      pcmChunksRef.current = [];
      const sr = sampleRateRef.current;
      const rec = recorderRef.current;
      if (rec && rec.state !== "inactive") {
        try {
          rec.stop();
        } catch {
          /* ignore */
        }
      }
      cleanupRef.current();
      const wavBlob = encodeMonoWav16k(copy, sr);
      onComplete(new File([wavBlob], buildVoiceFilename("wav"), { type: "audio/wav" }));
      return;
    }

    const rec = recorderRef.current;
    if (!rec || rec.state === "inactive") {
      onCancel();
      return;
    }
    actionRef.current = "finish";
    rec.stop();
  }

  function cancel() {
    actionRef.current = "discard";
    pcmChunksRef.current = [];
    const rec = recorderRef.current;
    if (rec && rec.state !== "inactive") rec.stop();
    cleanupRef.current();
    onCancel();
  }

  function changeDevice(nextId: string) {
    saveMicId(nextId);
    setDeviceId(nextId);
  }

  const timeStr = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  const selectedDevice = devices.find((d) => d.deviceId === activeDeviceId) ?? devices[0] ?? null;
  const shownMicLabel = shortMicLabel(selectedDevice?.label || activeLabel);

  return (
    <div className="voice-rec-wrap">
      {silentWarn && (
        <div className="voice-rec-warn" role="alert">
          <Icon name="alert" size={13} />
          <span>{tr("未检测到声音，请检查麦克风")}</span>
        </div>
      )}
      <div className={`composer-box voice-rec-bar${silentWarn ? " is-silent" : ""}`} role="status" aria-live="polite">
        <button
          type="button"
          className="icon-btn voice-rec-cancel"
          autoFocus
          onClick={cancel}
          aria-label={tr("取消录音")}
          title={tr("取消录音")}
        >
          <Icon name="close" size={17} />
        </button>

        <span className="voice-rec-live">
          <span className="voice-rec-dot" aria-hidden />
          <span className="voice-rec-time">{ready ? timeStr : tr("正在连接麦克风…")}</span>
        </span>

        <span className="voice-meter" data-signal={hasSignal ? "active" : "quiet"} aria-hidden="true">
          {bars.map((v, i) => (
            <span
              key={i}
              className={`voice-meter-bar${v > 0.2 ? " hot" : ""}`}
              style={{ height: `${Math.round(v * 100)}%` }}
            />
          ))}
        </span>

        {devices.length > 1 && selectedDevice ? (
          <span
            className="voice-mic-pill"
            title={`${selectedDevice.label} · ${tr("切换麦克风（切换后会重新开始计时）")}`}
          >
            <Icon name="mic" size={14} />
            <span className="voice-mic-label">{shownMicLabel}</span>
            <Icon name="chevron" size={12} className="voice-mic-caret" />
            <select
              className="voice-mic-native-select"
              value={selectedDevice.deviceId}
              onChange={(e) => changeDevice(e.target.value)}
              aria-label={tr("切换麦克风")}
            >
              {devices.map((d) => (
                <option key={d.deviceId} value={d.deviceId}>
                  {d.label}
                </option>
              ))}
            </select>
          </span>
        ) : (
          activeLabel && (
            <span className="voice-mic-pill static" title={activeLabel}>
              <Icon name="mic" size={14} />
              <span className="voice-mic-label">{shortMicLabel(activeLabel)}</span>
            </span>
          )
        )}

        <button
          type="button"
          className="voice-rec-done"
          onClick={finish}
          disabled={!ready}
          aria-label={tr("完成录音")}
          title={tr("完成录音")}
        >
          <Icon name="check" size={16} />
        </button>
      </div>
    </div>
  );
}
