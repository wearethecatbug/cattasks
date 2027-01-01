import {bankedExtents, cubicDerivative, cubicPoint, safeCurve, safeHull, smoothstep, type AmbientGeometry, type AmbientPoint, type AmbientRect, type AmbientSize} from './ambient-anchors';

type BeeStop = Readonly<{point: AmbientPoint; landed: boolean; routeCeiling?: number}>;
type BeeTiming = Readonly<{hold: number; travel: number}>;
// The stop, controls, and timing at each array index define the outgoing leg.
// The last leg returns to the first stop. Times are in seconds.
export type BeeRoute = Readonly<{
    stops: readonly BeeStop[];
    controls: readonly (readonly [AmbientPoint, AmbientPoint])[];
    timings: readonly BeeTiming[];
    sway: number;
    cycleDuration: number;
}>;

export type BeeBridge = Readonly<{
    from: AmbientPoint;
    controlA: AmbientPoint;
    controlB: AmbientPoint;
    to: AmbientPoint;
    duration: number;
    targetOffset: number;
    hidden: boolean;
    startDirection: number;
    endDirection: number;
}>;

type BeeBridgeOrigin = Readonly<{
    from: AmbientPoint;
    velocity: AmbientPoint;
    facing: number;
    previousWidth?: number;
    previousBridge?: BeeBridge;
}>;

const BEE_FALLBACK_HOVER_DURATION = 1.28;
const BEE_PERCH_HOLDS = [4.6, 5.2] as const;

function sproutLoop(point: AmbientPoint): readonly BeeStop[] {
    const perch = {point: {x: point.x, y: point.y - 10}, landed: true};
    const loop = {point: {x: perch.point.x + 60, y: perch.point.y - 24}, landed: false};
    return [perch, loop];
}

