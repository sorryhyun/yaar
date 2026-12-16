/**
 * ContextPool - Unified task orchestration facade.
 *
 * Routes tasks to agents via AgentPool:
 * - Monitor tasks: monitor agent (idle) or ephemeral agent (busy) — sequential queue
 * - App tasks: persistent per-app agents for app protocol windows
 * - Plain window tasks: routed to the main agent with full conversation context
 * - InteractionTimeline: user interactions and agent actions accumulated, drained on monitor agent's next turn
 * - ContextTape: kept for logging/debugging
 *
 * Processing logic is delegated to:
 * - MonitorTaskProcessor: main queue, ephemeral overflow, budget enforcement
 * - AppTaskProcessor: app agent lifecycle and task execution
 * Complex work is delegated to native provider subagents (Claude Task / Codex collab)
 *
 * ## Who sends work here, and where it lands
 *
 * Seven producers, two doors, three executors. Neither door trusts the producer's
 * `requestedType` as the routing key — `handleTask` re-derives the executor from the
 * task's window — so this table, not the field, is what a task's fate depends on:
 *
 * | producer | `kind` | `requestedType` | executor |
 * |---|---|---|---|
 * | `ClientEventController` — USER_MESSAGE (target `monitor`) | `user` | monitor | MonitorTaskProcessor |
 * | `ClientEventController` — USER_MESSAGE (target `session`) | `user` | session | SessionTaskProcessor |
 * | `ClientEventController` — WINDOW_MESSAGE / APP_INTERACTION / COMPONENT_ACTION | `user` | app | App, or Monitor for a plain window |
 * | `ClientEventController` — USER_MESSAGE from a devtools preview's `toMonitor` | `user` | app | devtools' App agent, else buffered (`routePreviewTask`) |
 * | `features/agents/relay.ts` + the app agent's `relay` tool | `relay` | monitor | MonitorTaskProcessor |
 * | `mcp/messaging` — `direct_message` | `relay` | monitor \| app | per target |
 * | `handlers/window.ts` — `invoke {action:'message'}` | `relay` | app | AppTaskProcessor |
 * | `notifyHookResponse` — an app agent's answer coming back | `hook` | monitor | MonitorTaskProcessor |
 * | `WindowSubscriptionPolicy` — subscription / app-event wake | `notify` | monitor \| app | per subscriber |
 *
 * Three gates stand between a producer and an executor, and every task passes all three:
 * the **reset guard** (a pool tearing down drops the task and says so), **inflight
 * accounting** (teardown waits for what is already running), and — for the monitor tier —
 * the **queue**, whose steer-vs-interrupt decision reads `kind` and nothing else.
 *
 * `handleSessionTask` is the second door rather than a branch of the first because the
 * session agent has no queue and no monitor of its own to be placed on; it shares only the
 * two pool-wide gates.
 */

import { ContextTape, type ContextMessage } from './context.js';
import { getMonitorTurnOptions, REMOTE_MESSAGE_CONTEXT } from './profiles/index.js';
import { monitorRole } from './roles.js';
import { AgentPool } from './agent-pool.js';
import type { PooledAgent, AgentEntry } from './agent-roster.js';
import { InteractionTimeline } from './interaction-timeline.js';
import {
  NO_AGENT_ACK,
  PREVIEW_OWNER_APP_ID,
  ServerEventType,
  isPreviewAppId,
  type ServerEvent,
  type UserInteraction,
} from '@yaar/shared';
import type {
  AITransport,
  ExternalTurn,
  ProviderType,
  RemoteControlInfo,
} from '../providers/types.js';
import type { SessionLogger } from '../logging/index.js';
import type { SessionId } from '../session/types.js';
import { genId } from '@yaar/lib/ids';
import { acquireWarmProvider, getWarmPool } from '../providers/factory.js';
import type { WindowStateRegistry } from '../session/window-state.js';
import type { ReloadCache } from '../reload/cache.js';
import {
  MonitorQueuePolicy,
  ContextAssemblyPolicy,
  ReloadCachePolicy,
  MonitorBudgetPolicy,
  WindowSubscriptionPolicy,
} from './context-pool-policies/index.js';
import type { WindowChangeEvent } from './context-pool-policies/index.js';
import { MonitorTaskProcessor } from './monitor-task-processor.js';
import { AppTaskProcessor } from './app-task-processor.js';
import { SessionTaskProcessor } from './session-task-processor.js';
import { WindowEventCoordinator } from './window-event-coordinator.js';
import type { PoolContext, PoolHost, PoolStats, Task } from './pool-types.js';

import { MAX_QUEUE_SIZE } from '../config.js';
import { createLogger } from '../observability/log.js';

const log = createLogger('ContextPool');

// Re-export Task for barrel compatibility
export type { Task } from './pool-types.js';

export interface ContextPoolOptions {
  sessionId: SessionId;
  /** The owning session, narrowed — see `PoolHost`. */
  host: PoolHost;
  windowState: WindowStateRegistry;
  reloadCache: ReloadCache;
  broadcast: (event: ServerEvent) => void;
  restoredContext?: ContextMessage[];
  savedThreadIds?: Record<string, string>;
  /** Provider seam, defaulting to the global warm pool — see `ContextPool.acquireProvider`. */
  acquireProvider?: () => Promise<AITransport | null>;
}

