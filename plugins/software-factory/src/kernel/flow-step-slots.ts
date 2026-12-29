/** Script and agent semaphore slots for one flow step, including its store lease. */
import { MutableLeaseHolder, runInLeaseHolder } from "../core/lease-context.js";
import type { Lease } from "../core/lease-store-types.js";
import type { Release } from "../core/semaphores-types.js";
import type {
  AgentGate,
  AgentLease,
  AgentSlotLease,
  ResolvedTier,
  TurnTarget,
} from "./flow-types.js";
import { scriptSemaphoreNames } from "./semaphores.js";
import { acquireTurnLease } from "./turn-leases.js";
import {
  acquireAgentSlot,
  acquireScriptSlot,
  invalidateAgentGate,
  releaseAgentGate,
  releaseSlot,
} from "./turn-slots.js";
import type { FlowStep, KernelRuntime } from "./types.js";

export class StepSlots {
  private script?: Release;
  private scriptLease?: Lease;
  private scriptLeaseChecked = false;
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
  ) {
    this.script = initialScript;
    this.agentGate = agentGate;
    this.agentTicket = agentTicket;
    this.agentLease = agentLease;
  }

  runInLeaseContext<T>(fn: () => Promise<T>): Promise<T> {
    return runInLeaseHolder(this.leaseHolder, fn);
  }

  async holdScript(): Promise<void> {
    if (this.script === undefined) {
      this.script = await acquireScriptSlot(this.runtime);
    }
    if (!this.scriptLeaseChecked) {
      const lease = await acquireTurnLease(
        this.runtime,
        scriptSemaphoreNames(this.runtime.configs),
      );
      this.scriptLease = lease;
      this.scriptLeaseChecked = true;
      this.leaseHolder.set(lease);
    }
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
    const lease = this.scriptLease;
    this.scriptLease = undefined;
    this.scriptLeaseChecked = false;
    this.leaseHolder.set(undefined);
    lease?.releaseSync();
    this.script = releaseSlot(this.script, notify ? this.notify : undefined);
  }

  dispose(): void {
    this.releaseAgent();
    releaseAgentGate(this.agentGate, this.agentTicket);
    this.agentTicket = undefined;
    this.releaseScript(false);
  }
}
