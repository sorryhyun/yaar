/**
 * The Desktop Store - where AI decisions become UI reality.
 *
 * When the AI emits an action like:
 *   {"type": "window.create", "windowId": "w1", "title": "Hello", ...}
 *
 * This store processes it and updates the state, causing React to render
 * the new window. The AI literally controls what appears on screen.
 */
import { create } from 'zustand';
import { immer } from 'zustand/middleware/immer';
import type { DesktopStore } from './types';
import type {
  DeliveredAction,
  DesktopShortcut,
  WindowCreateAction,
  ActiveAgentSnapshot,
} from '@yaar/shared';
import { DEFAULT_MONITOR_ID, isWindowAction } from '@yaar/shared';
// Import all slice creators
import {
  createWindowsSlice,
  createNotificationsSlice,
  createToastsSlice,
  createDialogsSlice,
  createConnectionSlice,
  createDebugSlice,
  createAgentsSlice,
  createUiSlice,
  createSettingsSlice,
  createFeedbackSlice,
  createInteractionsSlice,
  createQueuedActionsSlice,
  createDrawingSlice,
  createImageAttachSlice,
  createVoiceAttachSlice,
  createCliSlice,
  createMonitorSlice,
  createUserPromptsSlice,
  createMessageStatusSlice,
  createOutboxSlice,
} from './slices';

// Import pure mutation functions for batched action processing
import { applyWindowAction, removeWindow } from './slices/windowsSlice';
import { toWindowKey, monitorOfWindowId } from './helpers';
import { notifyIframeClose } from './iframe-bridge';
import { applyNotificationAction } from './slices/notificationsSlice';
import { applyToastAction } from './slices/toastsSlice';
import { applyDialogAction } from './slices/dialogsSlice';
import { applyUserPromptAction } from './slices/userPromptsSlice';
import { logActivity, trimActivityLog } from './slices/debugSlice';
import { handleClipboardAction } from './clipboard';

// Import iframe bridge (circular import — safe, only accessed at runtime)
import {
  captureWindow,
  initIframeMessageHandlers,
  initNotificationBroadcaster,
  initDeviceBroadcaster,
  initHostDownloadHandler,
} from './iframe-bridge';

/**
 * agentId → the monitor it is working for, for the agents where that can be told at all.
 *
 * `ActiveAgent` carries no monitorId: it is minted from AGENT_THINKING, which names only
 * the agent. Two other things in the store do know. Every CLI entry an agent produced is
 * filed under a monitor, and a window agent is bound to a window, which is bound to a
 * monitor — so the transcript and `windowAgents` are the witnesses.
 *
 * An agent whose witnesses disagree is recorded as `undefined` (unattributable) rather
 * than last-writer-wins, so a scoped reset leaves it running instead of clearing an agent
 * that may belong to another monitor.
 */
function mapAgentsToMonitors(state: DesktopStore): Map<string, string | undefined> {
  const placed = new Map<string, string | undefined>();
  const note = (agentId: string | undefined, monitorId: string | undefined) => {
    if (!agentId || !monitorId) return;
    if (placed.has(agentId) && placed.get(agentId) !== monitorId) placed.set(agentId, undefined);
    else placed.set(agentId, monitorId);
  };

  for (const entry of Object.values(state.cliStreaming)) note(entry.agentId, entry.monitorId);
  for (const [monitorId, entries] of Object.entries(state.cliHistory)) {
    for (const entry of entries) note(entry.agentId, entry.monitorId || monitorId);
  }
  // Keyed by agentId — the window is in the value, not the key (see `registerWindowAgent`).
  for (const agent of Object.values(state.windowAgents)) {
    note(agent.agentId, monitorOfWindowId(state.windows, agent.windowId));
  }
  return placed;
}

/** Everything `asyncActionRunner` hands back rather than claims. */
type SyncAction = Exclude<
  DeliveredAction,
  {
    type:
      'window.capture' | 'user.clipboard.read' | 'user.clipboard.write' | 'desktop.updateSettings';
  }
>;

