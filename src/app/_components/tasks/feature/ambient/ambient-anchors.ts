export type AmbientRect = Readonly<{x: number; y: number; width: number; height: number}>;
export type AmbientPoint = Readonly<{x: number; y: number}>;
export type AmbientLanding = Readonly<{name: 'study' | 'nook' | 'shelf' | 'sprout' | 'yarn'; point: AmbientPoint}>;
type AmbientSurface = Readonly<{width: number; height: number; page: 'task' | 'all-tasks'; protectedRects: readonly AmbientRect[]; landings: readonly AmbientLanding[]}>;
type ButterflySpace = Readonly<{viewport: AmbientRect; excludedRects: readonly AmbientRect[]; visibleRects: readonly AmbientRect[]}>;
export type AmbientLayout = AmbientSurface & Readonly<{butterflyClearance: AmbientPoint}>;
export type AmbientGeometry = AmbientSurface & Readonly<{safeZones: readonly AmbientRect[]; butterfly: ButterflySpace}>;

const selectors = [
    '[data-cattasks-workspace-content]', '[data-cattasks-header] h1', '[data-v146-task-number]',
    '[data-cattasks-header] button', "[aria-label='Task filters']", "[aria-labelledby='taskListTitle']",
    "[aria-labelledby='taskSolutionHeading']", "[aria-labelledby='taskOutputHeading']", '.monaco-editor',
    '#cattasks-theme-options', "[aria-controls='cattasks-theme-options']", "[aria-label='Pet feeding strip']", '[role=dialog]'
] as const;
const GUTTER = 12;
const BUTTERFLY_CLEARANCE_CSS_PX = 16;
const MIN_WIDTH = 26;
const MIN_HEIGHT = 24;
const area = (rect: AmbientRect) => Math.max(0, rect.width) * Math.max(0, rect.height);
const nonEmpty = (rect: AmbientRect) => rect.width > 0 && rect.height > 0;
const valid = (rect: AmbientRect) => rect.width >= MIN_WIDTH && rect.height >= MIN_HEIGHT;
const overlap = (a: AmbientRect, b: AmbientRect) => a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;

function expanded(rect: AmbientRect, x: number, y: number): AmbientRect {
    return {x: rect.x - x, y: rect.y - y, width: rect.width + 2 * x, height: rect.height + 2 * y};
}

function subtract(source: AmbientRect, cut: AmbientRect): AmbientRect[] {
    if (!overlap(source, cut)) return [source];
    const left = Math.max(source.x, cut.x), top = Math.max(source.y, cut.y);
    const right = Math.min(source.x + source.width, cut.x + cut.width), bottom = Math.min(source.y + source.height, cut.y + cut.height);
    return [{x: source.x, y: source.y, width: source.width, height: top - source.y}, {x: source.x, y: bottom, width: source.width, height: source.y + source.height - bottom}, {x: source.x, y: top, width: left - source.x, height: bottom - top}, {x: right, y: top, width: source.x + source.width - right, height: bottom - top}].filter(nonEmpty);
}

function visibleRects(bounds: AmbientRect, excludedRects: readonly AmbientRect[]): AmbientRect[] {
    if (!nonEmpty(bounds)) return [];
    return excludedRects.reduce((remaining, rect) => remaining.flatMap(zone => subtract(zone, rect)), [bounds]);
}

