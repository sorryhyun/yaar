/**
 * MonitorTaskProcessor — handles monitor task execution, ephemeral overflow,
 * and monitor queue draining.
 *
 * Extracted from ContextPool to separate monitor task orchestration concerns.
 */

import type { MonitorPoolContext, Task } from './pool-types.js';
import type { ExternalTurn } from '../providers/types.js';
import type { PooledAgent } from './agent-roster.js';
import { getMonitorTurnOptions } from './profiles/index.js';
import {
  buildReloadContext,
  runAgentTurn,
  createBudgetOutputCallback,
  steerIntoTurn,
} from './turn-helpers.js';
import { monitorSource } from './context.js';
import { agentLogKey, monitorRole, monitorTurnRole, ephemeralRole } from './roles.js';
import { enqueueOrReject } from './queue-refusal.js';
import { MAX_QUEUE_SIZE } from '../config.js';
import { createLogger } from '../observability/log.js';

const log = createLogger('MonitorTaskProcessor');

/**
 * Prefixed to a relay or hook that stopped the running turn to be delivered.
 *
 * The provider tells the model about an interrupt in the user's voice — Claude's tool
 * result reads "The user doesn't want to proceed with this tool use … STOP what you are
 * doing and wait for the user" — so without this the model takes the system's stop for a
 * refusal and waits for instructions nobody is going to give.
 */
export const SYSTEM_INTERRUPT_NOTE =
  '[Your previous turn was stopped by YAAR, not by the user, so that the message below ' +
  'could be delivered. If a tool call was reported as rejected or interrupted by the user, ' +
  'that was this stop, not a refusal — continue the work, retrying that call if it is ' +
  'still needed.]\n\n';

/**
 * The monitor a task runs on. Required — a task without a monitor is a routing bug
 * upstream; it must be loud where it is made, not quietly rehomed here.
 */
function monitorOf(task: Task): string {
  if (!task.monitorId) {
    throw new Error(
      `Task ${task.messageId} has no monitor. A monitor task's monitor comes from the ` +
        `connection (user messages) or from its window (window messages) — never from a default.`,
    );
  }
  return task.monitorId;
}

export class MonitorTaskProcessor {
  constructor(private readonly ctx: MonitorPoolContext) {}

  /**
   * Route a monitor task: to the monitor agent if idle, or to an ephemeral agent.
   *
   * No budget slot is taken here. A slot is "one background monitor allowed to run a
   * query", and this method mostly does not run one — it may steer an already-running
   * turn, or simply enqueue. Held from here, a slot covered the whole queue *drain* that
   * `processMonitorTask` performs on its way out (many turns, one slot) while
   * `ContextPool.resumeMonitor` entered exactly the same drain holding **none**, so
   * `MONITOR_MAX_CONCURRENT` meant a different thing depending on which door the work came
   * in by. It is taken around each turn instead — see {@link withBudgetSlot}.
   */
  async queueMonitorTask(task: Task): Promise<void> {
    await this.queueMonitorTaskInner(task, monitorOf(task));
  }

  /**
   * Run one background monitor's turn against its concurrency budget.
   *
   * Wraps a *turn*, never a drain: `processMonitorTask` re-enters `processMonitorQueue`
   * when its turn finishes, so a slot held across that would be held while the next turn
   * asks for one of its own — with `MONITOR_MAX_CONCURRENT` background monitors draining,
   * that is a deadlock against a semaphore each of them is waiting on and holding.
   * The primary monitor is never throttled, so this is a straight pass-through for it.
   */
  private async withBudgetSlot(monitorId: string, run: () => Promise<void>): Promise<void> {
    await this.ctx.budgetPolicy.acquireTaskSlot(monitorId);
    try {
      await run();
    } finally {
      this.ctx.budgetPolicy.releaseTaskSlot(monitorId);
    }
  }

