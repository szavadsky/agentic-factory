// Implement -> review with a bounded return guard, folded over an event log.
import { assign, initialTransition, setup, transition } from 'xstate';

const task = setup({
  types: {
    context: {} as { returns: number; maxReturns: number },
    events: {} as { type: 'IMPLEMENTED' | 'APPROVED' | 'CHANGES_REQUESTED' },
  },
  guards: {
    canReturn: ({ context }) => context.returns < context.maxReturns,
  },
  actions: {
    countReturn: assign({ returns: ({ context }) => context.returns + 1 }),
  },
}).createMachine({
  id: 'task',
  context: { returns: 0, maxReturns: 2 },
  initial: 'implementing',
  states: {
    implementing: { on: { IMPLEMENTED: 'reviewing' } },
    reviewing: {
      on: {
        APPROVED: 'done',
        CHANGES_REQUESTED: [
          { guard: 'canReturn', target: 'implementing', actions: 'countReturn' },
          { target: 'parked' },
        ],
      },
    },
    done: { type: 'final' },
    parked: {},
  },
});

const log = [
  'IMPLEMENTED',
  'CHANGES_REQUESTED',
  'IMPLEMENTED',
  'CHANGES_REQUESTED',
  'IMPLEMENTED',
  'CHANGES_REQUESTED',
].map((type) => ({ type }));

let [snap] = initialTransition(task);
console.log(`start: ${snap.value} returns=${snap.context.returns}`);
for (const event of log) {
  const [next, actions] = transition(task, snap, event);
  snap = next;
  console.log(`${event.type} -> ${snap.value} returns=${snap.context.returns} actions=${actions.map((a) => a.type).join(',') || '-'}`);
}

// Restore from a persisted value-only snapshot (machine.resolveState).
const restored = task.resolveState({ value: 'reviewing', context: { returns: 2, maxReturns: 2 } });
const [afterRestore] = transition(task, restored, { type: 'CHANGES_REQUESTED' });
console.log(`resolved reviewing -> ${afterRestore.value}`);
