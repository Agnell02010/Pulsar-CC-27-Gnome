/* The GTK "jiggle", in the shell: an underdamped wobble on the scale of an
 * actor, never on its position, so the panel stays where the shell put it.
 *
 * Same idea as the buttons of gtk-jelly: the thing does not stop at 1.02 and
 * call it a bounce, it goes past and comes back — and the two axes do NOT move
 * by the same amount. A uniform overshoot reads as a camera zoom; a small
 * cross-axis difference reads as jelly. The stretch is kept under 2% so at
 * rest you cannot tell it ever happened.
 *
 * Driven by the compositor's own frames (BEFORE_REDRAW), so it costs nothing
 * while nothing moves and it is in step with the panel's own animation.
 */
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';

const TAU = Math.PI * 2;
const SUB_STEP_S = 0.002;
const MAX_STEP_S = 0.066;

/* Exact solution of the damped oscillator for one sub-step, so the wobble has
 * the same shape on a busy frame (several stage views) as on an idle one. */
function advance(ctrl, dt, alpha, omegaD, omega2) {
    let remaining = dt;
    while (remaining > 1e-6) {
        const h = Math.min(remaining, SUB_STEP_S);
        remaining -= h;
        const exp = Math.exp(-alpha * h);
        const cos = Math.cos(omegaD * h);
        const sin = Math.sin(omegaD * h);

        const x0 = ctrl.x;
        const v0 = ctrl.vx;
        ctrl.x = exp * (x0 * cos + ((v0 + alpha * x0) / omegaD) * sin);
        ctrl.vx = exp * (v0 * cos - ((alpha * v0 + omega2 * x0) / omegaD) * sin);

        const y0 = ctrl.y;
        const w0 = ctrl.vy;
        ctrl.y = exp * (y0 * cos + ((w0 + alpha * y0) / omegaD) * sin);
        ctrl.vy = exp * (w0 * cos - ((alpha * w0 + omega2 * y0) / omegaD) * sin);
    }
}

function stop(ctrl) {
    if (!ctrl)
        return;
    if (ctrl.id) {
        try {
            global.compositor.get_laters().remove(ctrl.id);
        } catch (e) { /* the compositor is going away */ }
        ctrl.id = 0;
    }
    try {
        ctrl.actor.scale_x = 1;
        ctrl.actor.scale_y = 1;
    } catch (e) { /* actor destroyed */ }
    if (ctrl.actor._jellyJiggle === ctrl)
        ctrl.actor._jellyJiggle = null;
}

/**
 * Starts the wobble on @actor, replacing any wobble still running on it.
 *
 * @param {St.Widget} actor the actor to scale
 * @param {object} [opts]
 * @param {number} [opts.amp] peak deviation, in scale units (0.018 = 1.8%)
 * @param {number} [opts.cross] how much the second axis moves the other way
 * @param {number} [opts.response] period of the wobble, in seconds
 * @param {number} [opts.damping] 1 = no bounce at all
 * @param {number[]} [opts.pivot] pivot of the scale, [x, y] (default centre)
 * @param {boolean} [opts.swap] lead with the vertical axis (stretch down) and
 *   make the horizontal one the small counter-move
 * @returns {object|null} the running controller, or null when nothing ran
 */
export function jiggle(actor, opts = {}) {
    if (!actor)
        return null;

    const amp = opts.amp ?? 0.018;
    if (!(amp > 0))
        return null;
    const cross = opts.cross ?? 0.55;
    const response = Math.max(0.08, opts.response ?? 0.32);
    const damping = Math.min(0.98, Math.max(0.02, opts.damping ?? 0.34));

    stop(actor._jellyJiggle);

    const omega = TAU / response;
    const alpha = damping * omega;
    const omegaD = omega * Math.sqrt(Math.max(0.05, 1 - damping * damping));
    const omega2 = omega * omega;
    // A velocity kick of amp * omegaD would peak at amp * e^(-alpha * tPeak):
    // the damping eats it before the first crest. Dividing that decay out makes
    // `amp` the height you actually see.
    const tPeak = Math.atan2(omegaD, alpha) / omegaD;
    const kick = amp * omegaD * Math.exp(alpha * tPeak);

    // `swap`: the wobble leads on y (a vertical stretch) instead of on x, so a
    // panel hanging from its top edge unfolds downwards rather than sideways.
    const swap = opts.swap === true;
    const ctrl = {
        actor,
        id: 0,
        x: 0,
        vx: swap ? -kick * cross : kick,
        y: 0,
        vy: swap ? kick : -kick * cross,
        lastUs: GLib.get_monotonic_time(),
    };

    const [px, py] = opts.pivot ?? [0.5, 0.5];
    try {
        actor.set_pivot_point(px, py);
    } catch (e) { /* ignore */ }
    actor._jellyJiggle = ctrl;

    const tick = () => {
        ctrl.id = 0;
        if (ctrl.actor._jellyJiggle !== ctrl)
            return GLib.SOURCE_REMOVE;

        const nowUs = GLib.get_monotonic_time();
        const dt = Math.min(Math.max(0, (nowUs - ctrl.lastUs) / 1e6), MAX_STEP_S);
        ctrl.lastUs = nowUs;
        advance(ctrl, dt, alpha, omegaD, omega2);

        try {
            actor.scale_x = 1 + ctrl.x;
            actor.scale_y = 1 + ctrl.y;
        } catch (e) {
            stop(ctrl);
            return GLib.SOURCE_REMOVE;
        }

        if (Math.abs(ctrl.x) < 0.0004 && Math.abs(ctrl.vx) < 0.01 &&
            Math.abs(ctrl.y) < 0.0004 && Math.abs(ctrl.vy) < 0.01) {
            stop(ctrl);
            return GLib.SOURCE_REMOVE;
        }

        ctrl.id = global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, tick);
        return GLib.SOURCE_REMOVE;
    };

    ctrl.id = global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, tick);
    return ctrl;
}

/** Cancels a running wobble and leaves the actor at scale 1. */
export function stopJiggle(actor) {
    stop(actor?._jellyJiggle);
}
