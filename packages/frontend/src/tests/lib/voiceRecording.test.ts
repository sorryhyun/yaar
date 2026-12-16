import { describe, it, expect } from 'bun:test';
import {
  VOICE_MIME_CANDIDATES,
  formatRecordingTime,
  pickVoiceMimeType,
  toPlainAudioDataUrl,
} from '@/lib/voiceRecording';

describe('toPlainAudioDataUrl', () => {
  it('drops codec parameters from the media type, keeping the payload', () => {
    expect(toPlainAudioDataUrl('data:audio/webm;codecs=opus;base64,GkXf')).toBe(
      'data:audio/webm;base64,GkXf',
    );
  });

  it('leaves a plain audio data URL as it is', () => {
    expect(toPlainAudioDataUrl('data:audio/ogg;base64,T2dn')).toBe('data:audio/ogg;base64,T2dn');
  });

  it('refuses anything that is not a base64 audio data URL', () => {
    expect(toPlainAudioDataUrl('data:image/png;base64,iVBO')).toBeNull();
    expect(toPlainAudioDataUrl('data:audio/webm,raw')).toBeNull();
    expect(toPlainAudioDataUrl('not a url')).toBeNull();
  });
});

describe('pickVoiceMimeType', () => {
  it('takes the first format the recorder supports', () => {
    expect(pickVoiceMimeType((t) => t.startsWith('audio/ogg'))).toBe('audio/ogg;codecs=opus');
    expect(pickVoiceMimeType((t) => t === 'audio/mp4')).toBe('audio/mp4');
  });

  it('leaves the choice to the browser when it supports none of them', () => {
    expect(pickVoiceMimeType(() => false)).toBeUndefined();
  });

  it('only ever offers formats codex accepts', () => {
    for (const type of VOICE_MIME_CANDIDATES) {
      expect(['audio/webm', 'audio/ogg', 'audio/mp4']).toContain(type.split(';')[0]);
    }
  });
});

describe('formatRecordingTime', () => {
  it('reads as m:ss', () => {
    expect(formatRecordingTime(0)).toBe('0:00');
    expect(formatRecordingTime(9_999)).toBe('0:09');
    expect(formatRecordingTime(65_000)).toBe('1:05');
  });
});
