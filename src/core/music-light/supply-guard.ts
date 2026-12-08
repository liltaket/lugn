/**
 * The LB100's power supply steps up about 50 % in light when the summed
 * linear drive of its channels rises through `step` (about 0.135) and falls
 * back only well below. Pulses across that range would make the strip jump
 * at random beats. The guard keeps the strip on one side, with a wider
 * hysteresis of its own: while low the sum is capped under the step until the
 * wanted sum is well above it; while high it is held over the supply's
 * fall-back range until the wanted sum is well below. Hue is kept.
 */
export class SupplyStepGuard {
  high = false;
  static readonly LOW_CAP = 0.85;
  static readonly HIGH_FLOOR = 0.75;
  static readonly GO_HIGH = 1.2;
  static readonly GO_LOW = 0.45;

  constructor(private readonly step: number) {}

  apply(colour: number[]): void {
    if (this.step <= 0) return;
    const sum = colour[0]! + colour[1]! + colour[2]!;
    if (this.high) {
      if (sum < SupplyStepGuard.GO_LOW * this.step) this.high = false;
    } else if (sum > SupplyStepGuard.GO_HIGH * this.step) this.high = true;
    const target = this.high
      ? Math.max(sum, SupplyStepGuard.HIGH_FLOOR * this.step)
      : Math.min(sum, SupplyStepGuard.LOW_CAP * this.step);
    if (sum <= 1e-6) {
      if (this.high) colour.fill(target / 3, 0, 3);
      return;
    }
    const k = target / sum;
    for (let c = 0; c < 3; c++) colour[c] = colour[c]! * k;
  }
}
