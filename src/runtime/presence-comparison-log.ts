import { appendFile, mkdir, readFile, rename } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';
import {
  comparePresence,
  PRESENCE_SOURCES,
  type PresenceComparison,
  type PresenceReport,
} from '../core/presence-comparison.js';

const ReportSchema = z.object({
  t: z.number().finite().nonnegative(),
  source: z.enum(PRESENCE_SOURCES),
  state: z.enum(['occupied', 'confirmed_empty', 'unknown']),
  count: z.number().int().nonnegative().nullable(),
});

/** Past this size the file is moved aside; one old file is kept. */
const MAX_BYTES = 4 * 1024 * 1024;
/** Reports kept in memory for the live summary. */
const MAX_MEMORY = 20_000;

/**
 * Appends what each presence sensor reports, one JSON line per report, so the
 * two can be compared later (scripts/presence-compare.mjs) or live (`summary`).
 * Logging never throws: a full disk must not touch the room's lights.
 */
export class PresenceComparisonLog {
  private reports: PresenceReport[] = [];
  private pending: Promise<unknown> = Promise.resolve();
  private bytes = 0;

  constructor(
    private readonly filePath: string,
    private readonly onWarning: (message: string) => void = () => undefined,
    private readonly now: () => number = Date.now,
  ) {}

  /** Reads what an earlier run wrote, so a restart does not reset the tally. */
  async load(): Promise<void> {
    try {
      const text = await readFile(this.filePath, 'utf8');
      this.bytes = Buffer.byteLength(text);
      for (const line of text.split('\n')) {
        if (!line) continue;
        try {
          this.reports.push(ReportSchema.parse(JSON.parse(line)));
        } catch {
          // A torn last line after a crash is not worth stopping for.
        }
      }
      this.reports = this.reports.slice(-MAX_MEMORY);
    } catch (error) {
      if (!(
        error instanceof Error &&
        'code' in error &&
        error.code === 'ENOENT'
      ))
        this.onWarning('The presence comparison log could not be read.');
    }
  }

  record(report: PresenceReport): void {
    this.reports.push(report);
    if (this.reports.length > MAX_MEMORY)
      this.reports.splice(0, this.reports.length - MAX_MEMORY);
    const line = `${JSON.stringify(report)}\n`;
    this.pending = this.pending
      .then(async () => {
        await mkdir(dirname(this.filePath), { recursive: true });
        if (this.bytes > MAX_BYTES) {
          await rename(this.filePath, `${this.filePath}.1`);
          this.bytes = 0;
        }
        await appendFile(this.filePath, line, { mode: 0o600 });
        this.bytes += Buffer.byteLength(line);
      })
      .catch(() =>
        this.onWarning('The presence comparison log could not be written.'),
      );
  }

  /** The tally since `sinceMs` ago, or over everything kept when omitted. */
  summary(sinceMs?: number): PresenceComparison {
    const now = this.now();
    const from = sinceMs === undefined ? 0 : now - sinceMs;
    // The state in force at `from` comes from the last report before it.
    const inside = this.reports.filter((report) => report.t >= from);
    const carried = PRESENCE_SOURCES.flatMap((source) => {
      const before = [...this.reports]
        .reverse()
        .find((report) => report.source === source && report.t < from);
      return before ? [{ ...before, t: from }] : [];
    });
    return comparePresence([...carried, ...inside], now);
  }

  async flush(): Promise<void> {
    await this.pending;
  }
}
