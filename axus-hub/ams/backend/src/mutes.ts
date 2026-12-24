// "Do not monitor" rules. A rule matches every item whose name contains its pattern
// (case-insensitive), e.g. "OBFH-MMC3" covers the bus firewall, its WAN links and any
// PRTG sensors on it. Mode "always" ignores the matches all the time; mode "hours"
// monitors them only inside a daily window (ET), e.g. a bus that is only on 7 AM to 7 PM.
// While a rule is in effect its items are left out of the counts, overall status and
// the morning digest, and are listed under "Not monitored" instead.

export interface MuteRule {
  id: number;
  pattern: string;
  note: string;
  mode: "always" | "hours";
  start_hm: string | null;   // "07:00" ET, start of the monitored window (mode hours)
  end_hm: string | null;     // "19:00" ET, end of the monitored window
  weekdays_only: boolean;    // mode hours: Sat/Sun are entirely not monitored
  by_email: string;
  by_name: string;
  at: string;
}

export const HM = /^([01]\d|2[0-3]):[0-5]\d$/;

const toMin = (hm: string) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5));

function etNow(now: Date): { min: number; weekday: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", weekday: "short", hourCycle: "h23",
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const wd = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(get("weekday"));
  return { min: Number(get("hour")) * 60 + Number(get("minute")), weekday: wd };
}

// True when the rule is ignoring its items right now.
export function muteInEffect(r: Pick<MuteRule, "mode" | "start_hm" | "end_hm" | "weekdays_only">, now = new Date()): boolean {
  if (r.mode !== "hours" || !r.start_hm || !r.end_hm) return true;
  const { min, weekday } = etNow(now);
  if (r.weekdays_only && (weekday === 0 || weekday === 6)) return true;
  const s = toMin(r.start_hm), e = toMin(r.end_hm);
  const inWindow = s <= e ? min >= s && min < e : min >= s || min < e;   // window may cross midnight
  return !inWindow;
}

export function matchMute<T extends Pick<MuteRule, "pattern">>(name: string, rules: T[]): T | undefined {
  const n = name.toLowerCase();
  return rules.find((r) => n.includes(r.pattern.toLowerCase()));
}

export function describeMute(r: Pick<MuteRule, "mode" | "start_hm" | "end_hm" | "weekdays_only">): string {
  if (r.mode !== "hours") return "Never monitored";
  return `Monitored ${r.start_hm} to ${r.end_hm} ET${r.weekdays_only ? ", weekdays only" : ""}`;
}
