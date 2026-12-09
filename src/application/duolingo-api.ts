import { z } from 'zod';
import type { CapabilityInvocation } from './capabilities.js';
import type { DuolingoReminder } from './duolingo-reminder.js';
import {
  ExperienceRequestError,
  type ExperienceApi,
  type ExperienceRoute,
} from './experience-api.js';

const StageSchema = z.union([
  z.literal(1),
  z.literal(2),
  z.literal(3),
  z.literal(4),
  z.literal(5),
]);

export const DuolingoActionSchema = z.discriminatedUnion('action', [
  /** Ask Duolingo now ("Klart!"). */
  z.object({ action: z.literal('check') }).strict(),
  z
    .object({
      action: z.literal('snooze'),
      minutes: z.number().int().min(15).max(240).default(60),
    })
    .strict(),
  /** No more reminders today ("Inte ikväll"). */
  z.object({ action: z.literal('dismiss') }).strict(),
  /** Undo a snooze or a dismissal. */
  z.object({ action: z.literal('resume') }).strict(),
  /** Show Duo (and tint the lamp) now for two minutes, whatever the room. */
  z
    .object({ action: z.literal('test'), stage: StageSchema.optional() })
    .strict(),
  /** End the reminder on screen (a test, say). */
  z.object({ action: z.literal('stop') }).strict(),
  /** The add-on's switch, the same as on the Hub settings page. */
  z.object({ action: z.literal('enable'), value: z.boolean() }).strict(),
]);

/** Adds the Duolingo reminder's state and actions to the experience API. */
export class DuolingoApi implements ExperienceApi {
  constructor(
    private readonly base: ExperienceApi,
    private readonly reminder: DuolingoReminder,
  ) {}

  snapshot(): ReturnType<ExperienceApi['snapshot']> {
    return { ...this.base.snapshot(), duolingo: this.reminder.snapshot() };
  }

  subscribe(listener: () => void): () => void {
    const unsubscribers = [
      this.base.subscribe(listener),
      this.reminder.subscribe(listener),
    ];
    return () => {
      for (const unsubscribe of unsubscribers) unsubscribe();
    };
  }

  async request(
    route: ExperienceRoute,
    body: unknown,
    invocation: CapabilityInvocation,
  ): Promise<unknown> {
    if (route !== 'duolingo/action')
      return this.base.request(route, body, invocation);
    const input = DuolingoActionSchema.parse(body);
    try {
      return { duolingo: await this.reminder.act(input) };
    } catch (error) {
      if (
        error instanceof Error &&
        error.message === 'duolingo_switch_unavailable'
      )
        throw new ExperienceRequestError(503, error.message);
      throw error;
    }
  }
}