  /**
   * Enqueue a monitor task, or tell the client the queue is full.
   *
   * The mechanism is shared with the window queue (`agents/queue-refusal.ts`); `why` — the
   * refusal's second sentence — deliberately is not. See that module's header.
   */
  private enqueueOrReject(
    queue: { canEnqueue(): boolean; enqueue(task: Task): number },
    task: Task,
    monitorId: string,
    why: string,
    onQueued: (position: number) => void,
  ): Promise<boolean> {
    return enqueueOrReject({
      sendEvent: (event) => this.ctx.sendEvent(event),
      queue: { canEnqueue: () => queue.canEnqueue(), enqueue: () => queue.enqueue(task) },
      task,
      monitorId,
      maxQueueSize: MAX_QUEUE_SIZE,
      why,
      onQueued,
    });
  }

  private async queueMonitorTaskInner(task: Task, monitorId: string): Promise<void> {
    if (task.kind === 'remote') {
      await this.queueRemoteTask(task, monitorId);
      return;
    }

    // If monitor is suspended, just enqueue without attempting to process
    const suspendQueue = this.ctx.getOrCreateMonitorQueue(monitorId);
    if (suspendQueue.isSuspended()) {
      await this.enqueueOrReject(
        suspendQueue,
        task,
        monitorId,
        'Monitor is suspended.',
        (position) =>
          log.info('monitor suspended — task queued', {
            monitorId,
            messageId: task.messageId,
            position,
          }),
      );
      return;
    }

    if (!this.ctx.agentPool.isMonitorAgentBusy(monitorId)) {
      // Monitor agent idle → process directly
      await this.processMonitorTask(this.ctx.agentPool.getMonitorAgent(monitorId)!, task);
      return;
    }

    // Monitor agent busy → interrupt + queue for agent-to-agent traffic (a relay, or an
    // app agent's answer coming back) so it never silently evaporates: `streamInput` can
    // succeed while the model never actually processes the injected message, and unlike a
    // user, nothing behind these will notice and ask again.
    //
    // This used to be decided by sniffing `task.messageId` for `relay-`/`hook-resp-`
    // prefixes minted in three unrelated files. `Task.kind` says it instead.
    if (task.kind === 'relay' || task.kind === 'hook') {
      const queued = await this.enqueueOrReject(
        this.ctx.getOrCreateMonitorQueue(monitorId),
        task,
        monitorId,
        'Please wait for current operations to complete.',
        (position) =>
          log.info('relay/hook arrived while monitor busy — queuing', {
            monitorId,
            messageId: task.messageId,
            position,
          }),
      );
      if (!queued) return;

      // Interrupt the running turn so processMonitorQueue drains immediately after.
      // This used to sit between the enqueue and the MESSAGE_QUEUED event; it is
      // ordered after now, which only changes when the client hears about a task
      // that is already on the queue either way.
      //
      // Not a claude.ai turn, though. Its reader is on claude.ai, where a stop reads as
      // the user's own, and the answer this relay carries is often the very thing that
      // turn asked for — it ends by itself, and the queue delivers this right after.
      const agent = this.ctx.agentPool.getMonitorAgent(monitorId);
      if (agent?.session.isRunning() && !agent.session.isFollowingExternal()) {
        // The queue holds this same object and cannot drain while the turn runs, so the
        // note lands on exactly the delivery that follows the stop.
        task.content = SYSTEM_INTERRUPT_NOTE + task.content;
        await agent.session.interrupt();
      }
      return;
    }

    // Claimed but not streaming yet: the turn is still being set up (a budget slot, the
    // prompt) or wrapped up, and there is nothing to steer. An ephemeral would answer
    // without the very context a follow-up is about, so queue it — the turn's own drain
    // runs it next. Reachable from the same tab now that a lane stops waiting for the turn.
    const monitorAgent = this.ctx.agentPool.getMonitorAgent(monitorId);
    if (monitorAgent && !monitorAgent.session.isRunning()) {
      await this.enqueueOrReject(
        this.ctx.getOrCreateMonitorQueue(monitorId),
        task,
        monitorId,
        'Please wait for current operations to complete.',
        (position) =>
          log.info('monitor turn not streaming yet — task queued behind it', {
            monitorId,
            messageId: task.messageId,
            position,
          }),
      );
      return;
    }

    // A message carrying media (a drawing, a voice recording) is never steered: `turn/steer`
    // takes the framed text alone, so the attachment would be dropped without a trace — and
    // for a voice message that is the whole message. Queue it to run as a turn of its own.
    if (hasMediaAttachment(task)) {
      await this.enqueueOrReject(
        this.ctx.getOrCreateMonitorQueue(monitorId),
        task,
        monitorId,
        'Please wait for current operations to complete.',
        (position) =>
          log.info('media message queued rather than steered', {
            monitorId,
            messageId: task.messageId,
            position,
          }),
      );
      return;
    }

    // Non-relay: try to steer the active turn (Codex mid-turn injection), framed as a
    // message that arrived mid-turn (`steer-framing.ts`).
    const steered = await steerIntoTurn(this.ctx, task, {
      source: monitorSource(monitorId),
      windowHandle: task.windowId,
      monitorId,
      steer: (framed, source) => this.ctx.agentPool.steerMonitorAgent(monitorId, framed, source),
      onSteered: () => log.info('steered active turn', { monitorId, messageId: task.messageId }),
      ackAgentId: () => this.ctx.agentPool.getMonitorAgent(monitorId)!.currentRole!,
    });
    if (steered) return;

    // Steer not supported or failed → try ephemeral, but not for the user. Their follow-up
    // is about the turn they are watching, and an ephemeral answers it cold, without that
    // context, and out of order with the messages around it. It queues instead and runs
    // next, on the monitor agent.
    if (task.kind !== 'user') {
      const ephemeral = await this.ctx.agentPool.createEphemeral();
      if (ephemeral) {
        await this.processEphemeralTask(ephemeral, task);
        return;
      }
    }

    // No agents available → queue
    await this.enqueueOrReject(
      this.ctx.getOrCreateMonitorQueue(monitorId),
      task,
      monitorId,
      'Please wait for current operations to complete.',
      (position) =>
        log.info('queued monitor task', { monitorId, messageId: task.messageId, position }),
    );
  }

