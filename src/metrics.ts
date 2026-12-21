// Push metrics into VictoriaMetrics using the InfluxDB wire protocol

export type InfluxValue = string | number | boolean;

/** Flatten a free-form message into one Influx-line-safe string value:
 *  whitespace collapsed (a raw newline would split the line-protocol
 *  payload into garbage lines), length capped. */
export function singleLine(message: string, maxLength = 160): string {
  const flat = message.replace(/\s+/g, ' ').trim();
  return flat.length > maxLength ? `${flat.slice(0, maxLength - 3)}...` : flat;
}

export function influxLine(
  measurement: string,
  tags: Record<string, InfluxValue> = {},
  fields: Record<string, InfluxValue> = {},
): string {
  const escapeToken = (value: InfluxValue): string =>
    String(value).replace(/([ ,=])/g, '\\$&');

  const tagPart = Object.entries(tags)
    .map(([key, value]) => `${escapeToken(key)}=${escapeToken(value)}`)
    .join(',');

  const fieldPart = Object.entries(fields)
    .map(([key, value]): string => {
      if (typeof value === 'number') {
        return Number.isInteger(value)
          ? `${escapeToken(key)}=${value}i`
          : `${escapeToken(key)}=${value}`;
      }
      if (typeof value === 'boolean') {
        return `${escapeToken(key)}=${value ? 'true' : 'false'}`;
      }
      return `${escapeToken(key)}="${String(value).replace(/"/g, '\\"')}"`;
    })
    .join(',');

  return `${measurement}${tagPart ? ',' + tagPart : ''} ${fieldPart}`;
}

export async function pushInfluxLines(
  url: string | undefined,
  lines: readonly string[],
): Promise<boolean> {
  if (!url || lines.length === 0) return false;
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    body: lines.join('\n') + '\n',
  });
  if (!response.ok) {
    const body = await response.text();
    throw new Error(
      `VictoriaMetrics write ${response.status}: ${body.slice(0, 200)}`,
    );
  }
  return true;
}