/** Implements PoolContext so processors can access shared state and policies. */
export class ContextPool implements PoolContext {
  /** This session's key in the SessionHub — distinct from `logSessionId` below. */
  readonly sessionId: SessionId;
  /** The session_logs/ directory name. Names a transcript on disk, not a live session. */
  private logSessionId: string | null = null;

  /**
   * The agent registry — and **the** door to it. Ask it directly.
   *
   * This used to sit beside ~20 one-line methods on this class that forwarded to it
   * (`hasMonitorAgent`, `getMonitorAgentIds`, `hasAgent`, `interruptAgent`,
   * `disposeSessionAgent`, …) while seven modules reached past them to the field, so a
   * reader could not tell which was the intended entrance and neither answer was wrong.
   * The delegators enforced nothing, so they went: what stays on this class either
   * orchestrates (acquire a provider, prewarm, drop the queues that belong to the agent
   * being removed) or guards (the reset check, inflight accounting). A method here that
   * would only forward is a method that belongs on the pool.
   */
  readonly agentPool: AgentPool;
  readonly contextTape: ContextTape;
  readonly windowState: WindowStateRegistry;
  readonly contextAssembly: ContextAssemblyPolicy;
  readonly reloadPolicy: ReloadCachePolicy;
  readonly budgetPolicy = new MonitorBudgetPolicy();
  readonly windowSubscriptionPolicy = new WindowSubscriptionPolicy();
  savedThreadIds?: Record<string, string>;
  providerType: ProviderType | null = null;

  private broadcastFn: (event: ServerEvent) => void;
  /**
   * Each monitor's slice of the pool — queue and timeline — created and dropped as a
   * unit. They used to be two parallel maps keyed by the same monitorId, so every
   * removal had to remember both, and a map forgotten in one teardown path is a
   * timeline nothing will ever drain again.
   *
   * Per-monitor for the same reason in both halves: the queue serializes one desktop's
   * turns, and what happened on a desktop is drained into that desktop's next turn and
   * no other's. A single session-wide timeline made every entry belong to whichever
   * monitor spoke next: monitor 1's agent read (and drained) the windows the user
   * moved on monitor 0, and monitor 0 never saw them at all.
   *
   * Two per-monitor pieces deliberately live elsewhere: `resettingMonitors`, because
   * the reset flag must survive the very removal that deletes this record
   * (`resetMonitor` drops the monitor mid-guard), and the background budget, because
   * `MonitorBudgetPolicy` owns its own rate windows and outlives any one monitor.
   */
  private monitors = new Map<
    string,
    { queue: MonitorQueuePolicy; timeline: InteractionTimeline }
  >();
  private resetting = false;
  /**
   * The monitors a `resetMonitor()` is currently tearing down.
   *
   * `resetting` is session-wide: while it is set, `handleTask` drops *every* task with an
   * "the agent pool is resetting" error. That is right for `reset()`, which disposes every
   * agent, and wrong for a monitor reset, which is one desktop's business — using the
   * boolean there would drop monitor 1's queued work because the user pressed reset on
   * monitor 2. This set is the same guard narrowed to the monitor being rebuilt, and
   * `resetting` still wins over it, being the superset of every monitor reset there is.
   */
  private resettingMonitors = new Set<string>();
  private inflightCount = 0;
  private inflightResolve: (() => void) | null = null;

  private monitorProcessor: MonitorTaskProcessor;
  private appProcessor: AppTaskProcessor;
  private sessionProcessor: SessionTaskProcessor;
  private windowEvents: WindowEventCoordinator;

  /**
   * Where this pool gets its providers. Defaults to the global warm pool; the loopback
   * harness injects a scripted transport here instead of stubbing the factory module
   * process-wide. See `AgentPool.acquireProvider`.
   */
  private readonly acquireProvider: () => Promise<AITransport | null>;

  private readonly host: PoolHost;

  constructor({
    sessionId,
    host,
    windowState,
    reloadCache,
    broadcast,
    restoredContext = [],
    savedThreadIds,
    acquireProvider,
  }: ContextPoolOptions) {
    this.sessionId = sessionId;
    this.host = host;
    this.broadcastFn = broadcast;
    this.acquireProvider = acquireProvider ?? acquireWarmProvider;
    this.windowState = windowState;
    this.contextAssembly = new ContextAssemblyPolicy((monitorId) => ({
      formFactor: host.layout.getFormFactor(monitorId),
      viewport: host.layout.getViewport(monitorId),
      orientation: host.layout.getOrientation(monitorId),
    }));
    this.reloadPolicy = new ReloadCachePolicy(reloadCache);
    this.savedThreadIds = savedThreadIds;
    this.contextTape = new ContextTape();
    if (restoredContext.length > 0) {
      this.contextTape.restore(restoredContext);
      log.info('restored context from previous session', { messages: restoredContext.length });
    }
    this.agentPool = new AgentPool(sessionId, broadcast, host, this.acquireProvider);

    this.monitorProcessor = new MonitorTaskProcessor(this);
    this.appProcessor = new AppTaskProcessor(this);
    this.sessionProcessor = new SessionTaskProcessor(this);
    // Notifications route back through handleTask, not the processors directly, so a
    // subscription wake is subject to the same reset guard and inflight accounting as
    // any other task.
    this.windowEvents = new WindowEventCoordinator(this, this.appProcessor, (task) => {
      this.handleTask(task).catch((err) => {
        log.error('window notification delivery failed', { err });
      });
    });
  }

