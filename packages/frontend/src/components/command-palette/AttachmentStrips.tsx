import { useTranslation } from 'react-i18next';
import { useDesktopStore } from '@/store';
import type { VoiceRecorder } from '@/hooks/useVoiceRecorder';
import { formatRecordingTime } from '@/lib/voiceRecording';
import styles from '@/styles/command-palette/CommandPalette.module.css';

/**
 * What the next message will carry besides its text. The recorder is passed in rather than
 * created here because the mic button drives the same one from the palette's icon cluster.
 */
export function AttachmentStrips({ voice }: { voice: VoiceRecorder }) {
  const { t } = useTranslation();
  const hasDrawing = useDesktopStore((state) => state.hasDrawing);
  const clearDrawing = useDesktopStore((state) => state.clearDrawing);
  const attachedImages = useDesktopStore((state) => state.attachedImages);
  const removeAttachedImage = useDesktopStore((state) => state.removeAttachedImage);
  const clearAttachedImages = useDesktopStore((state) => state.clearAttachedImages);
  const attachedAudio = useDesktopStore((state) => state.attachedAudio);
  const removeAttachedAudio = useDesktopStore((state) => state.removeAttachedAudio);

  return (
    <>
      {hasDrawing && (
        <div className={styles.drawingIndicator}>
          <span className={styles.drawingIcon}>&#9998;</span>
          <span>{t('commandPalette.drawing.attached')}</span>
          <button
            className={styles.clearDrawingButton}
            onClick={clearDrawing}
            title={t('commandPalette.drawing.clear')}
          >
            &times;
          </button>
        </div>
      )}
      {attachedImages.length > 0 && (
        <div className={styles.imageAttachStrip}>
          {attachedImages.map((src, i) => (
            <div key={i} className={styles.imageThumbWrapper}>
              <img src={src} className={styles.imageThumb} alt={`Attached ${i + 1}`} />
              <button
                className={styles.imageThumbRemove}
                onClick={() => removeAttachedImage(i)}
                title={t('commandPalette.image.remove')}
              >
                &times;
              </button>
            </div>
          ))}
          {attachedImages.length > 1 && (
            <button className={styles.clearAllImages} onClick={clearAttachedImages}>
              {t('commandPalette.image.clearAll')}
            </button>
          )}
        </div>
      )}
      {(attachedAudio.length > 0 || voice.recording || voice.error) && (
        <div className={styles.voiceAttachStrip}>
          {attachedAudio.map((src, i) => (
            <div key={i} className={styles.voiceClip}>
              <audio src={src} controls preload="metadata" className={styles.voiceClipPlayer} />
              <button
                className={styles.imageThumbRemove}
                onClick={() => removeAttachedAudio(i)}
                title={t('commandPalette.voice.remove')}
              >
                &times;
              </button>
            </div>
          ))}
          {voice.recording && (
            <span className={styles.voiceRecording} role="status">
              {t('commandPalette.voice.recording', {
                time: formatRecordingTime(voice.elapsedMs),
              })}
            </span>
          )}
          {voice.error && !voice.recording && (
            <span className={styles.voiceError} role="alert">
              {t(
                voice.error === 'denied'
                  ? 'commandPalette.voice.denied'
                  : 'commandPalette.voice.failed',
              )}
            </span>
          )}
        </div>
      )}
    </>
  );
}
