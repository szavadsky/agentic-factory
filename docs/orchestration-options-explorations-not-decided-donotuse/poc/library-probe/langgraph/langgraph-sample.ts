// Implement -> review with a bounded return guard on a StateGraph:
// conditional edges, MemorySaver checkpointer, node retry policy.
import {
  Command,
  END,
  MemorySaver,
  ReducedValue,
  Send,
  START,
  StateGraph,
  StateSchema,
} from '@langchain/langgraph';
import * as z from 'zod';

const TaskState = new StateSchema({
  verdict: z.enum(['none', 'changes', 'approved']).default('none'),
  returns: z.number().default(0),
  maxReturns: z.number().default(2),
  implementRuns: z.number().default(0),
  reviewRuns: z.number().default(0),
});

// Scripted verdicts: the reviewer keeps requesting changes past the bound.
const scriptedVerdicts = ['changes', 'changes', 'changes'];

// Simulated transient failure to exercise the node retryPolicy.
let implementCalls = 0;
let reviewCalls = 0;

const graph = new StateGraph(TaskState)
  .addNode(
    'implement',
    (state) => {
      implementCalls += 1;
      if (implementCalls === 1) throw new Error('transient: implementer unavailable');
      return { implementRuns: state.implementRuns + 1 };
    },
    { retryPolicy: { maxAttempts: 2, initialInterval: 1, jitter: false, logWarning: false } },
  )
  .addNode('review', (state) => {
    reviewCalls += 1;
    const verdict = scriptedVerdicts[state.reviewRuns] ?? 'approved';
    return {
      verdict,
      reviewRuns: state.reviewRuns + 1,
      returns: state.returns + (verdict === 'changes' ? 1 : 0),
    };
  })
  .addNode('parked', () => ({}))
  .addEdge(START, 'implement')
  .addEdge('implement', 'review')
  .addConditionalEdges('review', (state) => {
    if (state.verdict === 'approved') return END;
    return state.returns <= state.maxReturns ? 'implement' : 'parked';
  })
  .addEdge('parked', END)
  .compile({ checkpointer: new MemorySaver() });

const config = { configurable: { thread_id: 'task-1' }, recursionLimit: 50 };
const result = await graph.invoke({}, config);

console.log(
  `final: ${result.verdict} returns=${result.returns} implementRuns=${result.implementRuns} reviewRuns=${result.reviewRuns}`,
);
console.log(`node calls: implement=${implementCalls} review=${reviewCalls}`);
const state = await graph.getState(config);
let checkpoints = 0;
for await (const _ of graph.getStateHistory(config)) checkpoints += 1;
console.log(
  `checkpointer: next=${JSON.stringify(state.next)} checkpoints=${checkpoints} step=${state.metadata.step}`,
);

// Command / Send applicability: Command routes from a node; Send fans out parallel tasks.
const CommandState = new StateSchema({
  routed: z.string().default('start'),
  seen: z.array(z.string()).default(() => []),
});
const commandGraph = new StateGraph(CommandState)
  .addNode('hop', () => new Command({ update: { routed: 'commanded' }, goto: 'finish' }), {
    ends: ['finish'],
  })
  .addNode('finish', (state) => ({ seen: [`command:${state.routed}`] }))
  .addEdge(START, 'hop')
  .addEdge('finish', END)
  .compile();
const commandResult = await commandGraph.invoke({});

const SendState = new StateSchema({
  items: z.array(z.string()).default(() => []),
  seen: new ReducedValue(z.array(z.string()).default(() => []), {
    reducer: (left, right) => left.concat(right),
  }),
});
const sendGraph = new StateGraph(SendState)
  .addNode('fanout', () => ({ items: ['a', 'b'] }))
  .addConditionalEdges('fanout', (state) => state.items.map((item) => new Send('work', { item })))
  .addNode('work', (input: { item: string }) => ({ seen: [`send:${input.item}`] }))
  .addEdge(START, 'fanout')
  .addEdge('work', END)
  .compile();
const sendResult = await sendGraph.invoke({});

console.log(`command probe: seen=${JSON.stringify(commandResult.seen)}`);
console.log(`send probe: seen=${JSON.stringify([...sendResult.seen].sort())}`);