/**
 * The actions that reach outside the store — the DOM, the clipboard, the settings
 * endpoint — and each finish with a `set()` of their own. Running one inside an Immer
 * recipe is a bug, so this hands back the work rather than doing it, and hands back the
 * action itself for everything that belongs in `applySyncAction` instead.
 *
 * Being both the predicate and the work is the point: `SyncAction` names the same types
 * again, but only as a claim the compiler checks — a type it excludes that has no case here
 * fails at `default`, and one it does not exclude has to be routed by `applySyncAction`.
 */
function asyncActionRunner(action: DeliveredAction): { run: () => void } | { sync: SyncAction } {
  switch (action.type) {
    case 'window.capture': {
      // Needs the live DOM. Server stamps a scoped handle on windowId — use it directly.
      const { windowId, requestId } = action;
      if (!requestId) return { run: () => {} };
      return { run: () => captureWindow(windowId, requestId) };
    }

    // The clipboard is reached through `navigator`, not through store state — same shape
    // as `window.capture`: do the async work, answer the socket, hold nothing.
    case 'user.clipboard.read':
    case 'user.clipboard.write':
      return { run: () => void handleClipboardAction(action) };

    // `applyServerSettings` is a `set()` in its own right, so it cannot run inside one.
    case 'desktop.updateSettings': {
      const { settings } = action;
      return { run: () => useDesktopStore.getState().applyServerSettings(settings) };
    }

    default:
      return { sync: action };
  }
}

/**
 * Everything else: a pure mutation of the Immer draft, routed by type.
 *
 * This is the only routing table. It was two — one per entry point, sixty lines apart,
 * every action type implemented twice — and they had already drifted: `desktop.refreshApps`
 * was a slice action on one side and an inline `+= 1` on the other. The `never` makes an
 * action type nobody routes a compile error; at runtime an unknown one, from a newer
 * server, is only warned about.
 */
function applySyncAction(state: DesktopStore, action: SyncAction): void {
  if (isWindowAction(action)) {
    applyWindowAction(state, action);
    return;
  }

  switch (action.type) {
    case 'notification.show':
    case 'notification.dismiss':
      applyNotificationAction(state, action);
      break;
    case 'toast.show':
    case 'toast.dismiss':
      applyToastAction(state, action);
      break;
    case 'dialog.confirm':
    case 'dialog.close':
      applyDialogAction(state, action);
      break;
    case 'user.prompt.show':
    case 'user.prompt.dismiss':
      applyUserPromptAction(state, action);
      break;
    case 'app.badge':
      if (action.count > 0) state.appBadges[action.appId] = action.count;
      else delete state.appBadges[action.appId];
      break;
    case 'desktop.refreshApps':
      state.appsVersion += 1;
      break;
    case 'desktop.createShortcut':
      state.shortcuts.push(action.shortcut);
      break;
    case 'desktop.removeShortcut': {
      const { shortcutId } = action;
      state.shortcuts = state.shortcuts.filter((s) => s.id !== shortcutId);
      break;
    }
    case 'desktop.updateShortcut': {
      const { shortcutId, updates } = action;
      const sc = state.shortcuts.find((s) => s.id === shortcutId);
      if (sc) Object.assign(sc, updates);
      break;
    }
    default: {
      const unhandled: never = action;
      console.warn(`[applyAction] Unhandled action type: ${(unhandled as DeliveredAction).type}`);
    }
  }
}

