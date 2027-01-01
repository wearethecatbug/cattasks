import {bankedExtents, cubicPoint, safeCurve, safeHull, smoothstep, type AmbientGeometry, type AmbientPoint} from './ambient-anchors';

export type CatbeetleRoute = Readonly<{support: AmbientPoint; flightStart: AmbientPoint; tiredStart: AmbientPoint; approach: AmbientPoint; sleep: AmbientPoint}>;
type CatbeetleRouteSample = Readonly<{time: number; point: AmbientPoint; tiredness: number; sleeping: boolean; waking: boolean}>;
export type AmbientRouteSamples = Readonly<{points: readonly AmbientPoint[]; extent: AmbientPoint}>;

export const CATBEETLE_SCALE = .20;
export const CATBEETLE_HALF_SIZE = {halfWidth: 160 * CATBEETLE_SCALE, halfHeight: 135 * CATBEETLE_SCALE};
const CATBEETLE_BANKED_EXTENT = bankedExtents(CATBEETLE_HALF_SIZE.halfWidth, CATBEETLE_HALF_SIZE.halfHeight);
const CATBEETLE_SLEEP_HEIGHT = 151;
const CATBEETLE_CYCLE_SECONDS = 26;

function tiredCurve({support, tiredStart, approach}: CatbeetleRoute) {
    return [tiredStart, {x: support.x + 12, y: tiredStart.y + 15}, {x: support.x + 7, y: approach.y - 12}, approach] as const;
}

function descentCurve({support, approach, sleep}: CatbeetleRoute) {
    return [approach, {x: support.x - 4, y: approach.y + 16}, {x: sleep.x, y: sleep.y - 10}, sleep] as const;
}

function takeoffCurve({sleep, flightStart}: CatbeetleRoute) {
    return [sleep, {x: sleep.x - 12, y: sleep.y - 19}, {x: flightStart.x - 4, y: flightStart.y + 14}, flightStart] as const;
}

export function createCatbeetleRoute(geometry: AmbientGeometry): CatbeetleRoute | null {
    const support = geometry.landings.find(landing => landing.name === 'shelf')?.point;
    if (!support) return null;
    const sleep = {x: support.x, y: support.y - CATBEETLE_SLEEP_HEIGHT * CATBEETLE_SCALE / 2};
    // Keep the catbeetle's dedicated right-bay route clear of the bee's
    // measured upper-right sweep; the conservative hull starts to its right.
    const flightStart = {x: support.x - 2, y: support.y - 38};
    const tiredStart = flightStart;
    const approach = {x: support.x - 6, y: support.y - 44};
    // The body and hinged wing pair are bounded before a parent bank; use the
    // same .12-radian envelope already accepted for light actors, which is
    // wider than this route's actual ±.08 bank.
    const extent = CATBEETLE_BANKED_EXTENT;
    const flightHull = [{x: flightStart.x - 14, y: flightStart.y - 4}, {x: flightStart.x + 14, y: flightStart.y + 18}];
    const route = {support, flightStart, tiredStart, approach, sleep};
    return safeHull(flightHull, extent, geometry)
        && [tiredCurve(route), descentCurve(route), takeoffCurve(route)].every(curve => safeCurve(curve, extent, geometry))
        ? route
        : null;
}

function catbeetleFlightPoint(route: CatbeetleRoute, progress: number): AmbientPoint {
    const angle = progress * Math.PI * 2;
    // A single shallow oval reads as a deliberate circuit.  The former second
    // vertical harmonic made the little route look like an abrupt particle
    // loop just as its hand-drawn yaw cells were changing.
    return {x: route.flightStart.x + Math.sin(angle) * 14, y: route.flightStart.y + (1 - Math.cos(angle)) * 7};
}

export function catbeetleFlightProgress(progress: number) {
    // A short, symmetric acceleration ramp lets the circuit meet its stopped
    // take-off/fatigue neighbours with a zero tangent without concentrating
    // most of the oval into the middle of the flight.
    const ramp = .12, inverse = 1 - progress;
    if (progress < ramp) return progress * progress / (2 * ramp * (1 - ramp));
    if (progress > 1 - ramp) return 1 - inverse * inverse / (2 * ramp * (1 - ramp));
    return (progress - ramp / 2) / (1 - ramp);
}

export function sampleCatbeetleRoute(route: CatbeetleRoute, elapsed: number): CatbeetleRouteSample {
    const time = ((elapsed % CATBEETLE_CYCLE_SECONDS) + CATBEETLE_CYCLE_SECONDS) % CATBEETLE_CYCLE_SECONDS;
    let point: AmbientPoint, tiredness = 0, sleeping = false, waking = false;
    if (time < 9.5) {
        // The eased parameter has a zero tangent at the joins: the last
        // take-off pose and first fatigue pose can settle instead of snapping
        // into a new direction at a route seam.
        point = catbeetleFlightPoint(route, catbeetleFlightProgress(time / 9.5));
    } else if (time < 13.5) {
        const progress = smoothstep((time - 9.5) / 4);
        point = cubicPoint(...tiredCurve(route), progress);
        tiredness = progress;
    } else if (time < 16) {
        const progress = smoothstep((time - 13.5) / 2.5);
        point = cubicPoint(...descentCurve(route), progress);
        tiredness = 1;
    } else if (time < 22) {
        point = route.sleep; sleeping = true;
    } else if (time < 23.5) {
        point = route.sleep; waking = true;
    } else {
        const progress = smoothstep((time - 23.5) / 2.5);
        point = cubicPoint(...takeoffCurve(route), progress);
    }
    return {time, point, tiredness, sleeping, waking};
}

// The actors' clocks are independent, so compare every pair of sampled positions.
export function catbeetleClearsActors(route: CatbeetleRoute, actors: readonly AmbientRouteSamples[]) {
    const cat = CATBEETLE_BANKED_EXTENT;
    const samples = Array.from({length: 96}, (_, index) => sampleCatbeetleRoute(route, index / 96 * CATBEETLE_CYCLE_SECONDS).point);
    return actors.every(({points, extent}) => samples.every(point => points.every(other =>
        Math.abs(point.x - other.x) > cat.x + extent.x + 8 || Math.abs(point.y - other.y) > cat.y + extent.y + 8
    )));
}
