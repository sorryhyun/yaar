import { useMemo } from 'react';
import { useDesktopStore } from '@/store';
import type { MessageStatus } from '@/store/slices/messageStatusSlice';
import styles from '@/styles/command-palette/CommandPalette.module.css';

function statusClass(status: MessageStatus['status']): string {
  if (status === 'failed') return styles.messageStatusFailed;
  if (status === 'unsent') return styles.messageStatusUnsent;
  if (status === 'queued') return styles.messageStatusQueued;
  return styles.messageStatusAccepted;
}

function statusLabel(status: MessageStatus): string {
  if (status.status === 'failed') return status.error ?? 'Message failed';
  // Not "sending". It is not on its way — it is sitting in the outbox waiting for a
  // connection, and it will go out by itself when one comes back.
  if (status.status === 'unsent') return 'Not sent — waiting to reconnect';
  if (status.status === 'queued') return `Queued (position ${status.position})`;
  return 'Accepted';
}

export function MessageStatusChip() {
  const messageStatuses = useDesktopStore((state) => state.messageStatuses);

  // Failure outranks everything: a message that will not run is the one thing the user has
  // to know about, and it used to be the one thing they could not see — the chip stayed on
  // "queued" for a message the server had already dropped. `unsent` ranks next: it is a
  // command still sitting in the outbox because the socket was down.
  const activeStatus = useMemo((): MessageStatus | null => {
    const entries = Object.values(messageStatuses);
    if (entries.length === 0) return null;
    return (
      entries.find((e) => e.status === 'failed') ??
      entries.find((e) => e.status === 'unsent') ??
      entries.find((e) => e.status === 'queued') ??
      entries.find((e) => e.status === 'accepted') ??
      null // Don't show 'sent' — avoid flicker for fast responses
    );
  }, [messageStatuses]);

  if (!activeStatus) return null;
  return <div className={statusClass(activeStatus.status)}>{statusLabel(activeStatus)}</div>;
}
