import axios from "axios";

/*
 * ============================================================
 * Voice messages: limits, metadata validation, upload checks
 * ============================================================
 *
 * A voice message is an ordinary message with
 *   attachmentType: "audio"
 *   attachment:     the uploaded file (same media storage as photos
 *                   and videos: Cloudinary, audio files live under the
 *                   "video" resource type)
 *   voice:          { durationMs, waveform, mimeType, size }
 *
 * The server never trusts the client's numbers blindly: every field is
 * range-checked, the waveform is clamped and rounded, and the uploaded
 * file itself is checked (HEAD request: real content type and size)
 * before the message is stored.
 * ============================================================
 */

export const VOICE_LIMITS = {
  minDurationMs: 500,
  maxDurationMs: 15 * 60 * 1000, // 15 minutes
  maxBytes: 12 * 1024 * 1024, // 15 min of 64 kbps AAC is ~7.2 MB
  waveformMin: 8,
  waveformMax: 64,
} as const;

export const VOICE_MIME_TYPES = [
  "audio/mp4",
  "audio/m4a",
  "audio/x-m4a",
  "audio/aac",
  "audio/mpeg",
  "audio/webm",
  "audio/ogg",
] as const;

const EXTENSIONS = /\.(m4a|mp4|aac|mp3|webm|ogg)$/i;

export interface VoiceMeta {
  durationMs: number;
  waveform: number[];
  mimeType: string;
  size: number;
}

export type VoiceCheck =
  | { ok: true; voice: VoiceMeta }
  | { ok: false; msg: string };

/** Validates and normalises the client's voice metadata (pure). */
export const parseVoiceMeta = (input: unknown): VoiceCheck => {
  if (!input || typeof input !== "object") {
    return { ok: false, msg: "Voice message details are missing" };
  }
  const v = input as Record<string, unknown>;

  const durationMs = Number(v.durationMs);
  if (!Number.isFinite(durationMs) || durationMs < VOICE_LIMITS.minDurationMs) {
    return { ok: false, msg: "Voice message is too short" };
  }
  if (durationMs > VOICE_LIMITS.maxDurationMs) {
    return { ok: false, msg: "Voice message is too long (15 minutes max)" };
  }

  if (
    !Array.isArray(v.waveform) ||
    v.waveform.length < VOICE_LIMITS.waveformMin ||
    v.waveform.length > VOICE_LIMITS.waveformMax ||
    !v.waveform.every((n) => typeof n === "number" && Number.isFinite(n))
  ) {
    return { ok: false, msg: "Invalid voice waveform" };
  }
  const waveform = (v.waveform as number[]).map(
    (n) => Math.round(Math.min(1, Math.max(0, n)) * 100) / 100
  );

  const mimeType = typeof v.mimeType === "string" ? v.mimeType.toLowerCase() : "";
  if (!(VOICE_MIME_TYPES as readonly string[]).includes(mimeType)) {
    return { ok: false, msg: "Unsupported audio format" };
  }

  const size = Number(v.size);
  if (!Number.isFinite(size) || size <= 0) {
    return { ok: false, msg: "Invalid audio file size" };
  }
  if (size > VOICE_LIMITS.maxBytes) {
    return { ok: false, msg: "Voice message file is too large" };
  }

  return {
    ok: true,
    voice: { durationMs: Math.round(durationMs), waveform, mimeType, size: Math.round(size) },
  };
};

/**
 * The upload must be an https file in our media storage. If
 * CLOUDINARY_CLOUD_NAME is set on the server, only that cloud is accepted.
 */
export const isAllowedAudioUrl = (raw: string): boolean => {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.host !== "res.cloudinary.com") return false;
  if (url.username || url.password) return false;
  const parts = url.pathname.split("/").filter(Boolean); // [cloud, "video", "upload", ...]
  if (parts.length < 4 || parts[1] !== "video" || parts[2] !== "upload") return false;
  const cloud = process.env.CLOUDINARY_CLOUD_NAME?.trim();
  if (cloud && parts[0] !== cloud) return false;
  return EXTENSIONS.test(url.pathname);
};

/**
 * Checks the stored file itself. Resolves with a reason string to reject,
 * "unavailable" when the check could not be made (network), or null if fine.
 */
export type AudioVerifier = (url: string) => Promise<string | null | "unavailable">;

const headVerifier: AudioVerifier = async (url) => {
  try {
    const res = await axios.head(url, {
      timeout: 6_000,
      maxRedirects: 2,
      validateStatus: () => true,
    });
    if (res.status === 404) return "Voice message file not found";
    if (res.status >= 400) return "unavailable";
    const type = String(res.headers["content-type"] ?? "").toLowerCase();
    // Cloudinary serves .m4a as audio/mp4 (sometimes video/mp4)
    if (!type.startsWith("audio/") && type !== "video/mp4") {
      return "Uploaded file is not audio";
    }
    const length = Number(res.headers["content-length"]);
    if (Number.isFinite(length) && length > VOICE_LIMITS.maxBytes) {
      return "Voice message file is too large";
    }
    return null;
  } catch {
    return "unavailable";
  }
};

let verifier: AudioVerifier | null =
  process.env.NODE_ENV === "test" || process.env.VOICE_VERIFY_DISABLED === "true"
    ? null
    : headVerifier;

/** Tests inject a fake; null skips the remote check. */
export const setAudioVerifier = (v: AudioVerifier | null): void => {
  verifier = v;
};

export const verifyAudioUpload = async (
  url: string
): Promise<string | null | "unavailable"> => (verifier ? verifier(url) : null);

/** "0:45", "12:03" */
export const formatVoiceDuration = (ms: number): string => {
  const total = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
};
