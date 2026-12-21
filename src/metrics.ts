// Push metrics into VictoriaMetrics using the InfluxDB wire protocol

export type InfluxValue = string | number | boolean;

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
