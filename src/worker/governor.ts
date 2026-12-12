/**
 * Daily usage governor. Keeps this trainer, plus anything else on the account
 * it can see, under a fraction (default 80%) of the plan's daily allowance,
 * and spreads training evenly across the UTC day.
 *
 * Free plan limits reset at 00:00 UTC. Paid plan allowances are monthly; the
 * governor uses 1/30 of them per day.
 */

export type Plan = "free" | "paid";

export interface PlanLimits {
  /** Durable Object requests per day (alarms and fetches). */
  doRequests: number;
  /** SQLite rows written per day. */
  rowsWritten: number;
  /** SQLite rows read per day. */
  rowsRead: number;
  /** Durable Object duration, GB-seconds per day (128 MB objects bill 0.125 GB). */
  gbSeconds: number;
  /** Workers requests per day (dashboard API traffic). */
  workerRequests: number;
  /** Target CPU work per alarm, ms. Free plan invocations get 10 ms. */
  sliceMs: number;
  /** Work between yields inside one alarm, ms. */
  chunkMs: number;
  /** Ceiling on work units per chunk, before speed has been measured. */
  maxUnits: number;
  minIntervalMs: number;
  maxIntervalMs: number;
}

export const PLANS: Record<Plan, PlanLimits> = {
  free: {
    doRequests: 100_000,
    rowsWritten: 100_000,
    rowsRead: 5_000_000,
    gbSeconds: 13_000,
    workerRequests: 100_000,
    sliceMs: 5,
    chunkMs: 5,
    maxUnits: 6_000,
    minIntervalMs: 250,
    maxIntervalMs: 5_000,
  },
  paid: {
    doRequests: 1_000_000 / 30,
    rowsWritten: 50_000_000 / 30,
    rowsRead: 25_000_000_000 / 30,
    gbSeconds: 400_000 / 30,
    workerRequests: 10_000_000 / 30,
    sliceMs: 4_000,
    chunkMs: 100,
    maxUnits: 2_000_000,
    minIntervalMs: 0,
    maxIntervalMs: 5_000,
  },
};

export const GB_PER_OBJECT = 0.125;

export interface Usage {
  day: string;
  alarms: number;
  doRequests: number;
  apiRequests: number;
  rowsWritten: number;
  rowsRead: number;
  /** Wall time while active, ms. */
  activeMs: number;
  /** Work units done (feature passes). */
  units: number;
  /** Usage by everything else on the account, from the analytics API (if configured). */
  others: { doRequests: number; gbSeconds: number; workerRequests: number; at: number } | null;
}

export function utcDay(t = Date.now()): string {
  return new Date(t).toISOString().slice(0, 10);
}

export function msToUtcMidnight(t = Date.now()): number {
  const d = new Date(t);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1) - t;
}

export function freshUsage(day = utcDay()): Usage {
  return { day, alarms: 0, doRequests: 0, apiRequests: 0, rowsWritten: 0, rowsRead: 0, activeMs: 0, units: 0, others: null };
}

export interface BudgetView {
  fraction: number;
  limits: { doRequests: number; rowsWritten: number; rowsRead: number; gbSeconds: number };
  used: { doRequests: number; rowsWritten: number; rowsRead: number; gbSeconds: number };
  /** Share of the cap used, per metric, 0..1+ (1 = at the cap, which is `fraction` of the allowance). */
  share: { doRequests: number; rowsWritten: number; rowsRead: number; gbSeconds: number };
  /** Highest share of the plan's full allowance across metrics. */
  ofAllowance: number;
  alarmsLeft: number;
  intervalMs: number;
  exhausted: boolean;
}

/**
 * Decide how many alarms remain today and how far apart they should be.
 * `reserve` holds back rows and requests for saving a checkpoint and for
 * dashboard traffic.
 */
