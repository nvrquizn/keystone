import type { AuditEntry } from "./moderation-workflow.js";

const punitive = new Set(["warning", "timeout", "kick", "ban", "softban"]);
const loggable = new Set([...punitive, "ban.automatic", "unwarn", "unban", "dm", "appeal.unban"]);
export const isCaseAction = (a: AuditEntry) => Boolean(a.targetId && loggable.has(a.action));
const normal = (reason: string) => reason.trim().replace(/\s+/g, " ").toLowerCase();
export const caseKey = (a: AuditEntry) => a.groupId ?? a.id;
export function groupCase(records: AuditEntry[], item: AuditEntry): string | undefined {
  if (!isCaseAction(item)) return undefined;
  if (item.outcome !== "succeeded" || !punitive.has(item.action)) return item.id;
  for (let n = records.length - 1; n >= 0; n--) {
    const first = records[n]!;
    if (item.at - first.at > 600_000) continue;
    if (first.groupId !== first.id || first.targetId !== item.targetId || first.outcome !== "succeeded" || !punitive.has(first.action)) continue;
    if (item.at < first.at || normal(first.reason) !== normal(item.reason)) continue;
    if ((first.incident || item.incident) && first.incident !== item.incident) continue;
    if (first.actorId !== item.actorId && (!first.incident || first.incident !== item.incident)) continue;
    if (records.some(a => a.groupId === first.id && a.action === item.action)) continue;
    return first.id;
  }
  return item.id;
}
export function collectCases(records: AuditEntry[]): Map<string, AuditEntry[]> {
  const cases = new Map<string, AuditEntry[]>();
  for (const a of records) {
    if (!isCaseAction(a)) continue;
    const id = caseKey(a);
    const group = cases.get(id) ?? [];
    group.push(a); cases.set(id, group);
  }
  return cases;
}
export function actionLabel(a: AuditEntry): string {
  const labels: Record<string,string> = {warning:"Warn",timeout:"Timeout",kick:"Kick",ban:"Ban",softban:"Softban","ban.automatic":"Automatic ban",unwarn:"Warning revoked",unban:"Unban","appeal.unban":"Appeal unban",dm:"Staff DM"};
  let label = labels[a.action] ?? a.action;
  if (a.durationMs && a.action === "timeout") {
    let remaining = Math.round(a.durationMs / 1000);
    const parts: string[] = [];
    for (const [unit, seconds] of [["d",86400],["h",3600],["m",60],["s",1]] as const) {
      const count = Math.floor(remaining / seconds);
      remaining %= seconds;
      if (count) parts.push(count + unit);
    }
    label = parts.join(" ") + " " + label;
  }
  return label + (a.outcome === "failed" ? " (failed)" : "");
}
const ts = (at: number) => "<t:" + Math.floor(at / 1000) + ":F>";
export function formatCase(records: AuditEntry[]): string {
  const first = records[0]!;
  const reasons = [...new Map(records.map(a=>[normal(a.reason),a.reason])).values()];
  const expiry = records.filter(a=>a.expiresAt !== undefined).map(a=>actionLabel(a)+" expires: "+(a.expiresAt === null ? "Never" : ts(a.expiresAt!)));
  const delivered = records.filter(a=>a.dmDelivered !== undefined).map(a=>actionLabel(a)+" — "+(a.dmDelivered?"Delivered":"Full delivery not confirmed"));
  return [
    "User: "+(first.targetUsername ?? first.targetId),
    "User ID: "+first.targetId,
    (first.action==="dm"?"Action: ":"Punishment: ")+records.map(actionLabel).join(" + "),
    (first.action==="dm"?"Message: ":"Reason: ")+reasons.join("\n"),
    "Moderator: "+[...new Set(records.map(a=>a.actorId))].map(id=>"<@"+id+"> ("+id+")").join(", "),
    "Issued: "+ts(first.at),
    ...expiry,
    ...(delivered.length?["DM delivery: "+delivered.join("; ")]:[]),
    "Case ID: "+caseKey(first),
  ].join("\n");
}
