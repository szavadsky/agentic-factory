/** The kernel schema files every writer emits, by artifact name. */
const FILES = [
  "class.schema.json",
  "gate.schema.json",
  "hold.schema.json",
  "infra.schema.json",
  "outcome.schema.json",
  "outcome-adjudication.schema.json",
  "outcome-architect.schema.json",
  "outcome-general.schema.json",
  "outcome-implement.schema.json",
  "outcome-packprep.schema.json",
  "outcome-plan-checker.schema.json",
  "outcome-plan-review.schema.json",
  "outcome-planreturn.schema.json",
  "outcome-pm.schema.json",
  "outcome-qa.schema.json",
  "outcome-review.schema.json",
  "process.schema.json",
  "qa.schema.json",
  "record.schema.json",
  "repo.schema.json",
  "run.schema.json",
  "status.schema.json",
  "task.schema.json",
];

/**
 * The schema files the kernel writes, by artifact name. The CLI export, the
 * shipped-config check and the goal's launch provisioning share it, so a new
 * schema cannot land in one writer's output while another keeps the old set.
 */
export function kernelSchemaFiles(): string[] {
  return [...FILES].sort();
}
