import { sql } from "@/lib/db";
import { TARGETS } from "@/lib/iceTables";
import type { SaveResult } from "@/lib/saveIce";

export type NotifyResult = { notified: number; skipped: string | null; error: string | null };

type NewSlot = {
  id: number;
  source: string;
  ice_date: string | null;
  start_time: string | null;
  end_time: string | null;
  rink: string | null;
  duration_minutes: number | null;
  details: Record<string, string>;
};

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const fmtDate = (d: string | null) =>
  d ? new Date(`${d}T12:00:00Z`).toLocaleDateString("en-CA", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" }) : "?";
const detail = (d: Record<string, string>, re: RegExp) => d[Object.keys(d).find((h) => re.test(h)) ?? ""];
const line = (s: NewSlot) =>
  [fmtDate(s.ice_date), [s.start_time, s.end_time].filter(Boolean).join("–"), s.rink, s.duration_minutes && `${s.duration_minutes} min`,
    detail(s.details, /cost/i), detail(s.details, /^status/i)].filter(Boolean).join(" · ");

async function sendEmail(key: string, to: string, subject: string, text: string, html: string) {
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: process.env.NOTIFY_EMAIL_FROM || "PSMHA Ice <onboarding@resend.dev>",
      to: to.split(",").map((s) => s.trim()),
      subject, text, html,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Resend HTTP ${res.status}: ${await res.text()}`);
}

// Emails every available slot that has never been notified. notified_at is claimed atomically *before*
// sending, so overlapping runs can't double-send; on send failure the claim is released for the next run.
// A slot that drops off and reappears keeps its notified_at, so it is never emailed twice.
export async function notifyNew(): Promise<NotifyResult> {
  const { RESEND_API_KEY: key, NOTIFY_EMAIL_TO: to } = process.env;
  if (!key || !to) return { notified: 0, skipped: "RESEND_API_KEY or NOTIFY_EMAIL_TO not set", error: null };

  const slots = (await sql`
    UPDATE ice_availability SET notified_at = now()
    WHERE notified_at IS NULL AND is_available
    RETURNING id, source, ice_date::text, start_time, end_time, rink, duration_minutes, details`) as NewSlot[];
  if (!slots.length) return { notified: 0, skipped: null, error: null };

  const groups = TARGETS.map((t) => ({ t, rows: slots.filter((s) => s.source === t.key).sort((a, b) => (a.ice_date ?? "").localeCompare(b.ice_date ?? "")) }))
    .filter((g) => g.rows.length);
  const subject = `New ice: ${groups.map((g) => `${g.rows.length} ${g.t.iceType === "practice" ? "practice" : "game swap"}`).join(", ")}`;
  const text = groups.map((g) => `${g.t.label} (${g.t.url})\n${g.rows.map((s) => `- ${line(s)}`).join("\n")}`).join("\n\n");
  const html = groups.map((g) => `<h3><a href="${g.t.url}">${esc(g.t.label)}</a></h3><ul>${g.rows.map((s) => `<li>${esc(line(s))}</li>`).join("")}</ul>`).join("");

  try {
    await sendEmail(key, to, subject, text, html);
    return { notified: slots.length, skipped: null, error: null };
  } catch (e) {
    await sql`UPDATE ice_availability SET notified_at = NULL WHERE id = ANY(${slots.map((s) => s.id)}::bigint[])`;
    return { notified: 0, skipped: null, error: e instanceof Error ? e.message : String(e) };
  }
}

export type AlertResult = { alerted: string[]; error: string | null };

// Emails when a source can't be read (e.g. the site renamed a heading), at most once per 24 h per source.
// State lives in alert_state(key PK, last_sent_at); a source that reads fine again clears its row.
export async function alertFailures(results: SaveResult[]): Promise<AlertResult> {
  const { RESEND_API_KEY: key, NOTIFY_EMAIL_TO: to } = process.env;
  if (!key || !to) return { alerted: [], error: null };
  const okKeys = results.filter((r) => r.readable && !r.error).map((r) => r.source);
  if (okKeys.length) await sql`DELETE FROM alert_state WHERE key = ANY(${okKeys}::text[])`;
  const bad = results.filter((r) => !r.readable || r.error);
  if (!bad.length) return { alerted: [], error: null };

  const claimed = (await sql`
    INSERT INTO alert_state (key, last_sent_at) SELECT k, now() FROM unnest(${bad.map((r) => r.source)}::text[]) AS k
    ON CONFLICT (key) DO UPDATE SET last_sent_at = now() WHERE alert_state.last_sent_at < now() - interval '24 hours'
    RETURNING key`) as { key: string }[];
  const keys = claimed.map((c) => c.key);
  if (!keys.length) return { alerted: [], error: null };

  const rows = bad.filter((r) => keys.includes(r.source));
  const label = (k: string) => TARGETS.find((t) => t.key === k)?.label ?? k;
  const text = rows.map((r) => `- ${label(r.source)}: ${r.error ?? "not readable"}`).join("\n") +
    "\n\nNew listings from these sources are not being saved or emailed until this is fixed. Next reminder in 24 hours.";
  try {
    await sendEmail(key, to, `PSMHA Ice Check: ${rows.length} source${rows.length > 1 ? "s" : ""} failing`, text,
      `<ul>${rows.map((r) => `<li>${esc(label(r.source))}: ${esc(r.error ?? "not readable")}</li>`).join("")}</ul><p>New listings from these sources are not being saved or emailed until this is fixed. Next reminder in 24 hours.</p>`);
    return { alerted: keys, error: null };
  } catch (e) {
    await sql`DELETE FROM alert_state WHERE key = ANY(${keys}::text[])`;
    return { alerted: [], error: e instanceof Error ? e.message : String(e) };
  }
}
