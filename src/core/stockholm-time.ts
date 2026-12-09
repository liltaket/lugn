/** Europe/Stockholm civil time: the one time zone Lugn's schedules use. */
export type StockholmParts = {
  year: number;
  /** 1-12. */
  month: number;
  day: number;
  hour: number;
  minute: number;
  /** 0 for Sunday, as `Date.getUTCDay`. */
  weekday: number;
};

const format = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Stockholm',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** The Stockholm wall clock and calendar date at `at`. */
export function stockholmParts(at: number): StockholmParts {
  const parts: StockholmParts = {
    year: 0,
    month: 0,
    day: 0,
    hour: 0,
    minute: 0,
    weekday: 0,
  };
  for (const part of format.formatToParts(at)) {
    if (part.type === 'weekday')
      parts.weekday = Math.max(0, WEEKDAYS.indexOf(part.value));
    else if (part.type in parts)
      parts[part.type as keyof StockholmParts] = Number(part.value);
  }
  return parts;
}

/** The civil date `offset` days after `date`, with its weekday. */
export function civilDay(
  date: { year: number; month: number; day: number },
  offset: number,
): { year: number; month: number; day: number; weekday: number } {
  const day = new Date(Date.UTC(date.year, date.month - 1, date.day + offset));
  return {
    year: day.getUTCFullYear(),
    month: day.getUTCMonth() + 1,
    day: day.getUTCDate(),
    weekday: day.getUTCDay(),
  };
}

/** First instant of a Stockholm civil time `HH:MM`; undefined inside a DST gap. */
export function stockholmInstant(
  date: { year: number; month: number; day: number },
  time: string,
): number | undefined {
  const [hour, minute] = time.split(':').map(Number) as [number, number];
  const civil = Date.UTC(date.year, date.month - 1, date.day, hour, minute);
  return [civil - 7_200_000, civil - 3_600_000].find((at) => {
    const local = stockholmParts(at);
    return (
      local.year === date.year &&
      local.month === date.month &&
      local.day === date.day &&
      local.hour === hour &&
      local.minute === minute
    );
  });
}
