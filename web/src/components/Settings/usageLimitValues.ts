import { formatFileSize } from "@/utils/format";

/** The metrics an entry can limit, in display order. */
export const USAGE_METRICS = ["memoCount", "memoContentBytes", "storageBytes", "uploadBytes"] as const;
export type UsageMetric = (typeof USAGE_METRICS)[number];

/** Whether the value restricts anything. Unset and 0 both mean unlimited. */
export const isLimited = (value: bigint | undefined): value is bigint => value !== undefined && value > 0n;

/** Formats a limit or a usage figure for display. */
export function formatLimitValue(metric: UsageMetric, value: bigint): string {
  return metric === "memoCount" ? value.toLocaleString() : formatFileSize(Number(value));
}
