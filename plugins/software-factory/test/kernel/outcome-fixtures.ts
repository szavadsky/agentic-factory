import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Every fenced YAML block body, in order. */
function fencedYamlBlocks(text: string): string[] {
  return [...text.matchAll(/```ya?ml\n([\s\S]*?)```/g)].map(
    (match) => match[1]!,
  );
}

/** The outcome examples of a render: fenced blocks that declare `status` or `ending`. */
export function outcomeBlocks(text: string): string[] {
  return fencedYamlBlocks(text).filter((block) =>
    /^(?:status|ending):/m.test(block),
  );
}

/**
 * Writes one outcome into a fresh records tree: a sibling record and this
 * record's started.yaml, the layout a turn validates in.
 */
export function writeRecordOutcome(
  root: string,
  group: string,
  step: string,
  block: string,
): string {
  const records = path.join(root, group, "artifacts", "demo", "records");
  const sibling = path.join(records, "00001-i1-alpha-review-r1");
  fs.mkdirSync(sibling, { recursive: true });
  fs.writeFileSync(
    path.join(sibling, "started.yaml"),
    "seq: 1\niteration: 1\nslug: alpha\nstep: review\nround: 1\nactor: agent\n",
  );
  fs.writeFileSync(
    path.join(sibling, "outcome.yaml"),
    "ending:\n  ending: integrate\nsummary: seed\nverdict: approve\nconcerns: [{kind: debt, text: shim in the writer}]\n",
  );
  const record = path.join(records, `00002-i1-alpha-${step}-r1`);
  fs.mkdirSync(record, { recursive: true });
  fs.writeFileSync(
    path.join(record, "started.yaml"),
    `seq: 2\niteration: 1\nslug: alpha\nstep: ${step}\nround: 1\nactor: agent\n`,
  );
  const file = path.join(record, "outcome.yaml");
  fs.writeFileSync(file, block);
  return file;
}

/** Overrides each named prompt with a fixture that renders only its outcome examples. */
export function writeExamplePrompts(
  root: string,
  names: Iterable<string | undefined>,
): void {
  const shipped = fileURLToPath(
    new URL("../../prompts/top/messages", import.meta.url),
  );
  const messageNames = new Set(
    fs.existsSync(shipped)
      ? fs.readdirSync(shipped).map((entry) => path.parse(entry).name)
      : [],
  );
  for (const name of names) {
    if (name === undefined) continue;
    const dir = path.join(
      root,
      ".factory",
      "prompts",
      "top",
      messageNames.has(name) ? "messages" : "initial",
    );
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${name}.md`), "{{ outcome_schema }}\n");
  }
}
