import { useEffect, useRef, useState } from "react";
import { tr } from "../i18n";
import { encodeMonoWav16k } from "../wav";
import { confirmDialog } from "./Dialog";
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

function Clip({ file }: { file: File }) {
  const [url, setUrl] = useState("");
  useEffect(() => {
    const src = URL.createObjectURL(file);
    setUrl(src);
    return () => URL.revokeObjectURL(src);
  }, [file]);
  return <audio style={{ maxWidth: "100%" }} controls src={url || undefined} aria-label={file.name} />;
}

type RecorderProps = {
  onComplete: (files: File[]) => void;
  onCancel: () => void;
  onError: (message: string) => void;
};

export default function VoiceRecorderBar({ onComplete, onCancel, onError }: RecorderProps) {
  const [deviceId, setDeviceId] = useState(savedMicId);
  const [clips, setClips] = useState<File[]>([]);
  const [error, setError] = useState("");
  const [elapsed, setElapsed] = useState(0);
  function segment(file: File, next: string | null, interrupted: boolean, seconds: number) {
    setElapsed(n => n + seconds);
    const numbered = new File([file], (clips.length + 1) + "-" + file.name, { type: file.type });
    const files = [...clips, numbered];
    if (interrupted) {
      setClips(files);
      setError(tr("录音中断，已保留可用片段。"));
    } else if (next !== null) {
      setClips(files);
      setDeviceId(next);
    } else onComplete(clips.length ? files : [file]);
  }
  return <div className="voice-rec-wrap">
    {clips.length > 0 && <div style={{ maxHeight: "24dvh", overflow: "auto" }}>
      <div className="small">{tr("已保留 {n} 段，完成后一起添加。", { n: clips.length })}</div>
      {clips.map((file, i) => <Clip key={i} file={file} />)}
    </div>}
    {error ? <div role="alert">{error}
      <button className="btn" onClick={onCancel}>{tr("放弃录音")}</button>
      <button className="btn primary" onClick={() => onComplete(clips)}>{tr("完成录音")}</button>
    </div> : <Capture key={clips.length} elapsed={elapsed} deviceId={deviceId} switching={clips.length > 0} onSegment={segment}
      onCancel={clips.length ? () => setError(tr("本段已取消，之前的录音仍保留。")) : onCancel} onError={clips.length ? setError : onError} />}
  </div>;
}

function Capture({ deviceId, elapsed, switching, onSegment, onCancel, onError }: Omit<RecorderProps, "onComplete"> & {
  deviceId: string;
  elapsed: number;
  switching: boolean;
  onSegment: (file: File, next: string | null, interrupted: boolean, seconds: number) => void;
}) {
  const nextDevice = useRef<string | null>(null);
  const interrupted = useRef(false);
  const finishing = useRef(false);
  const started = useRef(0);
  const onComplete = (file: File) => onSegment(file, nextDevice.current, interrupted.current, Math.round((Date.now() - started.current) / 1000));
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
          if (!switching && deviceId && err instanceof DOMException && (err.name === "OverconstrainedError" || err.name === "NotFoundError")) {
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
        if (switching) saveMicId(deviceId);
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
            rec.ondataavailable = (ev) => {
              if (!cancelled && recorderRef.current === rec && ev.data && ev.data.size > 0) chunksRef.current.push(ev.data);
            };
            rec.onstop = () => {
              if (cancelled || recorderRef.current !== rec) { cleanup(); return; }
              if (!finishing.current && rec.state === "inactive") {
                interrupted.current = true;
                finish();
                if (actionRef.current === "discard") return;
              }
              const mode = actionRef.current;
              const chunks = chunksRef.current;
              chunksRef.current = [];
              const actualMime = (rec.mimeType || mime || "audio/mp4").split(";")[0].trim() || "audio/mp4";
              cleanup();
              if (cancelled || mode !== "finish" || chunks.length === 0) {
                if (mode === "finish") callbacksRef.current.onError(tr("本段未录到音频。"));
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
            recorderRef.current = rec;
          } catch {
            /* PCM WAV capture still handles recording */
          }
        }

        if (!recorderRef.current && !processor) throw new Error(tr("本段未录到音频。"));
        track?.addEventListener?.("ended", () => {
          if (cancelled || finishing.current) return;
          interrupted.current = true;
          finish();
        }, { once: true });
        started.current = startedAt = Date.now();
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
    if (finishing.current) return;
    finishing.current = true;
    setReady(false);
    const pcm = pcmChunksRef.current;
    if (pcm.length > 0 && (!chunksRef.current.length || pcm.length * 4096 < sampleRateRef.current * MAX_PCM_SECONDS)) {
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
    if (!rec) {
      onError(tr("本段未录到音频。"));
      return;
    }
    actionRef.current = "finish";
    if (rec.state !== "inactive") rec.stop();
  }

  function cancel() {
    if (finishing.current) return;
    finishing.current = true;
    actionRef.current = "discard";
    pcmChunksRef.current = [];
    const rec = recorderRef.current;
    if (rec && rec.state !== "inactive") rec.stop();
    cleanupRef.current();
    onCancel();
  }

  async function changeDevice(nextId: string) {
    if (nextId === activeDeviceId || !ready || finishing.current) return;
    if (!await confirmDialog({ title: tr("切换麦克风"), body: tr("当前录音会保留为独立片段，完成前不上传。"),
      confirmLabel: tr("保留本段并换麦"), cancelLabel: tr("继续用原麦") })) return;
    nextDevice.current = nextId;
    finish();
  }

  const timeStr = `${Math.floor((elapsed + seconds) / 60)}:${String((elapsed + seconds) % 60).padStart(2, "0")}`;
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
              className="voice-mic-native-select" disabled={!ready}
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