  /**
   * A claude.ai turn on the monitor agent's conversation.
   *
   * Unlike every other task, this one is not a request: the CLI is already running the
   * turn, and it runs whether YAAR shows it or not. So nothing here may refuse it, steer it
   * or hand it to an ephemeral agent — the only choice is when its frames reach the
   * screen. Now, if the monitor agent is free; otherwise next, ahead of the queue and past
   * its limit, with the frames buffering in the provider until then.
   */
  private async queueRemoteTask(task: Task, monitorId: string): Promise<void> {
    const queue = this.ctx.getOrCreateMonitorQueue(monitorId);
    const agent = this.ctx.agentPool.getMonitorAgent(monitorId);
    if (agent && !queue.isSuspended() && !this.ctx.agentPool.isMonitorAgentBusy(monitorId)) {
      await this.processMonitorTask(agent, task);
      return;
    }
    queue.enqueueFront(task);
    log.info('remote turn waiting for the monitor agent', {
      monitorId,
      messageId: task.messageId,
    });
  }

  /**
   * Process a monitor task on the monitor agent (provider session continuity), then drain
   * whatever queued behind it.
   *
   * The turn holds a budget slot; the drain does not, and each turn it starts takes its own.
   */
  async processMonitorTask(agent: PooledAgent, task: Task): Promise<void> {
    const monitorId = monitorOf(task);
    // Claim the agent before the first await. `runAgentTurn` sets the role too, but only
    // after the budget slot is granted — and callers no longer wait for the turn, so a
    // second task can arrive in that gap. Unclaimed, it would read the agent as idle and
    // start a second turn on it. The role is what `isMonitorAgentBusy` reads.
    const claim = monitorTurnRole(monitorId, task.messageId);
    agent.currentRole = claim;
    try {
      await this.withBudgetSlot(monitorId, () => this.runMonitorTurn(agent, task, monitorId));
    } finally {
      // Normally already cleared by `runAgentTurn`; not when the slot was never granted.
      if (agent.currentRole === claim) agent.currentRole = null;
    }
    await this.processMonitorQueue(monitorId);
  }

