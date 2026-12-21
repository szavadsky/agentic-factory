import path from "node:path";
import { makeTmp } from "../../helpers/tmp.js";

export function redirectPriceCache(): void {
  if (process.env.FACTORY_PRICE_CACHE?.trim()) return;
  const dir = makeTmp("factory-hermetic-no-prices-");
  process.env.FACTORY_PRICE_CACHE = path.join(dir, "openrouter-models.json");
}