  // ── PoolContext methods ─────────────────────────────────────────────

  /** One monitor's slice of the pool, created whole on first use. */
  private monitorState(monitorId: string): {
    queue: MonitorQueuePolicy;
    timeline: InteractionTimeline;
  } {
    let state = this.monitors.get(monitorId);
    if (!state) {
      state = {
        queue: new MonitorQueuePolicy(MAX_QUEUE_SIZE),
        timeline: new InteractionTimeline(),
      };
      this.monitors.set(monitorId, state);
    }
    return state;
  }

  /** The timeline for one monitor, created on first use. */
  timelineFor(monitorId: string): InteractionTimeline {
    return this.monitorState(monitorId).timeline;
  }

  /** Whether this monitor's main queue is occupied. Never creates one. */
  isMonitorBusy(monitorId: string): boolean {
    return this.monitors.get(monitorId)?.queue.isBusy() ?? false;
  }

  getOrCreateMonitorQueue(monitorId: string): MonitorQueuePolicy {
    return this.monitorState(monitorId).queue;
  }

  async sendEvent(event: ServerEvent): Promise<void> {
    this.broadcastFn(event);
  }

  notifyHookResponse(
    appId: string,
    windowId: string,
    monitorId: string,
    responseText: string,
  ): void {
    const messageId = genId('hook-resp');
    this.handleTask({
      requestedType: 'monitor',
      kind: 'hook',
      messageId,
      monitorId,
      content: `<agent-hook type="response" appId="${appId}" windowId="${windowId}">${responseText || '(no response text)'}</agent-hook>`,
    }).catch((err) => {
      log.error('hook response delivery failed', { err });
    });
  }

  async initialize(): Promise<boolean> {
    const provider = await this.acquireProvider();
    if (!provider) {
      await this.sendEvent({
        type: ServerEventType.ERROR,
        error: 'No AI provider available. Install Claude CLI.',
      });
      return false;
    }

    this.providerType = provider.providerType;
    // The host owns the log; the pool only says when it is needed. The provider was
    // acquired above because the log needs its name before the first agent (which
    // writes to the log) can exist.
    this.logSessionId = await this.host.openSessionLogger(provider.name);

    if (!(await this.spawnMonitorAgent('0', provider)).ok) return false;
    await this.announceConnected(provider.name);
    return true;
  }

  async createMonitorAgent(monitorId: string): Promise<boolean> {
    const spawned = await this.spawnMonitorAgent(monitorId);
    if (!spawned.ok) {
      await this.sendEvent({
        type: ServerEventType.ERROR,
        error:
          spawned.reason === 'no-provider'
            ? 'No AI provider available for new monitor.'
            : 'Agent limit reached. Cannot create new monitor.',
        monitorId,
      });
      return false;
    }
    log.info('created monitor agent', { monitorId });
    return true;
  }

  /**
   * Acquire a provider (unless handed one), build the monitor's agent on it, and prewarm.
   *
   * Every monitor agent is born here — first boot, a new monitor, a monitor reset, a
   * session reset. They were four hand-copies of this sequence, and each copy was one
   * place to forget a step: the session reset skipped the prewarm, so the first turn
   * after it paid the full provider spawn and MCP handshake. What each caller does with
   * a failure differs (an ERROR event, a warning), so that stays with the caller.
   *
   * A provider that cannot be used is disposed by `AgentPool.createMonitorAgent`.
   */
  private async spawnMonitorAgent(
    monitorId: string,
    supplied?: AITransport,
  ): Promise<
    { ok: true; provider: AITransport } | { ok: false; reason: 'no-provider' | 'agent-limit' }
  > {
    const provider = supplied ?? (await this.acquireProvider());
    if (!provider) return { ok: false, reason: 'no-provider' };
    const agent = await this.agentPool.createMonitorAgent(monitorId, provider);
    if (!agent) return { ok: false, reason: 'agent-limit' };
    this.prewarmMonitorAgent(agent, monitorId);
    return { ok: true, provider };
  }

  /**
   * Tell the client which session and provider it is talking to.
   *
   * `sessionId` is the hub id — the client mints iframe tokens and rejoins the WebSocket
   * with whatever this event carries, and both are keyed by the hub. The log id rides
   * alongside for the history/restore UI, which is keyed by log dir.
   *
   * `reset()` used to write its own copy of this event, and that copy sent the *log* id as
   * `sessionId` — so after a reset the desktop adopted a directory name
   * (`2026-08-04_14-55-15`) as its session, and every app it launched from then on held a
   * token naming a session the hub does not hold. Their session-scoped verbs
   * (`yaar://session/agents`, `yaar://windows`, `yaar://history/`) each parked the full
   * `SessionHub.waitFor()` and answered 503, so Process Explorer, Session Logs and
   * Configurations simply never loaded, while storage-only apps like devtools were
   * unaffected.
   */
  private async announceConnected(providerName: string): Promise<void> {
    await this.sendEvent({
      type: ServerEventType.CONNECTION_STATUS,
      status: 'connected',
      provider: providerName,
      sessionId: this.sessionId,
      logSessionId: this.logSessionId ?? undefined,
    });
  }

