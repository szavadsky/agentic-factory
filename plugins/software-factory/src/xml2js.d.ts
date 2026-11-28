/**
 * Minimal typings for `xml2js`, which ships none. The parser hands its result
 * to zod, so the shape stays `unknown` here.
 */
declare module "xml2js" {
  export interface ParserOptions {
    /** False parses synchronously; the manifest reads the callback's result in place. */
    async?: boolean;
    explicitArray?: boolean;
    explicitRoot?: boolean;
    mergeAttrs?: boolean;
    trim?: boolean;
  }

  export type ParseCallback = (error: Error | null, result: unknown) => void;

  export function parseString(
    xml: string,
    options: ParserOptions,
    callback: ParseCallback,
  ): void;
  export function parseString(xml: string, callback: ParseCallback): void;
}
