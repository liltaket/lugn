import type { CapabilityInvocation } from './capabilities.js';
import { StatusError } from '../core/status-error.js';

export const experienceRoutes = [
  'routines/save',
  'routines/delete',
  'routines/action',
  'routines/bedtime',
  'routines/preview',
  'intelligence/settings',
  'intelligence/suggestion',
  'display/settings',
  'optical/settings',
  'duolingo/action',
] as const;
export type ExperienceRoute = (typeof experienceRoutes)[number];

/** Transport boundary: implementations validate bodies before changing intent. */
export interface ExperienceApi {
  snapshot(): {
    routines?: unknown;
    intelligence?: unknown;
    displayPower?: unknown;
    opticalSwitch?: unknown;
    deviceInfo?: unknown;
    duolingo?: unknown;
  };
  request(
    route: ExperienceRoute,
    body: unknown,
    invocation: CapabilityInvocation,
  ): Promise<unknown>;
  subscribe(listener: () => void): () => void;
}

export class ExperienceRequestError extends StatusError {}
