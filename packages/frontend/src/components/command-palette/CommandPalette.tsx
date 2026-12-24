/**
 * CommandPalette - Input for sending messages to the agent.
 *
 * On a phone it is a bottom sheet rather than a fixture. Collapsed it is a handle at
 * the bottom edge — the screen belongs to whatever card is open — and a pull-up on
 * that handle (or a tap) raises the input, the monitor tabs and the window tabs
 * together. The handle is shell DOM sitting at the very bottom, which is what lets
 * the gesture work without an overlay stealing touches from the app above it
 * (`useSheetHandleGesture`).
 */
import { useState, useCallback, useEffect, useRef, KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import {
  useIsConnected,
  sendMessage,
  sendWindowMessage,
  interrupt,
} from '@/hooks/useAgentConnection';
import { useDesktopStore } from '@/store';
import { AttachmentStrips } from './AttachmentStrips';
import { ContextResetButton } from './ContextResetButton';
import { MentionDropdown } from './MentionDropdown';
import { MessageStatusChip } from './MessageStatusChip';
import { CloseIcon, FolderIcon, MicIcon, PencilIcon, QrIcon } from './icons';
import { useImageDrop } from './useImageDrop';
import { useMentions } from './useMentions';
import { usePaletteHeight } from './usePaletteHeight';
import { useSheetHandleGesture } from './useSheetHandleGesture';
import { QrCodeModal } from '../overlays/QrCodeModal';
import { Taskbar } from '../taskbar/Taskbar';
import { MonitorTabs } from '../taskbar/MonitorTabs';
import { apiFetch, isRemoteMode } from '@/lib/api';
import { isComposingKey } from '@/lib/ime';
import { useVoiceRecorder } from '@/hooks/useVoiceRecorder';
import { PALETTE_SHEET_ID, openPaletteSheetWithKeyboard } from '@/lib/palette-sheet';
import styles from '@/styles/command-palette/CommandPalette.module.css';

export function CommandPalette() {
  const { t } = useTranslation();
  const [input, setInput] = useState('');
  const [isExpanded, setIsExpanded] = useState(false);
  const [qrCodeOpen, setQrCodeOpen] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const handleRef = useRef<HTMLButtonElement>(null);
  const isConnected = useIsConnected();
  const activeAgents = useDesktopStore((state) => state.activeAgents);
  const applyAction = useDesktopStore((state) => state.applyAction);
  const pencilMode = useDesktopStore((state) => state.pencilMode);
  const setPencilMode = useDesktopStore((state) => state.setPencilMode);
  const togglePencilMode = useDesktopStore((state) => state.togglePencilMode);
  // A drawing, image or recording alone is a sendable message. Only the yes/no is read
  // here; what is attached is `AttachmentStrips`'s business.
  const hasAttachments = useDesktopStore(
    (state) =>
      state.hasDrawing || state.attachedImages.length > 0 || state.attachedAudio.length > 0,
  );
  const addAttachedAudio = useDesktopStore((state) => state.addAttachedAudio);
  // Voice input is offered only where a model can hear it: every Codex agent runs on
  // gpt-6.3-astra, which takes audio; Claude takes none (the server says so in the prompt
  // if a recording reaches it anyway).
  const providerType = useDesktopStore((state) => state.providerType);
  const voice = useVoiceRecorder(addAttachedAudio);
  const voiceEnabled = voice.supported && providerType === 'codex';
  const isMobile = useDesktopStore((state) => state.formFactor === 'mobile');
  const sheetOpen = useDesktopStore((state) => state.paletteSheetOpen);
  const setPaletteSheetOpen = useDesktopStore((state) => state.setPaletteSheetOpen);

  // Only a phone has a sheet to collapse; on a desktop the palette is always on screen.
  const collapsed = isMobile && !sheetOpen;

  usePaletteHeight(containerRef, handleRef, collapsed);

  // Raising the sheet is a request for the keyboard: the gesture's whole purpose is to
  // get at the input field, and making the user tap the textarea afterwards would undo
  // half of it. Lowering it gives the focus back so the keyboard goes away with it.
  //
  // A sheet raised by a *gesture* is focused by `openPaletteSheetWithKeyboard` instead,
  // inside the touch handler — see there for why. This effect is what catches every other way
  // the sheet can open, and a second focus() on an already-focused textarea is a no-op.
  useEffect(() => {
    if (!isMobile) return;
    if (sheetOpen) textareaRef.current?.focus({ preventScroll: true });
    else {
      textareaRef.current?.blur();
      setIsExpanded(false);
    }
  }, [isMobile, sheetOpen]);

  const mentions = useMentions(input, setInput, textareaRef);
  const { setIndex: setMentionIndex, handleKey: handleMentionKey } = mentions;
  const { isDragOver, onPaste, dropHandlers } = useImageDrop();
  const handleGesture = useSheetHandleGesture();

  // Collapse the palette when the user's attention goes elsewhere. Focus alone can't
  // tell us this: clicking into an app iframe never fires a pointer event this document
  // can see, so a window `blur` (which *does* fire when an iframe takes focus) backs up
  // the outside-click listener.
  useEffect(() => {
    if (!isExpanded) return;

    const collapseIfOutside = (e: PointerEvent) => {
      if (!containerRef.current?.contains(e.target as Node)) setIsExpanded(false);
    };
    const collapseOnFocusLoss = () => {
      if (!containerRef.current?.contains(document.activeElement)) setIsExpanded(false);
    };

    document.addEventListener('pointerdown', collapseIfOutside);
    window.addEventListener('blur', collapseOnFocusLoss);
    return () => {
      document.removeEventListener('pointerdown', collapseIfOutside);
      window.removeEventListener('blur', collapseOnFocusLoss);
    };
  }, [isExpanded]);

  const canSend = isConnected && (input.trim() !== '' || hasAttachments);

  const handleSubmit = useCallback(() => {
    if (!canSend) return;
    const trimmed = input.trim();

    // Auto-exit pencil mode on send
    if (pencilMode) setPencilMode(false);

    // @appId prefix → route directly to the app agent
    const atMatch = trimmed.match(/^@(\S+)\s+([\s\S]+)$/);
    if (atMatch) {
      const [, targetAppId, message] = atMatch;
      const windows = useDesktopStore.getState().windows;
      const appWindow = Object.values(windows).find((w) => w.appId === targetAppId);
      if (appWindow) {
        sendWindowMessage(appWindow.id, message);
        setInput('');
        return;
      }
      // No matching open app window — fall through to monitor
    }

    sendMessage(trimmed);
    setInput('');
  }, [input, canSend, pencilMode, setPencilMode]);

  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLTextAreaElement>) => {
      // Let the IME consume keys while a syllable is still composing
      if (isComposingKey(e)) return;

      if (handleMentionKey(e)) return;

      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        handleSubmit();
      } else if (e.key === 'Escape') {
        setIsExpanded(false);
        const agentCount = Object.keys(activeAgents).length;
        if (agentCount > 0) {
          interrupt();
          applyAction({
            type: 'toast.show',
            id: `interrupt-${Date.now()}`,
            message:
              agentCount === 1
                ? t('commandPalette.toast.agentStopped')
                : t('commandPalette.toast.agentsStopped', { count: agentCount }),
            variant: 'info',
          });
        }
      }
    },
    [handleSubmit, activeAgents, applyAction, t, handleMentionKey],
  );

  const pencilButton = (
    <button
      className={styles.pencilButton}
      onClick={togglePencilMode}
      title={
        pencilMode
          ? t('commandPalette.tooltip.pencilExit')
          : t('commandPalette.tooltip.pencilEnter')
      }
      data-active={pencilMode}
    >
      <PencilIcon />
    </button>
  );

  const micButton = (
    <button
      className={styles.micButton}
      onClick={() => (voice.recording ? voice.stop() : void voice.start())}
      title={voice.recording ? t('commandPalette.voice.stop') : t('commandPalette.voice.record')}
      aria-pressed={voice.recording}
      data-active={voice.recording}
    >
      <MicIcon />
    </button>
  );

  return (
    <>
      {qrCodeOpen && <QrCodeModal onClose={() => setQrCodeOpen(false)} />}
      {/* The raised sheet's backdrop, as the shade has one: the card behind dims, and a tap
          on it puts the sheet away *instead of* landing on the card. A document-level
          pointerdown used to do the closing, and the same tap went on to press whatever
          was under it — an iframe's forwarded click included. */}
      {isMobile && sheetOpen && (
        <div
          className={styles.sheetBackdrop}
          data-palette-backdrop=""
          onClick={() => setPaletteSheetOpen(false)}
        />
      )}
      <div
        ref={containerRef}
        className={styles.container}
        data-expanded={isExpanded}
        data-collapsed={collapsed || undefined}
        // The palette is the phone's system bar: it stays put while the monitors slide
        // past behind it, and a pull on its handle is its own gesture, not a pan.
        data-no-pan=""
        // What a pull up moves while the finger is down — see `lib/palette-sheet`.
        data-gesture-layer="palette-pull"
      >
        {isMobile && (
          <button
            ref={handleRef}
            className={styles.sheetHandle}
            onClick={() =>
              sheetOpen ? setPaletteSheetOpen(false) : openPaletteSheetWithKeyboard()
            }
            {...handleGesture}
            aria-expanded={sheetOpen}
            aria-controls={PALETTE_SHEET_ID}
            aria-label={t(sheetOpen ? 'commandPalette.sheet.close' : 'commandPalette.sheet.open')}
          >
            <span className={styles.sheetGrip} />
            {collapsed && (
              <span className={styles.sheetHint}>{t('commandPalette.sheet.hint')}</span>
            )}
          </button>
        )}
        {/* `inert` and not just `hidden`: collapsed, the sheet is still laid out (its own
            height is what the collapse transform is measured against), so without this its
            buttons stay tabbable and its textarea stays focusable off the bottom edge. */}
        <div id={PALETTE_SHEET_ID} inert={collapsed}>
          <AttachmentStrips voice={voice} />
          {/* Monitor switcher sits above the bar, as its own row — same relationship
            the taskbar row has below it, just on the other side. On a phone both rows
            move into the pull-down shade: down here they would be two strips of a small
            screen stacked on a sheet that is collapsed most of the time. */}
          {!isMobile && <MonitorTabs />}
          <div className={styles.inputRow}>
            {/* Single glass bar: icon cluster, textarea, and Send share one surface. */}
            <div className={styles.inputWrapper} data-dragover={isDragOver} {...dropHandlers}>
              <div className={styles.actionButtons}>
                {isRemoteMode() && (
                  <button
                    className={styles.qrButton}
                    onClick={() => setQrCodeOpen((v) => !v)}
                    title={t('commandPalette.menu.qrCode')}
                    data-active={qrCodeOpen}
                  >
                    <QrIcon />
                  </button>
                )}
                {/* On a phone this row is under the thumb all session, so the slot the
                    reset held goes to the pen — the more frequent action — and the reset
                    moves up to the pull-down shade, where it takes a deliberate reach. */}
                {isMobile ? pencilButton : <ContextResetButton className={styles.resetButton} />}
                <button
                  className={styles.closeAllButton}
                  onClick={() => {
                    const state = useDesktopStore.getState();
                    const windowIds = Object.keys(state.windows);
                    for (const id of windowIds) state.userCloseWindow(id);
                  }}
                  title={t('commandPalette.tooltip.closeAll')}
                >
                  <CloseIcon />
                </button>
                {!isMobile && pencilButton}
                {voiceEnabled && micButton}
                {/* Opens a native folder picker on the server's machine — never the phone's. */}
                {!isMobile && (
                  <button
                    className={styles.folderButton}
                    onClick={async () => {
                      try {
                        const res = await apiFetch('/api/pick-directory', { method: 'POST' });
                        const data = await res.json();
                        if (data.path) {
                          sendMessage(`<ui:click>mount: ${data.path}</ui:click>`);
                        }
                      } catch {
                        /* dialog failed or cancelled */
                      }
                    }}
                    title={t('commandPalette.tooltip.mountFolder')}
                  >
                    <FolderIcon />
                  </button>
                )}
              </div>

              <MentionDropdown {...mentions} />
              <textarea
                ref={textareaRef}
                data-palette-input=""
                className={styles.input}
                value={input}
                onChange={(e) => {
                  setInput(e.target.value);
                  setMentionIndex(0);
                }}
                onKeyDown={handleKeyDown}
                onPaste={onPaste}
                onFocus={() => setIsExpanded(true)}
                placeholder={
                  !isConnected
                    ? t('commandPalette.placeholder.connecting')
                    : isExpanded
                      ? t('commandPalette.placeholder.expanded')
                      : t('commandPalette.placeholder.default')
                }
                disabled={!isConnected}
                rows={isExpanded ? 3 : 1}
              />
              <button className={styles.sendButton} onClick={handleSubmit} disabled={!canSend}>
                {t('commandPalette.send')}
              </button>
            </div>
          </div>
          <MessageStatusChip />
          {/* Fixed slot for the window tabs — a phone's are in the shade instead, and
            an empty slot there would only be 31px of the palette's own height. */}
          {!isMobile && (
            <div className={styles.taskbarSlot}>
              <Taskbar />
            </div>
          )}
        </div>
      </div>
    </>
  );
}
