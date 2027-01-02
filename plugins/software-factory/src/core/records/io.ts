import fs from "node:fs";
import yaml from "yaml";
import { writeTextAtomic } from "../atomic-write.js";

/**
 * Atomically writes an object as YAML.
 */
export async function writeYamlAtomic(
  filePath: string,
  data: unknown,
): Promise<void> {
  const content = yaml.stringify(data);
  await writeTextAtomic(filePath, content);
}

/**
 * Reads and parses YAML file.
 */
export async function readYaml<T = unknown>(filePath: string): Promise<T> {
  const text = await fs.promises.readFile(filePath, "utf8");
  return yaml.parse(text) as T;
}

/**
 * Reads and parses YAML file synchronously.
 */
export function readYamlSync<T = unknown>(filePath: string): T {
  const text = fs.readFileSync(filePath, "utf8");
  return yaml.parse(text) as T;
}

/**
 * Reads text file.
 */
export async function readText(filePath: string): Promise<string> {
  return fs.promises.readFile(filePath, "utf8");
}
