/** Result states of the temp-filesystem headroom probe. */

export type TmpHeadroomResult =
  | { status: "fine" }
  | { status: "blocked"; cause: string }
  | { status: "uncertain"; warning: string };