/** Keep the preferred bay if it fits; otherwise use the largest clear bay. */
export function fitButterflyBay(bay: AmbientRect, space: ButterflySpace): AmbientRect | undefined {
    const {viewport, excludedRects} = space;
    const x = Math.max(bay.x, viewport.x);
    const y = Math.max(bay.y, viewport.y);
    const width = Math.min(bay.x + bay.width, viewport.x + viewport.width) - x;
    const height = Math.min(bay.y + bay.height, viewport.y + viewport.height) - y;
    const largestBay = (rects: readonly AmbientRect[]) => rects.filter(valid).sort((left, right) => area(right) - area(left))[0];
    return largestBay(visibleRects({x, y, width, height}, excludedRects)) ?? largestBay(space.visibleRects);
}
function logicalRect(element: Element, canvas: DOMRect, width: number, height: number): AmbientRect | null {
    const rect = element.getBoundingClientRect();
    if (!rect.width || !rect.height || !canvas.width || !canvas.height) return null;
    const scaleX = width / canvas.width, scaleY = height / canvas.height;
    return {x: (rect.left - canvas.left) * scaleX, y: (rect.top - canvas.top) * scaleY, width: rect.width * scaleX, height: rect.height * scaleY};
}
function localRect(element: Element, canvas: DOMRect, width: number, height: number): AmbientRect | null {
    const rect = logicalRect(element, canvas, width, height);
    if (!rect) return null;
    const left = Math.max(0, rect.x);
    const top = Math.max(0, rect.y);
    const right = Math.min(width, rect.x + rect.width);
    const bottom = Math.min(height, rect.y + rect.height);
    return right > left && bottom > top ? {x: left, y: top, width: right - left, height: bottom - top} : null;
}
function landing(element: Element, canvas: DOMRect, width: number, height: number): AmbientLanding | null {
    const name = element.getAttribute('data-capybara-art');
    // Contacts belong to the painted asset. Protected geometry remains clipped
    // by localRect(), but clipping the art box first would shift edge contacts.
    const rect = logicalRect(element, canvas, width, height);
    if (!rect) return null;
    const pointInCanvas = (point: AmbientPoint) => point.x >= 0 && point.x <= width && point.y >= 0 && point.y <= height;
    if (element.hasAttribute('data-cato-sleep-support')) {
        // The right end is the only shared clear shelf bay on the measured
        // desktop Task and catalogue layouts. This is an actual shelf seam,
        // not an invisible point over content or a clickable control.
        const point = {x: rect.x + rect.width - 40, y: rect.y + 1};
        return pointInCanvas(point) ? {name: 'shelf', point} : null;
    }
    const beeAnchor = element.getAttribute('data-cattasks-bee-anchor');
    if (beeAnchor === 'sprout' || beeAnchor === 'yarn') {
        // These contacts are tied to the painted catalogue art, rather than a
        // shelf-sized wrapper whose dimensions change with the title.
        const contact = beeAnchor === 'sprout' ? {x: .49, y: .02} : {x: .47, y: .062};
        const point = {x: rect.x + rect.width * contact.x, y: rect.y + rect.height * contact.y};
        return pointInCanvas(point) ? {name: beeAnchor, point} : null;
    }
    if (name !== 'study' && name !== 'nook') return null;
    // Measured against the painted asset rather than its transparent vignette box.
    const contact = name === 'study' ? {x: .6, y: .354} : {x: .75, y: .196};
    const point = {x: rect.x + rect.width * contact.x, y: rect.y + rect.height * contact.y};
    return pointInCanvas(point) ? {name, point} : null;
}
/** The real protected elements are also ResizeObserver targets in AmbientCanvas. */
export function protectedAmbientElements(root: HTMLElement): Element[] {
    return [...new Set(selectors.flatMap(selector => [...root.querySelectorAll(selector)]))]
        .filter(element => {
            if (element.closest('[data-cattasks-ambient]')) return false;
            const style = getComputedStyle(element);
            return style.display !== 'none' && style.visibility !== 'hidden';
        });
}
/** Measures DOM in a dirty pass and returns logical Pixi coordinates, never physical DPR pixels. */
export function measureAmbientLayout(root: HTMLElement, canvas: HTMLCanvasElement, width: number, height: number, elements: readonly Element[]): AmbientLayout {
    const canvasRect = canvas.getBoundingClientRect();
    const protectedRects = elements
        .map(element => localRect(element, canvasRect, width, height))
        .filter((rect): rect is AmbientRect => Boolean(rect));
    // Reserve one backing pixel so a partially covered edge pixel still clears
    // the CSS margin.
    const butterflyClearance = {
        x: width * (BUTTERFLY_CLEARANCE_CSS_PX / (canvasRect.width || 1) + 1 / (canvas.width || 1)),
        y: height * (BUTTERFLY_CLEARANCE_CSS_PX / (canvasRect.height || 1) + 1 / (canvas.height || 1)),
    };
    const landings = [...root.querySelectorAll('[data-capybara-art], [data-cato-sleep-support], [data-cattasks-bee-anchor]')].map(element => landing(element, canvasRect, width, height)).filter((item): item is AmbientLanding => Boolean(item));
    const page = root.dataset.cattasksPage === 'all-tasks' ? 'all-tasks' : 'task';
    return {width, height, page, protectedRects, butterflyClearance, landings};
}

export function sameAmbientLayout(previous: AmbientLayout, next: AmbientLayout): boolean {
    return previous.width === next.width && previous.height === next.height && previous.page === next.page
        && previous.butterflyClearance.x === next.butterflyClearance.x && previous.butterflyClearance.y === next.butterflyClearance.y
        && previous.protectedRects.length === next.protectedRects.length
        && previous.protectedRects.every((rect, index) => {
            const candidate = next.protectedRects[index];
            return rect.x === candidate.x && rect.y === candidate.y && rect.width === candidate.width && rect.height === candidate.height;
        }) && previous.landings.length === next.landings.length
        && previous.landings.every((contact, index) => {
            const candidate = next.landings[index];
            return contact.name === candidate.name && contact.point.x === candidate.point.x && contact.point.y === candidate.point.y;
        });
}

export function deriveAmbientGeometry({width, height, page, protectedRects, landings, butterflyClearance}: AmbientLayout): AmbientGeometry {
    const bounds: AmbientRect = {x: 8, y: 8, width: Math.max(0, width - 16), height: Math.max(0, height - 16)};
    const safeZones = visibleRects(bounds, protectedRects.map(rect => expanded(rect, GUTTER, GUTTER)))
        .filter(valid).sort((left, right) => area(right) - area(left)).slice(0, 8);
    const {x, y} = butterflyClearance;
    const viewport = {x, y, width: Math.max(0, width - 2 * x), height: Math.max(0, height - 2 * y)};
    const excludedRects = protectedRects.map(rect => expanded(rect, x, y));
    // The stencil needs every opening, including small ones.
    const butterfly = {viewport, excludedRects, visibleRects: visibleRects(viewport, excludedRects)};
    return {width, height, page, protectedRects, safeZones, butterfly, landings};
}
