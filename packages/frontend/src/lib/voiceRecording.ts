/**
 * Pure helpers behind the palette's voice input (`hooks/useVoiceRecorder.ts`).
 *
 * The server forwards a recording to Codex as an inline `UserInput` `audio` item, which codex
 * passes to the Responses API unchanged — so what leaves here has to be a format the model
 * accepts (codex's own list for a local file: wav, mp3, m4a, webm, ogg) in a plain
 * `data:<type>;base64,` URL, with no codec parameters inside the media type.
 */

/** Longest recording the palette keeps; the recorder stops itself here. */
export const MAX_VOICE_RECORDING_MS = 5 * 60 * 1000;

/** Recorder formats in order of preference, all of them ones codex accepts. */
export const VOICE_MIME_CANDIDATES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/ogg;codecs=opus',
  'audio/ogg',
  'audio/mp4',
] as const;

/** Whether this browser can record at all: `MediaRecorder`, a microphone API, a secure context. */
export function canRecordVoice(): boolean {
  return (
    globalThis.isSecureContext === true &&
    typeof MediaRecorder !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    typeof navigator.mediaDevices?.getUserMedia === 'function'
  );
}

/**
 * The first candidate format the recorder supports, or undefined to let the browser choose.
 * `isSupported` is injected so the choice is testable without a `MediaRecorder`.
 */
export function pickVoiceMimeType(
  isSupported: (type: string) => boolean = (type) => MediaRecorder.isTypeSupported(type),
): string | undefined {
  return VOICE_MIME_CANDIDATES.find((type) => isSupported(type));
}

/**
 * A recording's data URL with the media type reduced to `type/subtype`.
 *
 * `FileReader.readAsDataURL` keeps a blob's codec parameters (`data:audio/webm;codecs=opus;
 * base64,...`), which is a valid data URL but not a plain audio media type. Returns null for
 * anything that is not a base64 `audio/` data URL.
 */
export function toPlainAudioDataUrl(dataUrl: string): string | null {
  const comma = dataUrl.indexOf(',');
  if (comma < 0) return null;
  const header = dataUrl.slice(0, comma);
  const match = /^data:(audio\/[\w.+-]+)(?:;[^,]*)?;base64$/i.exec(header);
  if (!match) return null;
  return `data:${match[1].toLowerCase()};base64,${dataUrl.slice(comma + 1)}`;
}

/** `m:ss` for a recording's elapsed time. */
export function formatRecordingTime(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${seconds.toString().padStart(2, '0')}`;
}