  private async runMonitorTurn(agent: PooledAgent, task: Task, monitorId: string): Promise<void> {
    // The monitor's stable role, not this turn's: it is what an app agent on this monitor
    // names as its parent, and a log whose `agents` lacked it had app agents parented to
    // nothing. `monitor-0` is seeded by `createSession()`; this covers every other monitor
    // (and is a no-op once registered).
    //
    // Every turn's role is routed to that one file too (`agentLogKey`): the monitor keeps a
    // single conversation, and its log should read as one rather than a file per message.
    const logger = this.ctx.getSessionLogger();
    const turnOptions = getMonitorTurnOptions(this.ctx.providerType ?? '');
    await logger?.registerAgent(monitorRole(monitorId), null, undefined, monitorId, {
      model: turnOptions.model,
    });
    const turnRole = monitorTurnRole(monitorId, task.messageId);
    logger?.routeAgentLog(turnRole, agentLogKey({ kind: 'monitor', monitorId }));
    if (task.external) {
      await this.runRemoteTurn(agent, task, monitorId, task.external);
      return;
    }

    agent.session.setOutputCallback(createBudgetOutputCallback(this.ctx, agent, monitorId));

    log.info('processing monitor task', { messageId: task.messageId, agent: agent.id, monitorId });

    const { openWindowsContext, fp, reloadPrefix } = buildReloadContext(this.ctx, task);
    const monitorContext = this.ctx.contextAssembly.buildMonitorPrompt(task.content, {
      interactions: task.interactions,
      openWindows: openWindowsContext,
      reloadPrefix,
      timeline: this.ctx.timelineFor(monitorId),
    });
    this.ctx.contextAssembly.appendUserMessage(
      this.ctx.contextTape,
      monitorContext.contextContent,
      monitorSource(monitorId),
    );

    const canonicalMonitor = monitorRole(monitorId);
    const resumeSessionId = this.ctx.savedThreadIds?.[canonicalMonitor];
    delete this.ctx.savedThreadIds?.[canonicalMonitor];

    await runAgentTurn(this.ctx, {
      agent,
      role: turnRole,
      source: monitorSource(monitorId),
      task,
      prompt: monitorContext.prompt,
      fp,
      canonicalAgent: canonicalMonitor,
      resumeSessionId,
      monitorId,
      ...turnOptions,
      onFinally: () => {
        agent.session.setOutputCallback(null);
      },
    });
  }

  /**
   * Follow a claude.ai turn through the same turn lifecycle a desktop message gets, so it
   * lands in the context tape, the session log and the desktop's agent status like one.
   *
   * No prompt is built: the model already has the message, and the desktop context a
   * built prompt would carry went in through the provider's prompt hook
   * (`ContextPool.remotePromptContext`). For the same reason nothing is recorded to the
   * reload cache — a claude.ai message is not a desktop state it could be replayed from.
   */
  private async runRemoteTurn(
    agent: PooledAgent,
    task: Task,
    monitorId: string,
    external: ExternalTurn,
  ): Promise<void> {
    const turnRole = monitorTurnRole(monitorId, task.messageId);
    agent.session.setOutputCallback(createBudgetOutputCallback(this.ctx, agent, monitorId));
    log.info('following remote turn', { messageId: task.messageId, agent: agent.id, monitorId });

    this.ctx.contextAssembly.appendUserMessage(
      this.ctx.contextTape,
      task.content,
      monitorSource(monitorId),
    );
    await runAgentTurn(this.ctx, {
      agent,
      role: turnRole,
      source: monitorSource(monitorId),
      task,
      prompt: task.content,
      canonicalAgent: monitorRole(monitorId),
      monitorId,
      external,
      onFinally: () => {
        agent.session.setOutputCallback(null);
      },
    });
  }