  /**
   * Fire-and-forget: open the monitor agent's provider stream (process + MCP
   * connections) with the exact options its first turn will use, so the first
   * user message starts instantly instead of paying spawn + MCP handshake.
   */
  private prewarmMonitorAgent(agent: PooledAgent, monitorId: string): void {
    void agent.session.prewarm(monitorRole(monitorId), {
      monitorId,
      ...getMonitorTurnOptions(this.providerType ?? ''),
    });
  }

  /**
   * Put a monitor agent's conversation on claude.ai (Remote Control).
   *
   * The monitor agent itself is what claude.ai talks to — the same conversation, tools and
   * timeline as the desktop's. A claude.ai message becomes a `remote` task on this
   * monitor (`handleExternalTurn`), and the desktop news a built prompt would carry is
   * attached to it on the way in (`remotePromptContext`).
   */
  async enableRemoteControl(monitorId: string, name?: string): Promise<RemoteControlInfo> {
    if (!this.agentPool.getMonitorAgent(monitorId) && !(await this.createMonitorAgent(monitorId))) {
      throw new Error(`Monitor ${monitorId} has no agent to put on claude.ai.`);
    }
    const agent = this.agentPool.getMonitorAgent(monitorId)!;
    return agent.session.enableRemoteControl(
      name,
      {
        role: monitorRole(monitorId),
        monitorId,
        ...getMonitorTurnOptions(this.providerType ?? ''),
      },
      {
        onTurn: (turn) => this.handleExternalTurn(monitorId, turn),
        promptContext: () => this.remotePromptContext(monitorId),
      },
    );
  }

  async disableRemoteControl(monitorId: string): Promise<void> {
    await this.agentPool.getMonitorAgent(monitorId)?.session.disableRemoteControl();
  }

  /** The monitors whose agent is on claude.ai, with their links. */
  listRemoteControl(): Array<{ monitorId: string } & RemoteControlInfo> {
    const out: Array<{ monitorId: string } & RemoteControlInfo> = [];
    for (const monitorId of this.agentPool.getMonitorAgentIds()) {
      const info = this.agentPool.getMonitorAgent(monitorId)?.session.getRemoteControl();
      if (info) out.push({ monitorId, ...info });
    }
    return out;
  }

  private handleExternalTurn(monitorId: string, turn: ExternalTurn): void {
    this.handleTask({
      requestedType: 'monitor',
      kind: 'remote',
      messageId: genId('remote'),
      monitorId,
      content: turn.prompt ?? '(message from claude.ai)',
      external: turn,
    }).catch((err) => {
      log.error('remote turn delivery failed', { monitorId, err });
    });
  }

  /**
   * What a claude.ai message is told before the model sees it: that it came from
   * claude.ai, then what a desktop turn's prompt would have said — the timeline since the
   * agent's last turn (drained, as a turn drains it) and the windows now open.
   */
  private remotePromptContext(monitorId: string): string {
    const timeline = this.timelineFor(monitorId).drainAndFormat();
    const openWindows = this.contextAssembly.formatOpenWindows(
      this.windowState.stackOrder(monitorId),
      {
        monitorId,
        getRawWindowId: (handle) => this.windowState.handleMap.getRawWindowId(handle),
        focusedWindowId: this.windowState.getFocusedWindowId(),
      },
    );
    return REMOTE_MESSAGE_CONTEXT + timeline + openWindows;
  }

  /** Every live agent, for the reconnect snapshot's "who is actually still running". */
  listAgents(): AgentEntry[] {
    return this.agentPool.listAgents();
  }

  getLogSessionId(): string | null {
    return this.logSessionId;
  }

  async removeMonitorAgent(monitorId: string): Promise<void> {
    const state = this.monitors.get(monitorId);
    if (state) {
      this.reportDropped(
        state.queue.clear().map((i) => i.task),
        `monitor ${monitorId} was removed`,
      );
      // The timeline goes with the queue — nothing will ever drain it again.
      this.monitors.delete(monitorId);
    }

    // AgentPool.removeMonitorAgent disposes the monitor's app agents too; drop the
    // processor's window tracking for them so nothing dangles.
    const removed = await this.agentPool.removeMonitorAgent(monitorId);
    this.appProcessor.clearMonitor(monitorId);
    if (removed) {
      log.info('removed monitor agent', { monitorId });
    }
  }

  /** An app's files changed on disk (`notifyAppChanged`) — rebuild its agent profile next turn. */
  invalidateAppProfile(appId: string): void {
    this.appProcessor.invalidateProfile(appId);
  }

  suspendMonitor(monitorId: string): boolean {
    if (!this.agentPool.hasMonitorAgent(monitorId)) return false;
    const queue = this.getOrCreateMonitorQueue(monitorId);
    queue.suspend();
    log.info('suspended monitor', { monitorId });
    return true;
  }