function beeStops(geometry: AmbientGeometry, zone: AmbientRect, extent: AmbientPoint): readonly BeeStop[] {
    const top = zone.y + extent.y, bottom = zone.y + zone.height - extent.y;
    const verticalSpan = Math.max(0, bottom - top);
    const left = {x: zone.x + extent.x, y: top + verticalSpan * .72};
    const right = {x: zone.x + zone.width - extent.x, y: top + verticalSpan * .62};
    const middle = {x: (left.x + right.x) / 2, y: top + verticalSpan * .28};
    const fallback = [{point: left, landed: false}, {point: middle, landed: false}, {point: right, landed: false}];
    const names = geometry.page === 'all-tasks' ? ['sprout', 'yarn'] : ['study', 'nook'];
    const named = names.map(name => geometry.landings.find(landing => landing.name === name)).filter((landing): landing is NonNullable<typeof landing> => Boolean(landing));
    if (geometry.page === 'all-tasks' && named.length === 1 && named[0].name === 'sprout') {
        return sproutLoop(named[0].point);
    }
    if (geometry.page === 'all-tasks' && named.length === 0) {
        const center = {x: zone.x + zone.width / 2, y: zone.y + zone.height / 2};
        const circle = [{point: {x: center.x, y: center.y - 11}, landed: false}, {point: {x: center.x + 54, y: center.y}, landed: false}, {point: {x: center.x, y: center.y + 11}, landed: false}, {point: {x: center.x - 54, y: center.y}, landed: false}];
        return circle;
    }
    if (geometry.page === 'all-tasks' && named.length !== 2) return [];
    if (named.length !== 2) return fallback;
    // The painted leg alpha reaches roughly 10px below the centered body at
    // the selected scale, so the support stays in contact during a true rest.
    const landingPoints = named.map(landing => ({point: {x: landing.point.x, y: landing.point.y - 10}, landed: true}));
    const taskNumber = geometry.protectedRects.find(rect => rect.width <= 120 && rect.height <= 30 && rect.y > 48);
    const ceiling = Math.max(extent.y + 8, taskNumber ? taskNumber.y - 63 : Math.min(landingPoints[0].point.y, landingPoints[1].point.y) - 52);
    // The former middle corridor was treated as a third stop, so easing made
    // the bee visibly hang above the title. A direct pair retains the same
    // measured ceiling, and each candidate still proves both whole curves safe.
    for (const routeCeiling of [ceiling, ceiling - 12, ceiling - 24].filter(value => value >= extent.y + 8)) {
        const landings = landingPoints.map(landing => ({...landing, routeCeiling}));
        const valid = landings.every(stop => safeHull([stop.point], extent, geometry)) && safeBeeSway(landings, extent, geometry) !== undefined;
        if (valid) return landings;
    }
    return fallback;
}
export function topBeeCorridor(geometry: AmbientGeometry): AmbientRect | undefined {
    const top = 8;
    const lowerEdges = geometry.protectedRects.filter(rect => rect.y > 70).map(rect => rect.y - 12);
    const bottom = Math.min(geometry.height - 8, ...lowerEdges);
    if (bottom - top < 26) return undefined;
    let intervals = [{left: 8, right: geometry.width - 8}];
    for (const rect of geometry.protectedRects) {
        const expanded = {left: Math.max(8, rect.x - 12), right: Math.min(geometry.width - 8, rect.x + rect.width + 12), top: rect.y - 12, bottom: rect.y + rect.height + 12};
        if (expanded.bottom <= top || expanded.top >= bottom) continue;
        intervals = intervals.flatMap(interval => expanded.right <= interval.left || expanded.left >= interval.right
            ? [interval]
            : [{left: interval.left, right: Math.max(interval.left, expanded.left)}, {left: Math.min(interval.right, expanded.right), right: interval.right}])
            .filter(interval => interval.right - interval.left >= 32);
    }
    const best = intervals.sort((left, right) => right.right - right.left - (left.right - left.left))[0];
    return best ? {x: best.left, y: top, width: best.right - best.left, height: bottom - top} : undefined;
}
function beeTiming(stops: readonly BeeStop[], controls: readonly [AmbientPoint, AmbientPoint], index: number) {
    const current = stops[index], next = stops[(index + 1) % stops.length], [controlA, controlB] = controls;
    const distance = (left: AmbientPoint, right: AmbientPoint) => Math.hypot(right.x - left.x, right.y - left.y);
    const pathLength = distance(current.point, controlA) + distance(controlA, controlB) + distance(controlB, next.point);
    const hold = current.landed ? BEE_PERCH_HOLDS[index % BEE_PERCH_HOLDS.length] : BEE_FALLBACK_HOVER_DURATION + (index % 3) * .18;
    return {hold, travel: Math.min(9.4, 1.9 + pathLength / 150)};
}
function beeControls(stops: readonly BeeStop[], index: number) {
    const current = stops[index], next = stops[(index + 1) % stops.length];
    const deltaX = next.point.x - current.point.x;
    if (current.landed && next.landed) {
        // The return is deliberately a little higher, making a readable pair
        // of distinct safe arcs without introducing a third airborne station.
        const ceiling = (current.routeCeiling ?? next.routeCeiling ?? Math.min(current.point.y, next.point.y) - 62) - (index % 2 ? 12 : 0);
        const first = index % 2 ? .18 : .11, second = index % 2 ? .82 : .89;
        return [{x: current.point.x + deltaX * first, y: ceiling}, {x: current.point.x + deltaX * second, y: ceiling}] as const;
    }
    const controlY = index % 2 ? Math.min(current.point.y, next.point.y) : Math.max(current.point.y, next.point.y);
    return [{x: current.point.x + deltaX * .1, y: controlY}, {x: current.point.x + deltaX * .9, y: controlY}] as const;
}
function validBeeRoute(stops: readonly BeeStop[], extent: AmbientPoint, geometry: AmbientGeometry, sway = 3) {
    const swayingExtent = {x: extent.x, y: extent.y + sway};
    return stops.every((stop, index) => {
        const next = stops[(index + 1) % stops.length], [controlA, controlB] = beeControls(stops, index);
        return safeCurve([stop.point, controlA, controlB, next.point], swayingExtent, geometry);
    });
}
function safeBeeSway(stops: readonly BeeStop[], extent: AmbientPoint, geometry: AmbientGeometry) {
    return [3, 1, 0].find(sway => validBeeRoute(stops, extent, geometry, sway));
}

