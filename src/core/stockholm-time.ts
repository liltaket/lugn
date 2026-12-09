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
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

/** The Stockholm wall clock and calendar date at `at`. */
export function stockholmParts(at: number): StockholmParts {
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  for (const part of format.formatToParts(at)) {
    if (part.type === 'year') year = Number(part.value);
    else if (part.type === 'month') month = Number(part.value);
    else if (part.type === 'day') day = Number(part.value);
    else if (part.type === 'hour') hour = Number(part.value);
    else if (part.type === 'minute') minute = Number(part.value);
  }
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return { year, month, day, hour, minute, weekday };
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