  /**
   * Process a monitor task on an ephemeral agent (fresh provider, no context).
   * Pushes a callback when done, then disposes the agent.
   */
  async processEphemeralTask(agent: PooledAgent, task: Task): Promise<void> {
    const monitorId = monitorOf(task);
    // An ephemeral agent consumes a provider exactly as the monitor agent does, so it
    // is billed the same slot — this is the one turn that used to be covered only
    // incidentally, by the slot `queueMonitorTask` happened to be holding.
    await this.withBudgetSlot(monitorId, () => this.runEphemeralTurn(agent, task, monitorId));
  }

  private async runEphemeralTurn(agent: PooledAgent, task: Task, monitorId: string): Promise<void> {
    const turnRole = ephemeralRole(monitorId, task.messageId);

    agent.session.setOutputCallback(
      createBudgetOutputCallback(this.ctx, agent, monitorId, 'ephemeral agent'),
    );

    log.info('processing monitor task on ephemeral agent', {
      messageId: task.messageId,
      agent: agent.id,
      monitorId,
    });

    const { openWindowsContext, fp, reloadPrefix } = buildReloadContext(this.ctx, task);
    const prompt = openWindowsContext + reloadPrefix + task.content;
    this.ctx.contextAssembly.appendUserMessage(
      this.ctx.contextTape,
      task.content,
      monitorSource(monitorId),
    );

    try {
      await runAgentTurn(this.ctx, {
        agent,
        role: turnRole,
        source: monitorSource(monitorId),
        task,
        prompt,
        fp,
        monitorId,
        onAfterRun: (recordedActions) => {
          this.ctx
            .timelineFor(monitorId)
            .pushAI(turnRole, task.content.slice(0, 100), recordedActions);
        },
        onFinally: () => {
          agent.session.setOutputCallback(null);
        },
      });
    } finally {
      await this.ctx.agentPool.disposeEphemeral(agent);
    }
  }

  /**
   * Process queued monitor tasks when the monitor agent becomes available.
   */
  async processMonitorQueue(monitorId = '0'): Promise<void> {
    const queue = this.ctx.getOrCreateMonitorQueue(monitorId);
    if (!queue.beginProcessing()) return;
    try {
      while (queue.size() > 0) {
        if (this.ctx.agentPool.isMonitorAgentBusy(monitorId)) break;

        // A suspended queue keeps its items but dequeues nothing — without this break the
        // loop spins synchronously and freezes the event loop. resumeMonitor re-drains.
        const next = queue.dequeue();
        if (!next) break;
        await this.processMonitorTask(this.ctx.agentPool.getMonitorAgent(monitorId)!, next.task);
      }
    } finally {
      queue.endProcessing();
    }
  }

  /**
   * Record an OS action against a monitor's budget.
   * Interrupts the monitor's agent if the action budget is exceeded.
   */
  recordMonitorAction(monitorId: string): void {
    this.ctx.budgetPolicy.recordAction(monitorId);
    if (!this.ctx.budgetPolicy.checkActionBudget(monitorId)) {
      log.warn('monitor exceeded action budget — interrupting agent', { monitorId });
      const agent = this.ctx.agentPool.getMonitorAgent(monitorId);
      if (agent?.session.isRunning()) {
        agent.session.interrupt().catch((err) => {
          log.error('failed to interrupt agent', { monitorId, err });
        });
      }
    }
  }
}

/** Whether a task carries media that only a turn of its own can deliver (not a steer). */
export function hasMediaAttachment(task: Task): boolean {
  return (
    task.interactions?.some(
      (i) => (i.type === 'draw' && i.imageData) || (i.type === 'voice' && i.audioData),
    ) ?? false
  );
}
