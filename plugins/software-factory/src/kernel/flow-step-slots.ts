/** Script and agent semaphore slots for one flow step, including its store lease. */
import { MutableLeaseHolder, runInLeaseHolder } from "../core/lease-context.js";
import type { Release } from "../core/semaphores-types.js";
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
  acquireAgentSlot,
  invalidateAgentGate,
  releaseAgentGate,
} from "./turn-slots.js";
import type { FlowStep, KernelRuntime } from "./types.js";

export class StepSlots {
  /** The pre-turn's bare local slot, or after `holdScript` the slot plus its lease. */
  private script?: Release;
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
    initialScript?: Release,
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
    const local = this.script; // acquireScriptLease releases the slot itself when it fails.
    this.script = undefined;
    const acquire = (signal?: AbortSignal) =>
      acquireScriptLease(
        this.runtime,
        { ...this.options, ...(signal ? { signal } : {}) },
        local,
      );
    const hold = untilStop
      ? await endedByStop(this.runtime, this.options.signal, acquire)
      : await acquire(this.options.signal);
    this.script = hold.release;
    this.leased = true;
    this.leaseHolder.set(hold.lease);
  }

  async enterAgent(
    target: TurnTarget,
    admitted: (target: TurnTarget) => void,
  ): Promise<boolean> {
    if (target.tiers.length === 0) return true;
    this.releaseScript();
    const lease = await acquireAgentSlot(
      this.runtime,
      target,
      this.stepSemaphores,
      this.notify,
    );
    if (lease === undefined) return false;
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

  tryUseTier(tier: ResolvedTier): boolean {
    return this.lease === undefined || this.lease.tryUseTier(tier);
  }

  async useTier(tier: ResolvedTier, signal?: AbortSignal): Promise<void> {
    await this.lease?.useTier(tier, signal);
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
      release();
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
