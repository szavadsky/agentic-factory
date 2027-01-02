/** Script and agent leases for one flow step, held from the machine-wide store. */
import { MutableLeaseHolder, runInLeaseHolder } from "../core/lease-context.js";
import type { Lease } from "../core/lease-store-types.js";
import type {
  AgentGate,
  AgentLease,
  AgentSlotLease,
  ResolvedTier,
  TurnTarget,
} from "./flow-types.js";
import { acquireScriptLease, endedByStop } from "./turn-leases.js";
import type { TurnLeaseOptions } from "./turn-leases-types.js";
import {
  invalidateAgentGate,
  releaseAgentGate,
  tryAcquireAgentSlot,
  waitingAgentSlot,
} from "./turn-slots.js";
import type { FlowStep, KernelRuntime } from "./types.js";

export class StepSlots {
  /** The dispatch-admitted script lease, or after `holdScript` the script lease held. */
  private script?: Lease;
  private leased = false;
  private readonly leaseHolder = new MutableLeaseHolder();
  private lease?: AgentSlotLease;
  private readonly agentGate?: AgentGate;
  private agentTicket?: number;
  private readonly agentLease?: AgentLease;

  constructor(
    private readonly runtime: KernelRuntime,
    private readonly stepSemaphores: FlowStep["semaphores"],
    private readonly notify?: () => void,
    initialScript?: Lease,
    agentGate?: AgentGate,
    agentTicket?: number,
    agentLease?: AgentLease,
    private readonly options: TurnLeaseOptions = {},
  ) {
    this.script = initialScript;
    this.agentGate = agentGate;
    this.agentTicket = agentTicket;
    this.agentLease = agentLease;
  }

  runInLeaseContext<T>(fn: () => Promise<T>): Promise<T> {
    return runInLeaseHolder(this.leaseHolder, fn);
  }

  /** `untilStop` is the pre-turn wait, which a STOP file ends; a settled turn's wait must not end. */
  async holdScript(untilStop = false): Promise<void> {
    if (this.leased) return;
    let lease = this.script;
    this.script = undefined;
    if (lease === undefined) {
      const acquire = (signal?: AbortSignal) =>
        acquireScriptLease(this.runtime, {
          ...this.options,
          ...(signal !== undefined ? { signal } : {}),
        });
      lease = untilStop
        ? await endedByStop(this.runtime, this.options.signal, acquire)
        : await acquire(this.options.signal);
    }
    this.script = lease;
    this.leased = true;
    this.leaseHolder.set(lease);
  }

  async enterAgent(
    target: TurnTarget,
    admitted: (target: TurnTarget) => void,
  ): Promise<boolean> {
    if (target.tiers.length === 0) return true;
    this.releaseScript();
    const immediate = await tryAcquireAgentSlot(
      this.runtime,
      target,
      this.stepSemaphores,
      this.options,
      this.notify,
    );
    const lease =
      immediate ??
      waitingAgentSlot(
        this.runtime,
        target,
        this.stepSemaphores,
        this.options,
        this.notify,
      );
    releaseAgentGate(this.agentGate, this.agentTicket);
    this.agentTicket = undefined;
    this.lease = lease;
    if (this.agentLease !== undefined) {
      this.agentLease.release = lease.release;
      this.agentLease.acquired = true;
    }
    admitted(lease.target);
    this.notify?.();
    return true;
  }

  async tryUseTier(
    tier: ResolvedTier,
    options?: TurnLeaseOptions,
  ): Promise<boolean> {
    return this.lease === undefined
      ? true
      : this.lease.tryUseTier(tier, options);
  }

  async useTier(
    tier: ResolvedTier,
    signal?: AbortSignal,
    options?: TurnLeaseOptions,
  ): Promise<void> {
    await this.lease?.useTier(tier, signal, options);
  }

  currentLease(): Lease | undefined {
    return this.lease?.currentLease();
  }

  async enterScript(): Promise<void> {
    this.releaseAgent();
    await this.holdScript();
  }

  releaseAgent(): void {
    const lease = this.lease;
    if (lease === undefined) return;
    this.lease = undefined;
    if (this.agentLease !== undefined) this.agentLease.release = undefined;
    invalidateAgentGate(this.agentGate);
    lease.release();
    this.notify?.();
  }

  releaseScript(notify = true): void {
    const release = this.script;
    this.script = undefined;
    this.leased = false;
    this.leaseHolder.set(undefined);
    if (release === undefined) return;
    try {
      release.releaseSync();
    } finally {
      if (notify) this.notify?.();
    }
  }

  dispose(): void {
    this.releaseAgent();
    releaseAgentGate(this.agentGate, this.agentTicket);
    this.agentTicket = undefined;
    this.releaseScript(false);
  }
}
