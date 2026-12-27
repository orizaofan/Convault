/** Zero-dependency sub-stepped damped harmonic oscillator for tactile UI motion.
 *  Sub-stepping at <= 4ms guarantees identical feel across 60Hz, 120Hz, and 240Hz displays. */
export class Spring {
  value: number;
  target: number;
  velocity = 0;
  stiffness: number;
  damping: number;
  mass: number;

  constructor(value: number, stiffness = 400, damping = 30, mass = 1) {
    this.value = value;
    this.target = value;
    this.stiffness = stiffness;
    this.damping = damping;
    this.mass = mass;
  }

  set(target: number) {
    this.target = target;
  }

  snap(val: number) {
    this.value = val;
    this.target = val;
    this.velocity = 0;
  }

  impulse(v: number) {
    this.velocity += v;
  }

  step(dt: number): number {
    const clamped = Math.min(Math.max(dt, 0), 0.05);
    const subSteps = Math.max(1, Math.ceil(clamped / 0.004));
    const h = clamped / subSteps;
    for (let i = 0; i < subSteps; i++) {
      const force = -this.stiffness * (this.value - this.target);
      const damper = -this.damping * this.velocity;
      const accel = (force + damper) / this.mass;
      this.velocity += accel * h;
      this.value += this.velocity * h;
    }
    return this.value;
  }

  atRest(eps = 0.08): boolean {
    return Math.abs(this.value - this.target) < eps && Math.abs(this.velocity) < eps;
  }
}

export const SPRING_PRESETS = {
  tactile: { stiffness: 480, damping: 26, mass: 1 },
  pill: { stiffness: 420, damping: 32, mass: 1 },
  morph: { stiffness: 275, damping: 27, mass: 1 },
} as const;

export function prefersFullMotion(): boolean {
  if (typeof window === "undefined" || typeof document === "undefined") return false;
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return false;
  const layout = document.querySelector<HTMLElement>(".layout[data-motion]");
  return !layout || layout.dataset.motion === "full";
}
