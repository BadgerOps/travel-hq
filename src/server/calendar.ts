export type CalendarEvent = {
  id: string;
  title: string;
  location: string | null;
  startsAt: string;
  endsAt: string | null;
  confirmation: string | null;
};
/** RFC 5545 TEXT, including untrusted CR/LF. Never interpolate raw values into content lines. */
export function escapeCalendarText(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/\r\n|\r|\n/g, "\\n")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
}
function fold(line: string) {
  let result = "",
    bytes = 0;
  for (const ch of line) {
    const size = new TextEncoder().encode(ch).length;
    if (bytes + size > 75) {
      result += "\r\n ";
      bytes = 1;
    }
    result += ch;
    bytes += size;
  }
  return result;
}
// Stored booking times are explicit instants paired with validated IANA zones.
// UTC serialization preserves the instant across DST and avoids incomplete VTIMEZONE definitions.
function instant(value: string) {
  return new Date(value)
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
}
export function calendar(events: CalendarEvent[], now = new Date()): string {
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Travel HQ//Private Calendar//EN",
    "CALSCALE:GREGORIAN",
  ];
  for (const e of events) {
    lines.push(
      "BEGIN:VEVENT",
      `UID:${escapeCalendarText(e.id)}@travel-hq`,
      `DTSTAMP:${instant(now.toISOString())}`,
      `DTSTART:${instant(e.startsAt)}`,
    );
    if (e.endsAt) lines.push(`DTEND:${instant(e.endsAt)}`);
    lines.push(`SUMMARY:${escapeCalendarText(e.title)}`);
    if (e.location) lines.push(`LOCATION:${escapeCalendarText(e.location)}`);
    if (e.confirmation)
      lines.push(
        `DESCRIPTION:${escapeCalendarText("Confirmation: " + e.confirmation)}`,
      );
    lines.push("END:VEVENT");
  }
  lines.push("END:VCALENDAR");
  return lines.map(fold).join("\r\n") + "\r\n";
}
