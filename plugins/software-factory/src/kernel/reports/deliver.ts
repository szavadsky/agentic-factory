/** Pushes one saved report to its configured command and/or URL. */

import path from "node:path";
import { Liquid } from "liquidjs";
import { runProcess } from "../../core/proc.js";
import { errorMessage } from "../../core/text.js";
import type { ReportPushTarget } from "../types/services.js";
import type { ReportDeliveryOptions, ReportForDelivery } from "./types.js";

const DELIVERY_TIMEOUT_MS = 30_000;
const DELIVERY_TIMEOUT_SEC = 30;
const ENV_REFERENCE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const DEFAULT_TEMPLATE = "{{ report }}";
const MAX_DETAIL_CHARS = 500;

function expandEnv(
  value: string,
  env: NodeJS.ProcessEnv,
  secrets: Set<string>,
): string {
  return value.replace(ENV_REFERENCE, (_match, name: string) => {
    const resolved = env[name];
    if (resolved === undefined) {
      throw new Error(`report push: environment variable ${name} is not set`);
    }
    if (resolved !== "") secrets.add(resolved);
    return resolved;
  });
}

function redact(text: string, secrets: ReadonlySet<string>): string {
  const ordered = [...secrets]
    .filter((secret) => secret !== "")
    .sort((a, b) => b.length - a.length);
  let redacted = text;
  for (const secret of ordered) {
    redacted = redacted.replaceAll(secret, "***");
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) redacted = redacted.replaceAll(encoded, "***");
  }
  return redacted;
}

async function renderTemplate(
  template: string,
  report: ReportForDelivery,
): Promise<string> {
  const engine = new Liquid({ strictVariables: true, strictFilters: true });
  return engine.parseAndRender(template, {
    report: report.body,
    kind: report.kind,
    name: report.name,
    path: report.rel,
    file: report.file,
    at: report.at,
  });
}

function parseHttpUrl(value: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("report push url is not a valid URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("report push url must use http or https");
  }
  return parsed;
}

function shortDetail(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > MAX_DETAIL_CHARS
    ? `${trimmed.slice(0, MAX_DETAIL_CHARS)}…`
    : trimmed;
}

async function runCommandTarget(
  command: string,
  body: string,
  report: ReportForDelivery,
  cwd: string,
): Promise<void> {
  const result = await runProcess({
    cmd: command,
    cwd,
    stdin: body,
    env: {
      FACTORY_REPORT_KIND: report.kind,
      FACTORY_REPORT_NAME: report.name,
      FACTORY_REPORT_PATH: report.rel,
      FACTORY_REPORT_FILE: report.file,
      FACTORY_REPORT_AT: report.at,
    },
    timeoutSec: DELIVERY_TIMEOUT_SEC,
  });
  if (result.timedOut) {
    throw new Error(`command timed out after ${DELIVERY_TIMEOUT_SEC}s`);
  }
  if (result.spawnFailed !== undefined) {
    throw new Error(`command failed to start: ${result.spawnFailed}`);
  }
  if (result.code !== 0) {
    const detail = shortDetail(result.stderr || result.stdout);
    const how =
      result.signal === undefined
        ? `command exited ${String(result.code)}`
        : `command killed by ${result.signal}`;
    throw new Error(detail === "" ? how : `${how}: ${detail}`);
  }
}

async function postTarget(
  url: URL,
  headers: Record<string, string>,
  body: string,
): Promise<void> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers,
      body,
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(`request failed: ${errorMessage(err)}`);
  }
  let responseText = "";
  try {
    responseText = await response.text();
  } catch (err) {
    responseText = errorMessage(err);
  }
  if (!response.ok) {
    const status = `HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ""}`;
    const detail = shortDetail(responseText);
    throw new Error(detail === "" ? status : `${status}: ${detail}`);
  }
}

/**
 * Sends one saved report to its target's command and/or URL, failing loudly
 * with any env-expanded value redacted from the error text.
 */
export async function deliverReport(
  target: ReportPushTarget,
  report: ReportForDelivery,
  options: ReportDeliveryOptions = {},
): Promise<void> {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? path.dirname(report.file);
  const secrets = new Set<string>();
  try {
    const command =
      target.command === undefined
        ? undefined
        : expandEnv(target.command, env, secrets);
    const urlText =
      target.url === undefined
        ? undefined
        : expandEnv(target.url, env, secrets);
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(target.headers ?? {})) {
      headers[name] = expandEnv(value, env, secrets);
    }
    const template = expandEnv(
      target.template ?? DEFAULT_TEMPLATE,
      env,
      secrets,
    );
    const url = urlText === undefined ? undefined : parseHttpUrl(urlText);
    const body = await renderTemplate(template, report);
    const failures: string[] = [];
    if (command !== undefined) {
      try {
        await runCommandTarget(command, body, report, cwd);
      } catch (err) {
        failures.push(`command: ${errorMessage(err)}`);
      }
    }
    if (url !== undefined) {
      try {
        await postTarget(url, headers, body);
      } catch (err) {
        failures.push(`url: ${errorMessage(err)}`);
      }
    }
    if (failures.length > 0) throw new Error(failures.join("; "));
  } catch (err) {
    throw new Error(redact(errorMessage(err), secrets));
  }
}
