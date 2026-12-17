/**
 * A paused player keeps reporting the same position (the TV app once a
 * minute). Writing it again would undo whatever happened to the item since:
 * a mark as played, or a removal from Continue Watching, comes back a minute
 * later for as long as the player stays open. Such a report only keeps the
 * session alive.
 */
export function isIdleHeartbeat(
  session:
    | {
        itemKey: string;
        endedAt: number | null;
        paused: boolean;
        positionMs: number;
      }
    | null
    | undefined,
  report: { itemKey: string; paused?: boolean; positionMs?: number }
): boolean {
  return (
    session != null &&
    session.endedAt == null &&
    session.itemKey === report.itemKey &&
    session.paused &&
    report.paused === true &&
    report.positionMs != null &&
    report.positionMs === session.positionMs
  );
}
