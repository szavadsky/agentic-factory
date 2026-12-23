import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  parseRecord,
  parseSchema,
  parseYaml,
} from "../../src/kernel/findings.js";
import { InfraError, infraPath, readInfra } from "../../src/kernel/infra.js";
import {
  InfraHandlingError,
  infraHandlingPath,
  loadInfraHandling,
} from "../../src/kernel/infra-handling.js";
import { parseOutcome } from "../../src/kernel/outcome.js";
import { PIN_GATE_FILE, pinFinding } from "../../src/kernel/preflight/pin.js";
import {
  loadPoolResets,
  quotaPoolsPath,
} from "../../src/kernel/quota-pools.js";
import { loadRotationPolicy } from "../../src/kernel/rotation-list.js";
import { parseTaskFile, TaskFileError } from "../../src/kernel/tasks.js";
import { makeTmp } from "../helpers/tmp.js";

const pairSchema = z
  .object({
    a: z.string(),
    b: z.number(),
  })
  .strict();

describe("kernel findings parse seam", () => {
  it("parses YAML and distinguishes YAML errors from schema issues", () => {
    expect(parseYaml("a: 1\n")).toEqual({ ok: true, value: { a: 1 } });
    const badYaml = parseRecord("a: [\n", pairSchema);
    expect(badYaml.ok).toBe(false);
    if (!badYaml.ok) {
      expect(badYaml.kind).toBe("yaml");
    }

    const badSchema = parseRecord("a: 1\nb: nope\n", pairSchema);
    expect(badSchema.ok).toBe(false);
    if (!badSchema.ok && badSchema.kind === "schema") {
      expect(badSchema.findings).toHaveLength(2);
      expect(badSchema.findings[0]).toMatch(/^a: /);
      expect(badSchema.findings[1]).toMatch(/^b: /);
    }
  });

  it("honors empty default, firstIssueOnly, rootLabel, prepare and formatIssue", () => {
    const withoutEmpty = parseRecord(
      "",
      z.object({ a: z.string().default("x") }),
    );
    expect(withoutEmpty.ok).toBe(false);
    if (!withoutEmpty.ok && withoutEmpty.kind === "schema") {
      expect(withoutEmpty.findings[0]).toMatch(/^\(root\): /);
    }

    const withEmpty = parseRecord(
      "",
      z.object({ a: z.string().default("x") }),
      {
        empty: {},
      },
    );
    expect(withEmpty).toEqual({ ok: true, data: { a: "x" } });

    const firstOnly = parseRecord("a: 1\nb: nope\n", pairSchema, {
      firstIssueOnly: true,
    });
    expect(firstOnly.ok).toBe(false);
    if (!firstOnly.ok && firstOnly.kind === "schema") {
      expect(firstOnly.findings).toHaveLength(1);
      expect(firstOnly.findings[0]).toMatch(/^a: /);
    }

    const rooted = parseSchema(z.object({ a: z.string() }), null, {
      rootLabel: "outcome",
    });
    expect(rooted.ok).toBe(false);
    if (!rooted.ok) {
      expect(rooted.findings[0]).toMatch(/^outcome: /);
    }

    const prepared = parseRecord("a: 1\n", z.object({ a: z.string() }), {
      prepare: (raw) => ({ a: String((raw as { a: number }).a) }),
      formatIssue: (issue) => `custom:${issue.path.join(".")}`,
    });
    expect(prepared).toEqual({ ok: true, data: { a: "1" } });
  });

  it("preserves caller error wording, issue selection and empty defaults", async () => {
    const dir = makeTmp("factory-parse-seam-");

    // infra: empty YAML falls back to {} (still missing gates); two violations report only the first issue
    const infraFile = infraPath(dir);
    fs.writeFileSync(infraFile, "", "utf8");
    expect(() => readInfra(dir)).toThrow(InfraError);
    expect(() => readInfra(dir)).toThrow(`${infraFile}: gates: `);
    fs.writeFileSync(infraFile, "gates: 7\nincident: 3\n", "utf8");
    expect(() => readInfra(dir)).toThrow(InfraError);
    let infraMessage = "";
    try {
      readInfra(dir);
    } catch (err) {
      infraMessage = (err as Error).message;
    }
    expect(infraMessage).toContain("gates: ");
    expect(infraMessage).not.toContain("incident");
    const unreadDir = makeTmp("factory-parse-seam-unread-");
    fs.mkdirSync(infraPath(unreadDir));
    expect(() => readInfra(unreadDir)).toThrow(InfraError);
    fs.rmdirSync(infraPath(unreadDir));
    fs.writeFileSync(infraFile, "gates: [\n", "utf8");
    expect(() => readInfra(dir)).toThrow(`${infraFile}: not valid YAML: `);

    // infra-handling: empty {} passes, invalid schema joins all issues with InfraHandlingError
    const handlingFile = infraHandlingPath(dir);
    fs.writeFileSync(handlingFile, "", "utf8");
    expect(await loadInfraHandling(dir)).toEqual({
      incidents: [],
      advisoryGates: new Set(),
      blockedTaskTypes: new Set(),
    });
    fs.writeFileSync(handlingFile, "incidents: 1\nadvisoryGates: 2\n", "utf8");
    await expect(loadInfraHandling(dir)).rejects.toThrow(InfraHandlingError);
    await expect(loadInfraHandling(dir)).rejects.toThrow(
      /incidents: .*advisoryGates: /,
    );

    // quota-pools: empty YAML is rejected (no empty {} fallback)
    const paths = { sessionsDir: dir };
    const poolsFile = quotaPoolsPath(paths);
    fs.writeFileSync(poolsFile, "", "utf8");
    await expect(loadPoolResets(paths)).rejects.toThrow(
      `${poolsFile} is invalid: (root): `,
    );
    fs.writeFileSync(poolsFile, "pools: [\n", "utf8");
    await expect(loadPoolResets(paths)).rejects.toThrow(
      `${poolsFile} is not valid YAML: `,
    );

    // preflight/pin: empty YAML is rejected with "gate.yaml is invalid: (root): ..."
    const buildDir = path.join(dir, "pin-build");
    fs.mkdirSync(buildDir);
    fs.writeFileSync(path.join(buildDir, PIN_GATE_FILE), "", "utf8");
    expect(pinFinding(buildDir)?.message).toContain(
      "gate.yaml is invalid: (root): ",
    );

    // rotation-list: empty YAML defaults to {}
    const policyFile = path.join(dir, "policy.yaml");
    fs.writeFileSync(policyFile, "", "utf8");
    expect(() => loadRotationPolicy(policyFile)).toThrow(
      `${policyFile}: invalid rotation policy: dimensions: `,
    );
    fs.writeFileSync(policyFile, "dimensions: [\n", "utf8");
    expect(() => loadRotationPolicy(policyFile)).toThrow(
      `${policyFile}: invalid YAML: `,
    );

    // outcome: rootLabel "outcome" on empty YAML, "not valid YAML:" on bad YAML
    expect(() => parseOutcome("")).toThrow(/^outcome: /);
    expect(() => parseOutcome("status: [\n")).toThrow(/^not valid YAML: /);

    // tasks: custom frontmatter wording preserved
    expect(() =>
      parseTaskFile("---\nkind: bogus\n---\nbody\n", "demo"),
    ).toThrow(TaskFileError);
    expect(() => parseTaskFile("---\n[\n---\nbody\n", "demo")).toThrow(
      'task "demo" frontmatter is not valid YAML: ',
    );
  });
});