export function createBeeRoute(geometry: AmbientGeometry, zone: AmbientRect, size: AmbientSize, mode: 'default' | 'sprout-loop' = 'default'): BeeRoute | null {
    const extent = bankedExtents(size.halfWidth, size.halfHeight);
    const sprout = mode === 'sprout-loop' ? geometry.landings.find(landing => landing.name === 'sprout') : undefined;
    const stops = mode === 'default' ? beeStops(geometry, zone, extent) : sprout ? sproutLoop(sprout.point) : [];
    if (!stops.length) return null;
    const sway = safeBeeSway(stops, extent, geometry);
    if (sway === undefined) return null;
    const controls = stops.map((_, index) => beeControls(stops, index));
    const timings = stops.map((_, index) => beeTiming(stops, controls[index], index));
    const cycleDuration = timings.reduce((total, timing) => total + timing.hold + timing.travel, 0);
    return {stops, controls, timings, sway, cycleDuration};
}

export function sameBeeRoute(left: BeeRoute, right: BeeRoute) {
    return left.stops.length === right.stops.length && left.stops.every((stop, index) => {
        const other = right.stops[index];
        return stop.landed === other.landed && stop.routeCeiling === other.routeCeiling && Math.hypot(stop.point.x - other.point.x, stop.point.y - other.point.y) <= 1;
    });
}

export function beeRouteSamples(route: BeeRoute): readonly AmbientPoint[] {
    return route.stops.flatMap((stop, index) => Array.from({length: 25}, (_, sample) => cubicPoint(stop.point, ...route.controls[index], route.stops[(index + 1) % route.stops.length].point, sample / 24)));
}

export function beeBridgeSamples(bridge: BeeBridge): readonly AmbientPoint[] {
    // For a hidden re-entry only the eventual visible perch must clear the catbeetle.
    return bridge.hidden ? [bridge.to] : Array.from({length: 24}, (_, index) => cubicPoint(bridge.from, bridge.controlA, bridge.controlB, bridge.to, index / 23));
}

export function beeBridgeFits(bridge: BeeBridge, size: AmbientSize, geometry: AmbientGeometry) {
    const extent = bankedExtents(size.halfWidth, size.halfHeight);
    return bridge.hidden
        ? safeHull([bridge.to], extent, geometry)
        : safeCurve([bridge.from, bridge.controlA, bridge.controlB, bridge.to], extent, geometry);
}