  resumeMonitor(monitorId: string): boolean {
    const queue = this.monitors.get(monitorId)?.queue;
    if (!queue || !queue.isSuspended()) return false;
    queue.resume();
    log.info('resumed monitor', { monitorId });
    this.monitorProcessor
      .processMonitorQueue(monitorId)
      .catch((err) => log.error('queue drain after resume failed', { monitorId, err }));
    return true;
  }

  isMonitorSuspended(monitorId: string): boolean {
    return this.monitors.get(monitorId)?.queue.isSuspended() ?? false;
  }

  async getOrCreateSessionAgent(): Promise<PooledAgent | null> {
    return this.sessionProcessor.getOrCreateAgent();
  }

  /**
   * Process a user message routed to the **session agent** (the user's deputy).
   *
   * Wakes the lazy session-agent singleton (born on first use) and runs a turn
   * with a `session-*` role — the principal tier that unlocks `yaar://session/*`,
   * including `yaar://session/browser` (the user's real browser). Triggered by
   * the CLI-panel "Session" target toggle.
   *
   * This method is the reset/inflight guard; the turn itself is `SessionTaskProcessor`.
   */
  async handleSessionTask(task: Task): Promise<void> {
    if (this.resetting) {
      log.info('rejecting session task — pool is resetting', { messageId: task.messageId });
      this.reportDropped([task], 'the agent pool is resetting');
      return;
    }

    // Validate before entering inflight: the missing-monitor throw is a routing bug
    // upstream, and it must not leave the inflight counter raised on its way out.
    if (!task.monitorId) {
      throw new Error(
        `Cannot run session task ${task.messageId}: no monitor. A user-scoped task takes ` +
          `its monitor from the connection that sent it.`,
      );
    }

    this.inflightEnter();
    try {
      await this.sessionProcessor.process(task);
    } finally {
      this.inflightExit();
    }
  }

  private inflightEnter(): void {
    this.inflightCount++;
  }

  private inflightExit(): void {
    this.inflightCount--;
    if (this.inflightCount <= 0 && this.inflightResolve) {
      this.inflightResolve();
      this.inflightResolve = null;
    }
  }

