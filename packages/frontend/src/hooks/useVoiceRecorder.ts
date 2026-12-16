/**
 * Microphone recording for the command palette's voice input.
 *
 * `start()` asks for the microphone and records; `stop()` ends the recording and hands the
 * finished clip to `onRecorded` as a plain `data:audio/...;base64,` URL. A recording that runs
 * to `MAX_VOICE_RECORDING_MS` stops itself. The microphone is released as soon as recording
 * ends and on unmount, so the browser's "in use" indicator never outlives the recording.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  MAX_VOICE_RECORDING_MS,
  canRecordVoice,
  pickVoiceMimeType,
  toPlainAudioDataUrl,
} from '@/lib/voiceRecording';

export type VoiceRecorderError = 'denied' | 'failed';

export interface VoiceRecorder {
  /** Whether this browser can record (secure context, `MediaRecorder`, a microphone API). */
  supported: boolean;
  recording: boolean;
  /** Milliseconds recorded so far, while recording. */
  elapsedMs: number;
  error: VoiceRecorderError | null;
  start: () => Promise<void>;
  stop: () => void;
}

function readAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

export function useVoiceRecorder(onRecorded: (dataUrl: string) => void): VoiceRecorder {
  const [supported] = useState(canRecordVoice);
  const [recording, setRecording] = useState(false);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [error, setError] = useState<VoiceRecorderError | null>(null);

  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const tickRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const onRecordedRef = useRef(onRecorded);
  onRecordedRef.current = onRecorded;

  const release = useCallback(() => {
    if (tickRef.current) clearInterval(tickRef.current);
    tickRef.current = null;
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    recorderRef.current = null;
    setRecording(false);
    setElapsedMs(0);
  }, []);

  const stop = useCallback(() => {
    const recorder = recorderRef.current;
    if (recorder && recorder.state !== 'inactive') recorder.stop();
  }, []);

  const start = useCallback(async () => {
    if (!supported || recorderRef.current) return;
    setError(null);

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      const name = err instanceof DOMException ? err.name : '';
      setError(name === 'NotAllowedError' || name === 'SecurityError' ? 'denied' : 'failed');
      return;
    }

    const mimeType = pickVoiceMimeType();
    let recorder: MediaRecorder;
    try {
      recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
    } catch {
      stream.getTracks().forEach((track) => track.stop());
      setError('failed');
      return;
    }

    const chunks: Blob[] = [];
    recorder.ondataavailable = (event) => {
      if (event.data.size > 0) chunks.push(event.data);
    };
    recorder.onstop = () => {
      const type = recorder.mimeType || mimeType || 'audio/webm';
      release();
      if (chunks.length === 0) return;
      readAsDataUrl(new Blob(chunks, { type }))
        .then((raw) => {
          const dataUrl = toPlainAudioDataUrl(raw);
          if (dataUrl) onRecordedRef.current(dataUrl);
          else setError('failed');
        })
        .catch(() => setError('failed'));
    };

    streamRef.current = stream;
    recorderRef.current = recorder;
    recorder.start();
    setRecording(true);

    const startedAt = Date.now();
    tickRef.current = setInterval(() => {
      const elapsed = Date.now() - startedAt;
      setElapsedMs(elapsed);
      if (elapsed >= MAX_VOICE_RECORDING_MS) stop();
    }, 250);
  }, [supported, release, stop]);

  // Unmounting mid-recording discards the clip and frees the microphone.
  useEffect(
    () => () => {
      const recorder = recorderRef.current;
      if (recorder) {
        recorder.onstop = null;
        if (recorder.state !== 'inactive') recorder.stop();
      }
      if (tickRef.current) clearInterval(tickRef.current);
      streamRef.current?.getTracks().forEach((track) => track.stop());
    },
    [],
  );

  return { supported, recording, elapsedMs, error, start, stop };
}
