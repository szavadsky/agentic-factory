declare module "spdx-expression-parse" {
  export interface SpdxLicenseNode {
    license: string;
    plus?: boolean;
    exception?: string;
  }

  export interface SpdxConjunctionNode {
    left: SpdxAstNode;
    conjunction: "and" | "or";
    right: SpdxAstNode;
  }

  export type SpdxAstNode = SpdxLicenseNode | SpdxConjunctionNode;

  export default function parse(expression: string): SpdxAstNode;
}