export function budget(
  plan: PlanLimits,
  fraction: number,
  u: Usage,
  avgAlarmMs: number,
  reserve: { rows: number; requests: number },
  now = Date.now(),
): BudgetView {
  const o = u.others;
  const used = {
    doRequests: u.doRequests + (o?.doRequests ?? 0),
    rowsWritten: u.rowsWritten,
    rowsRead: u.rowsRead,
    gbSeconds: (u.activeMs / 1000) * GB_PER_OBJECT + (o?.gbSeconds ?? 0),
  };
  const cap = {
    doRequests: plan.doRequests * fraction,
    rowsWritten: plan.rowsWritten * fraction,
    rowsRead: plan.rowsRead * fraction,
    gbSeconds: plan.gbSeconds * fraction,
  };
  // An alarm costs one request and (conservatively) one row for setAlarm.
  const perAlarmGbs = (Math.max(avgAlarmMs, 1) / 1000) * GB_PER_OBJECT;
  const alarmsLeft = Math.floor(
    Math.min(
      cap.doRequests - used.doRequests - reserve.requests,
      cap.rowsWritten - used.rowsWritten - reserve.rows,
      (cap.gbSeconds - used.gbSeconds) / perAlarmGbs,
    ),
  );
  const untilMidnight = msToUtcMidnight(now);
  const exhausted = alarmsLeft < 1;
  const raw = exhausted ? untilMidnight : untilMidnight / alarmsLeft;
  const intervalMs = exhausted ? untilMidnight : Math.min(plan.maxIntervalMs, Math.max(plan.minIntervalMs, raw));
  const share = {
    doRequests: used.doRequests / cap.doRequests,
    rowsWritten: used.rowsWritten / cap.rowsWritten,
    rowsRead: used.rowsRead / cap.rowsRead,
    gbSeconds: used.gbSeconds / cap.gbSeconds,
  };
  const ofAllowance = Math.max(...Object.values(share)) * fraction;
  return { fraction, limits: cap, used, share, ofAllowance, alarmsLeft: Math.max(0, alarmsLeft), intervalMs, exhausted };
}

/**
 * Account-wide usage for today from the GraphQL Analytics API. Needs an API
 * token with Account Analytics read access. Returns null on any failure.
 */
export async function fetchAccountUsage(
  token: string,
  accountId: string,
): Promise<{ doRequests: number; gbSeconds: number; workerRequests: number } | null> {
  const day = utcDay();
  const start = `${day}T00:00:00Z`;
  const query = `query($a:String!,$d:Date!,$s:Time!){viewer{accounts(filter:{accountTag:$a}){
    dor: durableObjectsInvocationsAdaptiveGroups(limit:1000,filter:{date_geq:$d}){sum{requests}}
    dop: durableObjectsPeriodicGroups(limit:1000,filter:{date_geq:$d}){sum{activeTime}}
    w: workersInvocationsAdaptive(limit:1000,filter:{datetime_geq:$s}){sum{requests}}
  }}}`;
  try {
    const res = await fetch("https://api.cloudflare.com/client/v4/graphql", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ query, variables: { a: accountId, d: day, s: start } }),
    });
    if (!res.ok) return null;
    const j = (await res.json()) as {
      data?: { viewer?: { accounts?: Array<{ dor: Array<{ sum: { requests: number } }>; dop: Array<{ sum: { activeTime: number } }>; w: Array<{ sum: { requests: number } }> }> } };
    };
    const a = j.data?.viewer?.accounts?.[0];
    if (!a) return null;
    const sum = <T>(rows: T[], f: (r: T) => number) => rows.reduce((s, r) => s + (f(r) || 0), 0);
    return {
      doRequests: sum(a.dor, (r) => r.sum.requests),
      gbSeconds: (sum(a.dop, (r) => r.sum.activeTime) / 1e6) * GB_PER_OBJECT,
      workerRequests: sum(a.w, (r) => r.sum.requests),
    };
  } catch {
    return null;
  }
}
