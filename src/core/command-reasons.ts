/**
 * Command reason of the lamp15 dial's brightness turns. The engine sends these
 * with the dial's short fade (`lamp15.dial.turnFadeMs`, `immediate` at 0)
 * instead of each lamp's own, so the lights keep up with the knob. See
 * docs/LIGHTING.md "Wireless dial".
 */
export const dialTurnReason = 'Wireless dial turn';