export function createBeeBridge(route: BeeRoute, size: AmbientSize, geometry: AmbientGeometry, origin: BeeBridgeOrigin, clearsNeighbor: (bridge: BeeBridge) => boolean): BeeBridge | null {
    const {stops, timings} = route;
    const {from, velocity, facing, previousWidth, previousBridge} = origin;
    const speed = Math.hypot(velocity.x, velocity.y);
    const extent = bankedExtents(size.halfWidth, size.halfHeight);
    const forward = (index: number) => speed > 2 && (stops[index].point.x - from.x) * velocity.x + (stops[index].point.y - from.y) * velocity.y > 0;
    const indices = stops.map((_, index) => index).sort((left, right) => {
        if (forward(left) !== forward(right)) return forward(left) ? -1 : 1;
        return Math.hypot(stops[left].point.x - from.x, stops[left].point.y - from.y) - Math.hypot(stops[right].point.x - from.x, stops[right].point.y - from.y);
    });
    const candidate = (targetIndex: number, hidden: boolean): BeeBridge | null => {
        const to = stops[targetIndex].point;
        const distance = Math.hypot(to.x - from.x, to.y - from.y);
        const behind = speed > 2 && (to.x - from.x) * velocity.x + (to.y - from.y) * velocity.y < 0;
        const duration = hidden ? .3 : Math.max(.35, distance / 160, behind ? Math.min(1.2, 126 / speed) : 0);
        const controlA = {x: from.x + velocity.x * duration / 3, y: from.y + velocity.y * duration / 3};
        const targetOffset = timings.slice(0, targetIndex).reduce((total, timing) => total + timing.hold + timing.travel, 0);
        const startDirection = Math.sign(velocity.x) || Math.sign(facing) || 1;
        // Face the route segment that arrives at the destination, as the first frame rests there.
        const previous = stops[(targetIndex + stops.length - 1) % stops.length].point;
        const endDirection = Math.sign(to.x - previous.x) || Math.sign(to.x - from.x) || startDirection;
        const bridge = {from, controlA, controlB: to, to, duration, targetOffset, hidden, startDirection, endDirection};
        if ((!hidden && !safeCurve([from, controlA, to, to], extent, geometry)) || !clearsNeighbor(bridge)) return null;
        return bridge;
    };
    for (const index of indices) {
        const bridge = candidate(index, false);
        if (bridge) return bridge;
    }
    const midpoint = geometry.width / 2;
    const tryHiddenReturn = (sourceX: number) => {
        for (const index of indices) {
            const targetX = stops[index].point.x;
            const sameSide = (sourceX - midpoint) * (targetX - midpoint) >= 0;
            if (!sameSide || Math.abs(targetX - sourceX) > geometry.width * .26) continue;
            const bridge = candidate(index, true);
            if (bridge) return bridge;
        }
        return null;
    };
    const direct = tryHiddenReturn(from.x);
    if (direct || previousWidth === undefined) return direct;
    // Project only the choice of re-entry stop after a resize. The bridge itself stays hidden.
    const sourceX = previousBridge?.hidden ? previousBridge.to.x : from.x;
    return tryHiddenReturn(sourceX * geometry.width / previousWidth);
}

export function sampleBeeRoute(route: BeeRoute, elapsed: number, phase: number, epoch: number, targetOffset?: number) {
    const {stops, controls, timings, sway, cycleDuration} = route;
    let local = targetOffset ?? (elapsed - epoch + phase) % cycleDuration, segment = 0;
    while (segment < stops.length - 1) {
        const legTiming = timings[segment];
        const duration = legTiming.hold + legTiming.travel;
        if (local < duration) break;
        local -= duration; segment += 1;
    }
    const timing = timings[segment];
    const current = stops[segment], next = stops[(segment + 1) % stops.length];
    const previous = stops[(segment + stops.length - 1) % stops.length];
    const landing = current.landed && local < timing.hold;
    const moving = local >= timing.hold;
    const rate = (local - timing.hold) / timing.travel;
    const progress = moving ? smoothstep(rate) : 0;
    const [startControl, endControl] = controls[segment];
    const point = moving ? cubicPoint(current.point, startControl, endControl, next.point, progress) : current.point;
    let velocity = {x: 0, y: 0};
    if (moving) {
        const easingRate = 6 * rate * (1 - rate) / timing.travel;
        const derivative = cubicDerivative(current.point, startControl, endControl, next.point, progress);
        velocity = {x: derivative.x * easingRate, y: derivative.y * easingRate};
    }
    const swayWave = moving ? Math.sin(progress * Math.PI) * Math.sin(elapsed * 3.4 + phase) : 0;
    const incoming = Math.sign(current.point.x - previous.point.x), outgoing = Math.sign(next.point.x - current.point.x);
    const yawDuration = Math.min(.32, timing.hold), yawStart = timing.hold - yawDuration;
    // Rest facing the arriving leg until the short takeoff turn.
    const turn = !moving && incoming !== outgoing && local >= yawStart
        ? smoothstep((local - yawStart) / yawDuration)
        : 0;
    return {point: {x: point.x, y: point.y + swayWave * sway}, velocity, landing, moving, progress, swayWave, incoming, outgoing, turn, leavingPerch: current.landed, approachingPerch: next.landed};
}
