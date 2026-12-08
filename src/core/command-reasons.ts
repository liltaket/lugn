/**
 * Command reason of the lamp15 dial's brightness turns. The engine sends these
 * as `immediate` (no fade, or the shortest a transport allows), so the lights
 * keep up with the knob instead of each fading behind it. See
 * docs/LIGHTING.md "Wireless dial".
 */
export const dialTurnReason = 'Wireless dial turn';