  private awaitInflight(): Promise<void> {
    if (this.inflightCount <= 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.inflightResolve = resolve;
    });
  }

  /**
   * Tell the client about work it asked for that will not be done.
   *
   * The rule this enforces: **any path that drops a user message emits an ERROR naming
   * that message.** Every drop site here had the id in hand and threw it away — a reset
   * cleared the queues, a monitor was removed, an app window closed — and the message
   * ceased to exist without anything on the user's screen changing. Their command had
   * simply not happened, and the only clue was a chip still reading "queued".
   */
  private reportDropped(tasks: Task[], reason: string): void {
    for (const task of tasks) {
      void this.sendEvent({
        type: ServerEventType.ERROR,
        error: `Message dropped: ${reason}.`,
        messageId: task.messageId,
        ...(task.monitorId ? { monitorId: task.monitorId } : {}),
      });
    }
  }

  /**
   * The one door for every task that is not the session agent's. See the header's map.
   *
   * `task.requestedType` is what the producer asked for; the executor is decided here, and
   * the two differ often enough that reading the field as the answer is a mistake:
   *
   * ```
   *   requestedType: 'monitor'  →  MonitorTaskProcessor
   *   requestedType: 'app'      →  AppTaskProcessor      … if the window belongs to an app
   *                             →  devtools' app agent   … if it is a devtools preview
   *                                                        (`routePreviewTask`)
   *                             →  MonitorTaskProcessor  … if it is a plain window
   *   requestedType: 'session'  →  never arrives here; handleSessionTask is its only door
   * ```
   */
  async handleTask(task: Task): Promise<void> {
    if (this.resetting) {
      log.info('rejecting task — pool is resetting', { messageId: task.messageId });
      this.reportDropped([task], 'the agent pool is resetting');
      return;
    }

    // The agent this task would run on is being disposed and rebuilt. Refusing it here is
    // what keeps the drop visible to the user (`reportDropped`); left to proceed, it would
    // either queue onto a monitor whose queue is about to be cleared or start a turn on an
    // agent that disappears mid-stream.
    const resettingMonitor = this.monitorBeingReset(task);
    if (resettingMonitor) {
      log.info('rejecting task — monitor is resetting', {
        messageId: task.messageId,
        monitorId: resettingMonitor,
      });
      this.reportDropped([task], `monitor ${resettingMonitor} is resetting`);
      return;
    }

    this.inflightEnter();
    try {
      if (task.requestedType === 'monitor') {
        await this.monitorProcessor.queueMonitorTask(task);
      } else {
        const appId = task.windowId ? this.windowState.getAppIdForWindow(task.windowId) : undefined;
        // A preview window carries an app identity so that `self` resolves inside it, but it
        // is not the app: devtools is the agent for anything happening in a preview. Routing
        // it to its own app agent would spawn a second one nobody asked for, and — since that
        // is the only writer of AppTaskProcessor.activeWindows — would let the preview claim
        // the active-window slot that cross-app control and direct messages resolve through.
        if (appId && task.windowId && isPreviewAppId(appId)) {
          await this.routePreviewTask(task, appId);
        } else if (appId && task.windowId) {
          await this.appProcessor.handleAppTask(task, appId);
        } else {
          // Plain window → the monitor agent, on the window's OWN monitor.
          //
          // WINDOW_MESSAGE and COMPONENT_ACTION carry no monitorId — the client sends a
          // windowId, and the window is what knows where it lives, so the task's monitor
          // must be derived from the window rather than re-typed as-is.
          await this.monitorProcessor.queueMonitorTask({
            ...task,
            requestedType: 'monitor',
            monitorId: this.monitorForWindowTask(task),
          });
        }
      }
    } finally {
      this.inflightExit();
    }
  }

  /**
   * Work that came out of a devtools preview window: to devtools, labelled, never to the
   * monitor as real work.
   *
   * A preview runs a test build of an app under `preview--{projectId}`, and what it says
   * (`sendInteraction`, a window message, a click) is the output of that test. It used to
   * fall through to the plain-window branch, so the monitor read a test's
   * `pins_for_review` as the user asking for something (issue #182, gap 10).
   *
   * Devtools opens every preview, onto its own monitor, so devtools' app agent on that
   * monitor is the owner: the task runs there (steered into its turn if it is mid-test),
   * addressed to devtools' own window so the preview never takes the active-window slot.
   * With no devtools window on the monitor — the user closed it and left the preview up —
   * there is nobody who asked for the test, so the note goes on the monitor's timeline,
   * where its next turn reads it, rather than starting a turn of its own.
   */
  private async routePreviewTask(task: Task, previewAppId: string): Promise<void> {
    const monitorId = this.monitorForWindowTask(task);
    const previewWindow = this.windowState.handleMap.getRawWindowId(task.windowId!);
    const content =
      `<preview_interaction appId="${previewAppId}" windowId="${previewWindow}">\n` +
      'From a Dev Tools preview — a test build, not the installed app and not the user ' +
      'asking for something. Treat it as test output.\n' +
      `${task.content}\n</preview_interaction>`;

    const devtoolsWindow = this.previewOwnerWindowOn(monitorId);
    if (devtoolsWindow) {
      await this.appProcessor.handleAppTask(
        { ...task, requestedType: 'app', windowId: devtoolsWindow, monitorId, content },
        PREVIEW_OWNER_APP_ID,
      );
      return;
    }

    log.info('preview interaction buffered — no devtools window on its monitor', {
      messageId: task.messageId,
      monitorId,
      appId: previewAppId,
    });
    this.timelineFor(monitorId).pushRaw(content);
    // Taken, by nobody: settles the sender's chip without filing a status for a message
    // no agent will answer.
    await this.sendEvent({
      type: ServerEventType.MESSAGE_ACCEPTED,
      messageId: task.messageId,
      agentId: NO_AGENT_ACK,
    });
  }

  /** The devtools window on this monitor — the one its app agent last worked in, if open. */
  private previewOwnerWindowOn(monitorId: string): string | undefined {
    const owner = PREVIEW_OWNER_APP_ID;
    const active = this.getActiveAppWindow(monitorId, owner);
    if (active && this.windowState.getAppIdForWindow(active) === owner) return active;
    return this.windowState.listWindows(monitorId).find((w) => w.appId === owner)?.id;
  }

  /**
   * The monitor this task would land on, if that monitor is mid-`resetMonitor()`.
   *
   * A window-scoped task carries no `monitorId` (see `monitorForWindowTask`), so the
   * window has to be resolved here too — otherwise a WINDOW_MESSAGE would slip past the
   * guard that its USER_MESSAGE sibling is stopped by. Unlike `monitorForWindowTask` this
   * never throws: an unplaceable task is not this guard's to refuse.
   */
  private monitorBeingReset(task: Task): string | undefined {
    if (this.resettingMonitors.size === 0) return undefined;
    const monitorId =
      task.monitorId ??
      (task.windowId ? this.windowState.getMonitorForWindow(task.windowId) : undefined);
    return monitorId && this.resettingMonitors.has(monitorId) ? monitorId : undefined;
  }

  /**
   * The monitor a window-scoped task runs on: the one its window is on.
   *
   * There is no fallback. A task naming a window the registry does not know cannot be
   * placed.
   */
  private monitorForWindowTask(task: Task): string {
    const monitorId = task.windowId
      ? this.windowState.getMonitorForWindow(task.windowId)
      : undefined;
    if (!monitorId) {
      throw new Error(
        `Cannot route task ${task.messageId}: no monitor for window ${task.windowId ?? '(none)'}. ` +
          `A window-scoped task must name a window the session knows.`,
      );
    }
    return monitorId;
  }

  /** See {@link WindowEventCoordinator.findWindowForAgent}. */
  findWindowForAgent(agentId: string): string | undefined {
    return this.windowEvents.findWindowForAgent(agentId);
  }

  /** See {@link WindowEventCoordinator.getActiveAppWindow}. */
  getActiveAppWindow(monitorId: string, appId: string): string | undefined {
    return this.windowEvents.getActiveAppWindow(monitorId, appId);
  }

  recordMonitorAction(monitorId: string): void {
    this.monitorProcessor.recordMonitorAction(monitorId);
  }

  notifyWindowSubscribers(
    windowId: string,
    event: WindowChangeEvent,
    summary: string,
    sourceAgentKey?: string,
  ): void {
    this.windowEvents.notifyWindowSubscribers(windowId, event, summary, sourceAgentKey);
  }

  notifyAppChannel(
    windowId: string,
    channel: string,
    payload: unknown,
    sourceAgentKey?: string,
    opts?: { wakeAgent?: boolean },
  ): void {
    this.windowEvents.notifyAppChannel(windowId, channel, payload, sourceAgentKey, opts);
  }

  handleWindowClose(windowId: string, appId?: string, monitorId?: string): void {
    this.windowEvents.handleWindowClose(windowId, appId, monitorId);
  }

  /** Whether an app interaction for this window addresses a currently active app turn. */
  hasActiveAppAgentTurn(windowId: string): boolean {
    const appId = this.windowState.getAppIdForWindow(windowId);
    const monitorId = this.windowState.getMonitorForWindow(windowId);
    if (!appId || !monitorId || isPreviewAppId(appId)) return false;
    return this.appProcessor.isTurnRunning(monitorId, appId);
  }

  /**
   * File user interactions on the timeline of the monitor they happened on.
   *
   * The monitor is the one the interaction was stamped with (the sending tab looks at
   * exactly one), falling back to the window's owner. An interaction that names neither
   * belongs to no desktop we can identify — pushing it to all of them would put monitor
   * 0's clicks in monitor 1's prompt, which is the leak this scoping exists to close.
   */
  pushUserInteractions(interactions: UserInteraction[]): void {
    for (const interaction of interactions) {
      // Attachments, not events: they reach the agent as media on the message itself
      if (interaction.type === 'draw' || interaction.type === 'voice') continue;
      const monitorId =
        interaction.monitorId ??
        (interaction.windowId
          ? this.windowState.getMonitorForWindow(interaction.windowId)
          : undefined);
      if (!monitorId) {
        log.warn('dropping interaction — no monitor could be resolved for it', {
          type: interaction.type,
        });
        continue;
      }
      this.timelineFor(monitorId).pushUser(interaction);
    }
  }

  getSessionLogger(): SessionLogger | null {
    return this.host.getSessionLogger();
  }

  /**
   * Stop everything: the running turns *and* the work waiting behind them.
   *
   * The queues have to go first, and they have to go at all. `processMonitorTask`
   * drains its monitor's queue on the way out, so interrupting alone only stops
   * the turn the user can see — the next queued message starts the moment that
   * turn unwinds, and a stop button that starts an agent is not a stop button.
   *
   * Dropping them is deliberately noisy (`reportDropped`): each one is a message
   * the user sent and is still waiting on, and silence would read as "sent and
   * ignored" rather than "stopped, as asked".
   *
   * This is the *user's* stop. The relay path (`MonitorTaskProcessor`) interrupts
   * an agent to make its queue drain sooner and calls `session.interrupt()`
   * directly, which is why that meaning of "interrupt" does not pass through
   * here and keeps its queue.
   */
  async interruptAll(): Promise<void> {
    const dropped: Task[] = [];
    this.monitors.forEach((s) => dropped.push(...s.queue.clear().map((i) => i.task)));
    dropped.push(...this.appProcessor.clearQueues());
    this.reportDropped(dropped, 'the agents were stopped');
    await this.agentPool.interruptAll();
  }

  getStats(): PoolStats {
    const poolStats = this.agentPool.getStats();
    const windowQueueSizes = this.appProcessor.getQueueSizes();
    return {
      ...poolStats,
      monitorQueueSize: Array.from(this.monitors.values()).reduce(
        (sum, s) => sum + s.queue.size(),
        0,
      ),
      windowQueueSizes,
      contextTapeSize: this.contextTape.length,
      timelineSize: Array.from(this.monitors.values()).reduce((sum, s) => sum + s.timeline.size, 0),
      monitorBudget: this.budgetPolicy.getStats(),
    };
  }

  /** Shared teardown logic used by both reset() and cleanup(). */
  private async teardown(options?: { closeWindows?: boolean }): Promise<void> {
    const closeWindows = options?.closeWindows ?? true;
    // 1. Clear queues so no new tasks start from dequeue. Everything in them is a message
    //    the user sent and is still waiting on; say that it is not coming.
    const dropped: Task[] = [];
    // Queues are emptied here; the records themselves are dropped in step 7, after the
    // in-flight wait — a turn finishing during step 4 still pushes its result onto its
    // monitor's timeline, and dropping the record now would resurrect it as a fresh one
    // that outlives the teardown.
    this.monitors.forEach((s) => dropped.push(...s.queue.clear().map((i) => i.task)));
    dropped.push(...this.appProcessor.clearQueues());
    this.reportDropped(dropped, 'the agent pool was reset');

    // 2. Reject blocked budget waiters so they unblock and exit. (The AgentLimiter never
    //    blocks — a spawn over the limit is refused — so it has no waiters to reject.)
    this.budgetPolicy.clearWaiting(new Error('Pool resetting'));

    // 3. Interrupt running queries so handleMessage loops exit
    try {
      await this.agentPool.interruptAll();
    } catch (err) {
      log.error('teardown: interruptAll failed', { err });
    }

    // 4. Wait for all in-flight task functions to return (with timeout)
    try {
      await Promise.race([
        this.awaitInflight(),
        new Promise<void>((resolve) => setTimeout(resolve, 30_000)),
      ]);
    } catch (err) {
      log.error('teardown: awaitInflight failed', { err });
    }

    // 5. Dispose agents. "No in-flight references" holds for every tier `inflightCount`
    //    actually counts — which is not the sub-agent tier: its turns run outside that
    //    accounting (`AgentPool.messageSubAgent`), so step 4 can return while one is
    //    mid-`for await` and this disposes the provider under it. Counting sub-agent
    //    turns is what would make the claim total; until then, this is the exception.
    try {
      await this.agentPool.cleanup();
    } catch (err) {
      log.error('teardown: agentPool.cleanup failed', { err });
    }

    // 6. Close all tracked windows on the frontend (skip during reset — frontend preserves windows)
    if (closeWindows) {
      const openWindows = this.windowState.listWindows();
      if (openWindows.length > 0) {
        const closeActions = openWindows.map((win) => ({
          type: 'window.close' as const,
          windowId: win.id,
        }));
        await this.sendEvent({ type: ServerEventType.ACTIONS, actions: closeActions });
      }
    }

    // 7. Clear remaining state
    this.contextTape.clear();
    this.monitors.clear();
    this.windowEvents.clear();
    this.appProcessor.disposeAll();
    if (closeWindows) {
      this.windowState.clear();
    }
    this.budgetPolicy.clear();
  }

  /**
   * Reset one monitor: dispose its agent tree, drop its slice of the shared state, and
   * give it a fresh monitor agent. Every other monitor keeps its agents, queue, timeline
   * and context.
   *
   * `savedThreadIds` *is* keyed per monitor, so this monitor's entry goes with it: it is
   * consumed by the monitor's first turn (`monitor-task-processor.ts`), so on a desktop
   * that has already spoken there is nothing there — but a monitor reset before it ever
   * ran a turn would otherwise resume the previous session's thread on the next message,
   * which is the one thing the reset was pressed to prevent.
   *
   * What is deliberately *not* touched, because none of it belongs to one desktop: the
   * warm pool (`resetCodexProviders()` is process-wide), the window
   * registry, and the `CONNECTION_STATUS` re-announce `reset()` sends for monitor 0 —
   * that one exists to re-tell the client which session/provider it is talking to after
   * the whole pool was rebuilt, and neither id changes here.
   */
  async resetMonitor(monitorId: string): Promise<void> {
    if (this.resetting || this.resettingMonitors.has(monitorId)) return;
    this.resettingMonitors.add(monitorId);

    try {
      // Interrupts and disposes the monitor agent, its app agents and their sub-agents,
      // and drops this monitor's queue (reporting what it drops) and timeline.
      await this.removeMonitorAgent(monitorId);

      const pruned = this.contextTape.pruneMonitor(
        monitorId,
        (windowId) => this.windowState.getMonitorForWindow(windowId) === monitorId,
      );
      this.budgetPolicy.clearMonitor(monitorId);
      delete this.savedThreadIds?.[monitorRole(monitorId)];
      this.getSessionLogger()?.clearThreadId(monitorRole(monitorId));
      this.getSessionLogger()?.logReset([monitorId]);

      const spawned = await this.spawnMonitorAgent(monitorId);
      if (!spawned.ok) {
        log.warn('reset monitor: failed to recreate agent', { monitorId, reason: spawned.reason });
        return;
      }
      log.info('reset monitor', { monitorId, prunedMessages: pruned.length });
    } finally {
      this.resettingMonitors.delete(monitorId);
    }
  }

  async reset(): Promise<void> {
    if (this.resetting) return;
    this.resetting = true;

    // Save active monitor IDs before clearing so we can recreate agents for all of them
    const activeMonitorIds = [...this.monitors.keys()];
    for (const monitorId of this.agentPool.getMonitorAgentIds()) {
      if (!activeMonitorIds.includes(monitorId)) {
        activeMonitorIds.push(monitorId);
      }
    }
    if (!activeMonitorIds.includes('0')) {
      activeMonitorIds.push('0');
    }

    await this.teardown({ closeWindows: false });

    // Dispose pooled Codex providers (AppServer process stays alive)
    try {
      await getWarmPool().resetCodexProviders();
    } catch (err) {
      log.error('reset: resetCodexProviders failed', { err });
    }

    // Clear saved thread IDs so we don't resume old sessions — this launch or the next
    this.savedThreadIds = undefined;
    this.getSessionLogger()?.clearThreadIds();
    this.getSessionLogger()?.logReset(activeMonitorIds);

    // Re-create fresh main agents for ALL previously active monitors
    for (const monitorId of activeMonitorIds) {
      const spawned = await this.spawnMonitorAgent(monitorId);
      if (!spawned.ok) {
        log.warn('reset: failed to recreate agent', { monitorId, reason: spawned.reason });
      } else if (monitorId === '0') {
        // The whole pool was rebuilt: re-tell the client which session it is talking to.
        await this.announceConnected(spawned.provider.name);
      }
    }

    this.resetting = false;
    log.info('reset complete, all state cleared', { monitorAgents: activeMonitorIds.length });
  }

  async cleanup(): Promise<void> {
    this.resetting = true;
    await this.teardown();
    this.resetting = false;
  }
}
