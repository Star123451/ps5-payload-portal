import { statusText, type FirmwareStatus } from "../firmware";

/** Rows have no room for a label of their own, so the words alone must tell a review from a tally. */
export function rowStatus(status: FirmwareStatus): string {
  const { primary } = statusText(status);
  return status.kind === "verified" ? `${primary}, verified` : primary;
}
