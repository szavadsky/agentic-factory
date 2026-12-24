import { hostOs } from "../../src/core/os/index.js";
import type { HostPlatform } from "../../src/core/os/types.js";

/** Forces `hostOs().platform` for one test and returns its restore. */
export function forceHostPlatform(platform: HostPlatform): () => void {
  const host = hostOs();
  const original = host.platform;
  Object.defineProperty(host, "platform", {
    value: platform,
    configurable: true,
  });
  return () => {
    Object.defineProperty(host, "platform", {
      value: original,
      configurable: true,
    });
  };
}