export const useDesktopStore = create<DesktopStore>()(
  immer((...a) => ({
    // Combine all slices
    ...createWindowsSlice(...a),
    ...createNotificationsSlice(...a),
    ...createToastsSlice(...a),
    ...createDialogsSlice(...a),
    ...createUserPromptsSlice(...a),
    ...createConnectionSlice(...a),
    ...createDebugSlice(...a),
    ...createAgentsSlice(...a),
    ...createUiSlice(...a),
    ...createSettingsSlice(...a),
    ...createFeedbackSlice(...a),
    ...createInteractionsSlice(...a),
    ...createQueuedActionsSlice(...a),
    ...createDrawingSlice(...a),
    ...createImageAttachSlice(...a),
    ...createVoiceAttachSlice(...a),
    ...createCliSlice(...a),
    ...createMonitorSlice(...a),
    ...createMessageStatusSlice(...a),
    ...createOutboxSlice(...a),

    // Desktop-level state
    appBadges: {} as Record<string, number>,
    appsVersion: 0,
    appKeybindings: {} as Record<string, string[]>,
    shortcuts: [] as DesktopShortcut[],
    setShortcuts: (shortcuts: DesktopShortcut[]) => {
      const [set] = a;
      set((state) => {
        state.shortcuts = shortcuts;
      });
    },
    setAppKeybindings: (keybindings: Record<string, string[]>) => {
      const [set] = a;
      set((state) => {
        state.appKeybindings = keybindings;
      });
    },
    bumpAppsVersion: () => {
      const [set] = a;
      set((state) => {
        state.appsVersion += 1;
      });
    },

    // Action router — one table, two entry points. `applyAction` is one action, straight
    // from a UI gesture; `applyActions` is a server batch that must land in a single
    // Immer transaction so a fifty-action turn is one re-render, not fifty.
    applyAction: (action: DeliveredAction) => {
      const [set] = a;
      const routed = asyncActionRunner(action);
      set((state) => {
        const draft = state as DesktopStore;
        logActivity(draft, action);
        trimActivityLog(draft);
        if ('sync' in routed) applySyncAction(draft, routed.sync);
      });
      if ('run' in routed) routed.run();
    },

    applyActions: (actions: DeliveredAction[]) => {
      if (actions.length === 0) return;
      const [set] = a;

      // Partition *without running*: the async half reaches the DOM, the clipboard and
      // the settings endpoint, and has to see the state the sync half leaves behind — so
      // its work is held as a thunk until the recipe below has closed. The predicate and
      // the work are the same function, which is what stops this partition drifting from
      // the branches it has to match; it used to be a list of three type strings sixty
      // lines away from them, and an action that grew its own `set()` without being added
      // here would have been run inside an Immer recipe with nothing to catch it.
      const deferred: Array<() => void> = [];
      const syncActions: SyncAction[] = [];
      for (const action of actions) {
        const routed = asyncActionRunner(action);
        if ('run' in routed) deferred.push(routed.run);
        else syncActions.push(routed.sync);
      }

      set((state) => {
        const draft = state as DesktopStore;
        for (const action of actions) logActivity(draft, action);
        for (const action of syncActions) applySyncAction(draft, action);
        trimActivityLog(draft);
      });

      for (const run of deferred) run();
    },

    /**
     * Converge on the server's answer to "what is here" — including what is *not*.
     *
     * The reconnect path used to re-send `window.create` for every live window and let the
     * client merge them in. Merging can only ever *add*, so everything that happened during
     * the gap in the other direction was invisible: a window an agent closed while the
     * socket was down stayed on screen, clickable, wired to a window the server had already
     * forgotten; a spinner for an agent that finished mid-outage ran until the tab was
     * reloaded; a dialog that expired unanswered still offered its buttons.
     *
     * So the snapshot is authoritative and this *replaces*. Every surface it covers —
     * windows, notifications, dialogs, prompts, running agents — is rebuilt from it, and
     * anything the server did not name is gone. The surfaces are re-materialized by running
     * their creating actions through the ordinary reducer, so a restored window is built by
     * exactly the same code as a live one and cannot drift from it.
     *
     * Message status is the one thing deliberately not replaced: the client's outbox knows
     * what it sent, and resending rebuilds status from the acks that come back. See
     * `slices/outboxSlice.ts`.
     */
    applySnapshot: (
      actions: DeliveredAction[],
      agents: ActiveAgentSnapshot[],
      sharedWindows?: string[],
    ) => {
      const [set] = a;

      // A snapshot always names windows by their scoped handle ("0/notes"); the fallback
      // mirrors applyWindowAction for anything that isn't.
      const snapshotKey = (action: DeliveredAction<WindowCreateAction>): string => {
        const rawId = action.windowId;
        if (rawId.includes('/')) return rawId;
        const monitorId =
          action.monitorId ?? useDesktopStore.getState().activeMonitorId ?? DEFAULT_MONITOR_ID;
        return toWindowKey(monitorId, rawId);
      };

      const { windows: held, iframeTokensStale } = useDesktopStore.getState();

      /**
       * The snapshot's actions, with the iframe token of every window we are *already
       * showing* left as it is.
       *
       * The server re-mints a token for every iframe window it reports
       * (`refreshRestoredWindowActions`), because a snapshot also answers a client whose
       * tokens were minted by a process that is gone. But a token rides in the iframe's
       * `src` (`IframeRenderer`), so writing a new one navigates the frame — and a resync
       * is not only a reconnect: `useClientPresence` fires one every time the tab comes
       * back from being hidden. On a phone that is every app switch, and it was reloading
       * every open app, which is how devtools kept coming back with no project open and
       * its agent re-cloned work that was already there.
       *
       * Keeping ours is safe because a re-mint does not revoke its predecessor
       * (`http/iframe-tokens.ts`) — our token is still live for as long as the process
       * that minted it is. After a changed incarnation, take the snapshot's fresh
       * tokens instead. This needs neither a grace timer nor per-window HTTP requests.
       */
      const reconciled = actions.map((action) => {
        if (iframeTokensStale) return action;
        if (action.type !== 'window.create') return action;
        const token = held[snapshotKey(action)]?.iframeToken;
        if (!token || !action.iframeToken || token === action.iframeToken) return action;
        return { ...action, iframeToken: token };
      });

      // The windows the server still has.
      const liveWindowKeys = new Set(
        reconciled.filter((action) => action.type === 'window.create').map(snapshotKey),
      );

      // Drop what the server does not have, before rebuilding what it does.
      const stale = Object.keys(useDesktopStore.getState().windows).filter(
        (key) => !liveWindowKeys.has(key),
      );
      for (const key of stale) notifyIframeClose(key);

      set((state) => {
        for (const key of stale) removeWindow(state, key);

        // Surfaces the snapshot is authoritative for: emptied here, refilled below from the
        // snapshot's own actions. A dialog answered during the gap does not come back.
        state.notifications = {};
        state.dialogs = {};
        state.userPrompts = {};

        // Who is actually still working. This is the spinner that used to run forever.
        state.activeAgents = {};
        for (const agent of agents) {
          state.activeAgents[agent.agentId] = {
            id: agent.agentId,
            status: agent.status,
            startedAt: Date.now(),
            // The snapshot says an agent is busy, not since when — a reconnect cannot
            // recover the phase's real start, so the timer restarts here rather than
            // claiming a duration it does not know.
            statusSince: Date.now(),
            subagentCount: 0,
            // Sent, not parsed: the id is the turn's role when there is one, but can be an
            // instanceId with no prefix to read a tier off. The fallback is
            // `agentKindFromRole`'s own default, for an older server that sends no kind.
            kind: agent.kind ?? 'monitor',
            ...(agent.monitorId ? { monitorId: agent.monitorId } : {}),
          };
        }
      });

      useDesktopStore.getState().applyActions(reconciled);
      set((state) => {
        state.iframeTokensStale = false;
        // Share state is replace-state too, applied once the windows exist. An older
        // server sends none, and then there is nothing to say either way.
        if (sharedWindows) {
          const shared = new Set(sharedWindows);
          for (const [key, win] of Object.entries(state.windows)) {
            win.sharedExternally = shared.has(key);
          }
        }
      });
    },

    /**
     * Forget the conversation, keep the desktop.
     *
     * Scoped to one monitor: only state that carries that monitor's identity is cleared,
     * because the reset was issued from that desktop and means that desktop. Resetting
     * while looking at monitor 2 used to wipe monitor 1's transcript, its spinners, and
     * every monitor's queued outbound work — a session-wide clear dressed up as a
     * per-desktop button.
     *
     * Two rules make that safe:
     *
     *  - **Attribute, then clear.** A field is only cleared when its own monitor can be
     *    established — from a scoped window key, a `monitorId` the model carries, or the
     *    agent→monitor map built below. Anything unattributable is *left*: a stale
     *    spinner or an extra queued interaction is recoverable, another monitor's wiped
     *    transcript is not.
     *  - **The `pending*` arrays are filtered, not dropped.** They are outbound drain
     *    queues, not display state — every item in them is work this client owes the
     *    server. Emptying them because a different monitor was reset loses that work
     *    silently: an app protocol response never answered, an interaction the agent
     *    never hears about.
     *
     * Windows, zOrder, focusedWindowId, monitors, shortcuts and appBadges are preserved —
     * a reset clears context, not the screen.
     */
    resetDesktop: (monitorId: string) => {
      const [set, get] = a;

      // Read the agent→monitor evidence before anything is cleared: the CLI history is
      // half of that evidence and is about to be emptied for this monitor.
      const agentMonitors = mapAgentsToMonitors(get());

      // The cli slice already owns "clear one monitor's transcript", with exactly these
      // semantics. A second implementation here is a second thing to keep correct.
      get().clearCliHistory(monitorId);

      set((state) => {
        const onThisMonitor = (windowId: string) =>
          monitorOfWindowId(state.windows, windowId) === monitorId;

        // Surfaces that name their monitor outright.
        for (const [id, prompt] of Object.entries(state.userPrompts)) {
          if (prompt.monitorId === monitorId) delete state.userPrompts[id];
        }
        for (const [agentId, entry] of Object.entries(state.cliStreaming)) {
          if (entry.monitorId === monitorId) delete state.cliStreaming[agentId];
        }

        // Bound to a window, and a window belongs to exactly one monitor. `windowAgents`
        // is keyed by agentId, so the window to attribute by is in the value.
        for (const [agentId, agent] of Object.entries(state.windowAgents)) {
          if (onThisMonitor(agent.windowId)) delete state.windowAgents[agentId];
        }
        for (const windowId of Object.keys(state.queuedActions)) {
          if (onThisMonitor(windowId)) delete state.queuedActions[windowId];
        }

        // Agent-keyed: only the agents the map could actually place. An unplaceable
        // agent keeps its spinner — see the "attribute, then clear" rule above.
        for (const agentId of Object.keys(state.activeAgents)) {
          if (agentMonitors.get(agentId) === monitorId) delete state.activeAgents[agentId];
        }
        for (const [messageId, status] of Object.entries(state.messageStatuses)) {
          if (status.agentId && agentMonitors.get(status.agentId) === monitorId) {
            delete state.messageStatuses[messageId];
          }
        }

        // Outbound drain queues: drop this monitor's items, keep everything else —
        // including items with no window to attribute them by.
        state.pendingFeedback = state.pendingFeedback.filter((f) => !onThisMonitor(f.windowId));
        state.pendingAppProtocolResponses = state.pendingAppProtocolResponses.filter(
          (r) => !onThisMonitor(r.windowId),
        );
        state.pendingAppInteractions = state.pendingAppInteractions.filter(
          (i) => !onThisMonitor(i.windowId),
        );
        state.pendingAppEvents = state.pendingAppEvents.filter((e) => !onThisMonitor(e.windowId));
        state.pendingInteractions = state.pendingInteractions.filter((i) => {
          if (i.monitorId) return i.monitorId !== monitorId;
          return i.windowId ? !onThisMonitor(i.windowId) : true;
        });

        // Deliberately untouched:
        //  - toasts, dialogs, selectedWindowIds, attachedImages, activityLog —
        //    transient or session-wide shell UI, with no monitor identity to scope by.
        //  - notifications — each carries its monitorId now (one per monitor), but a
        //    context reset is not a dismissal: the server's SurfaceRegistry still holds
        //    it, and the next snapshot would bring it straight back.
        //  - pendingGestureMessages — plain strings, unattributable, and each one is an
        //    unsent user utterance.
      });
    },
  })),
);

// Initialize iframe bridges (must run after store creation)
initIframeMessageHandlers();
initNotificationBroadcaster();
initDeviceBroadcaster();
initHostDownloadHandler();
