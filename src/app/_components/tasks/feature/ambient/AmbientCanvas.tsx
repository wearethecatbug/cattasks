'use client';

import {useEffect, useLayoutEffect, useRef, useState} from 'react';
import type {AccessibilitySystemOptions, Application, CanvasSource, Container, Graphics, ImageSource, Matrix, Sprite, Texture} from 'pixi.js';
import {isWarhammerTheme as isChaosTheme, type CatTasksTheme, type WarhammerTheme} from '@/app/_components/tasks/Browser TSX Components/taskDashboard/CatTasksTheme';
import {bankedExtents, cubicDerivative, cubicPoint, LIGHT_INSECT_MAX_ROTATION, smoothstep, deriveAmbientGeometry, fitButterflyBay, measureAmbientLayout, protectedAmbientElements, sameAmbientLayout, type AmbientGeometry, type AmbientLayout, type AmbientPoint, type AmbientRect} from './ambient-anchors';
import {createBroadButterflyRoute, createFallbackButterflyRoute, type ButterflyRoute} from './butterfly-route';
import {beeBridgeFits, beeBridgeSamples, beeRouteSamples, createBeeBridge, createBeeRoute, sameBeeRoute, sampleBeeRoute, topBeeCorridor, type BeeBridge, type BeeRoute} from './bee-route';
import {CATBEETLE_HALF_SIZE, CATBEETLE_SCALE, catbeetleClearsActors, catbeetleFlightProgress, createCatbeetleRoute, sampleCatbeetleRoute, type AmbientRouteSamples, type CatbeetleRoute} from './catbeetle-route';
import {CreatureMotion, type ChaosRenderPolicy} from './creature-motion';

type Props = {theme: CatTasksTheme; motionEnabled: boolean};
type Pixi = typeof import('pixi.js');
type AmbientTick = (ticker: {deltaMS: number}) => void;
type AmbientSceneFrame = {flushLayout: () => void; requestPaint: () => void};
type LightSpecies = 'butterfly' | 'bee';
type BeeArt = {bitmap: ImageBitmap; source: ImageSource; frames: {side: Texture; threeQuarter: Texture; front: Texture; wing: Texture; antenna: Texture; leg: Texture}};
type BeeView = {body: Sprite; bodyNext: Sprite; frontWing: Sprite; rearWing: Sprite; antenna: Sprite; farAntenna: Sprite; leg: Sprite; frames: BeeArt['frames']};
type ButterflyFrames = {dorsal: Texture; ventral: Texture; side: Texture; front: Texture};
type ButterflyArt = {bitmap: ImageBitmap; source: ImageSource; frames: ButterflyFrames; kind: 'copper' | 'violet'};
type ButterflyWing = {node: Container; dorsal: Sprite; ventral: Sprite; matrix: Matrix};
type ButterflyView = {body: Sprite; bodyNext: Sprite; frontWing: ButterflyWing; rearWing: ButterflyWing; kind: ButterflyArt['kind']};
type CatbeetleArt = {bitmap: ImageBitmap; source: ImageSource; wing: Texture};
type CatbeetleActionArt = {bitmap: ImageBitmap; source: ImageSource; frames: readonly Texture[]};
type CatbeetleAtlases = {flight: CatbeetleArt; actions: CatbeetleActionArt};
type CatbeetleView = {body: Sprite; frames: readonly Texture[]; nearWing: Sprite; farWing: Sprite; nearWingMatrix: Matrix; farWingMatrix: Matrix; scale: number};
type FireflyArt = {source: CanvasSource; texture: Texture};
type FireflyView = {halo: Sprite; core: Graphics};
type BeeFrame = Readonly<{elapsed: number; workspaceLayoutPending: boolean}>;
type BeeTransition = BeeBridge & Readonly<{
    startedAt: number;
    bodyTexture: Texture;
    bodyNextTexture: Texture;
    bodyAlpha: number;
    bodyNextAlpha: number;
    frontWing: readonly [number, number, number];
    rearWing: readonly [number, number, number];
}>;
type BeeDisplay = {kind: 'bee'; bee: BeeView};
type ButterflyDisplay = {kind: 'butterfly'; butterfly: ButterflyView};
type FallbackInsectDisplay = {kind: 'fallback-insect'; species: LightSpecies; wings: readonly [Graphics, Graphics]};
type FireflyDisplay = {kind: 'firefly'; firefly: FireflyView};
type DarkDotDisplay = {kind: 'dark-dot'};
type DrawnDisplay = BeeDisplay | ButterflyDisplay | FallbackInsectDisplay | FireflyDisplay | DarkDotDisplay;
type DrawnNode = {node: Container; halfWidth: number; halfHeight: number; preferredScale?: number};
type DrawnMotif = DrawnNode & DrawnDisplay;
type PlacedNode = {node: Container; zone: AmbientRect; phase: number; halfWidth: number; halfHeight: number; originX: number; originY: number; pulsePeriod: number};
type BeeMotif = PlacedNode & BeeDisplay & {
    route: BeeRoute;
    routePage: AmbientGeometry['page'];
    routeWidth?: number;
    velocity?: AmbientPoint;
    epoch?: number;
    transition?: BeeTransition;
};
type ButterflyMotif = PlacedNode & ButterflyDisplay & {route: ButterflyRoute; visibleSamples?: readonly AmbientPoint[]};
type CatbeetleMotif = PlacedNode & {kind: 'catbeetle'; catbeetle: CatbeetleView; route: CatbeetleRoute};
type Motif = BeeMotif | ButterflyMotif | CatbeetleMotif | (PlacedNode & (FallbackInsectDisplay | FireflyDisplay | DarkDotDisplay));
type AmbientArt = Readonly<{bee: BeeArt | null; butterflies: readonly ButterflyArt[]; catbeetle: CatbeetleAtlases | null; firefly: FireflyArt | null}>;
type AmbientPopulation = {motifs: Motif[]; catbeetleEligible: boolean};
const CHAOS_PAIRS: Readonly<Record<WarhammerTheme, readonly [string, string]>> = {
    khorne: ['juggernaut', 'scorpion'], nurgle: ['puzan', 'mokhovik'], slaanesh: ['fiend', 'moth'], tzeentch: ['familiar', 'screamer'],
};

/**
 * Chaos is admitted only into measured side bays. This deliberately lives
 * beside the dashboard owner: Light/Dark retain their existing free-zone
 * behavior, while a Chaos renderer is not even created when its full
 * workspace envelope is unavailable.
 */
function chaosPolicy(theme: CatTasksTheme, root: HTMLElement, motionEnabled: boolean): ChaosRenderPolicy | null {
    if (!isChaosTheme(theme) || !motionEnabled || document.hidden || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return null;
    if (root.dataset.cattasksPage === 'all-tasks' || window.innerWidth < 900 || window.innerHeight < 740) return null;
    if (root.querySelector('[data-capybara-compact="true"]')) return null;
    const workspace = root.querySelector<HTMLElement>('[data-cattasks-workspace-content]');
    if (!workspace) return null;
    const rootRect = root.getBoundingClientRect(), workspaceRect = workspace.getBoundingClientRect();
    if (!rootRect.width || !workspaceRect.width || workspaceRect.left < rootRect.left || workspaceRect.right > rootRect.right) return null;
    const width = window.innerWidth, leftGutter = workspaceRect.left - rootRect.left, rightGutter = rootRect.right - workspaceRect.right;
    const desiredPx = width < 1151 ? 48 : width < 1360 ? 60 : width < 1800 ? 68 : 88;
    const minPx = width < 1151 ? 48 : width < 1360 ? 48 : width < 1800 ? 64 : 48;
    // Keep complete measured paint, including translucent edge pixels, 16px
    // from workspace controls. The inert outer viewport edge may use 8px.
    const slotSize = (gutter: number) => Math.floor(Math.min(desiredPx, gutter - 24));
    const slot = (side: 'left' | 'right', silhouettePx: number) => side === 'left'
        ? {x: 8, y: Math.max(8, (window.innerHeight - silhouettePx) / 2), width: leftGutter - 24, height: silhouettePx + 4}
        : {x: workspaceRect.right - rootRect.left + 16, y: Math.max(8, (window.innerHeight - silhouettePx) / 2), width: rightGutter - 24, height: silhouettePx + 4};
    const overlapsProtected = (candidate: {x: number; y: number; width: number; height: number}) => protectedAmbientElements(root).some(element => {
        const rect = element.getBoundingClientRect();
        const protectedRect = {x: rect.left - rootRect.left - 16, y: rect.top - 16, width: rect.width + 32, height: rect.height + 32};
        return candidate.x < protectedRect.x + protectedRect.width && candidate.x + candidate.width > protectedRect.x && candidate.y < protectedRect.y + protectedRect.height && candidate.y + candidate.height > protectedRect.y;
    });
    if (width >= 2200 && (window.innerHeight < 900 || leftGutter < 280 || rightGutter < 280)) return null;
    const leftSize = slotSize(leftGutter);
    if (leftSize < minPx || overlapsProtected(slot('left', leftSize))) return null;
    const rightSize = slotSize(rightGutter);
    const pairSize = Math.min(leftSize, rightSize);
    const hasRight = width >= 1151 && rightSize >= minPx && !overlapsProtected(slot('right', pairSize));
    const silhouettePx = hasRight ? pairSize : leftSize;
    const actorIds = hasRight ? [...CHAOS_PAIRS[theme]] : [CHAOS_PAIRS[theme][0]];
    const slots = [slot('left', silhouettePx)];
    if (hasRight) slots.push(slot('right', silhouettePx));
    return {actorIds, silhouettePx, slots, movingActorId: width >= 1360 && width < 1800 ? CHAOS_PAIRS[theme][0] : undefined};
}

function sameChaosPolicy(left: ChaosRenderPolicy | null, right: ChaosRenderPolicy | null) {
    return left?.actorIds.join(',') === right?.actorIds.join(',')
        && left?.silhouettePx === right?.silhouettePx
        && left?.movingActorId === right?.movingActorId
        && left?.slots.map(slot => `${slot.x},${slot.y},${slot.width},${slot.height}`).join('|')
            === right?.slots.map(slot => `${slot.x},${slot.y},${slot.width},${slot.height}`).join('|');
}
const BEE_ATLAS = '/cattasks/ambient/bee-flight-atlas.webp';
const BEE_ATLAS_CROPS = {
    side: [24, 62, 211, 142], threeQuarter: [291, 61, 187, 144], front: [571, 55, 147, 155],
    wing: [37, 341, 192, 89], antenna: [343, 328, 100, 113], leg: [593, 324, 92, 114],
} as const;
const CATBEETLE_WING_ATLAS = '/cattasks/ambient/catbeetle-flight-v2-atlas.webp';
const CATBEETLE_ACTION_ATLAS = '/cattasks/ambient/catbeetle-actions-v3.webp';
const BUTTERFLY_ATLASES = [
    {url: '/cattasks/ambient/butterfly-copper-atlas.webp', kind: 'copper' as const, frames: {dorsal: [45, 10, 185, 251, 3, 154], ventral: [302, 10, 185, 252, 3, 153], side: [39, 320, 180, 107, 97, 73], front: [332, 319, 102, 131, 51, 82]}},
    {url: '/cattasks/ambient/butterfly-violet-atlas.webp', kind: 'violet' as const, frames: {dorsal: [44, 7, 192, 258, 3, 134], ventral: [303, 7, 191, 258, 3, 134], side: [44, 333, 184, 94, 102, 64], front: [342, 325, 87, 132, 43, 81]}},
] as const;
const BEE_SIZE = {halfWidth: 167, halfHeight: 160, preferredScale: .15};
const BEE_WING_ROOT_Y = -15;
const BEE_ANTENNA_ART_ANGLE = Math.atan2(-108, 94);
const CATBEETLE_FLIGHT_RIGHT = [16, 17, 18, 19] as const;
const CATBEETLE_TURN_RIGHT_TO_LEFT = [32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43] as const;
const CATBEETLE_TURN_LEFT_TO_RIGHT = [43, 42, 41, 40, 39, 38, 37, 36, 35, 34, 33, 32] as const;
const CATBEETLE_TIRED = [20, 21, 22, 23] as const;
const CATBEETLE_SETTLE = [24, 25, 26, 27] as const;
const CATBEETLE_SLEEP = [0, 1, 2, 3, 2, 1] as const;
const CATBEETLE_WAKE = [4, 5, 6, 7] as const;
const CATBEETLE_IDLE = [7, 8, 9, 10, 11, 7] as const;
const CATBEETLE_OPEN = [12, 13] as const;
const CATBEETLE_LIFT = [13, 14, 15, 16] as const;
const clamp01 = (value: number) => Math.max(0, Math.min(1, value));

function butterflyRadius(atlas: typeof BUTTERFLY_ATLASES[number]) {
    const distances = Object.values(atlas.frames).flatMap(frame => {
        const [,, width, height, pivotX, pivotY] = frame;
        return [[0, 0], [width, 0], [0, height], [width, height]].map(([x, y]) => Math.hypot(x - pivotX, y - pivotY));
    });
    // The affine wing projection is contractive, so the largest original
    // corner-to-pivot radius remains the safe route-fitting envelope.
    return Math.ceil(Math.max(...distances));
}

function disposeBeeArt(art: BeeArt | null) {
    if (!art) return;
    Object.values(art.frames).forEach(texture => texture.destroy(false));
    art.source.destroy(); art.bitmap.close();
}
function beeAtlasCropsFit(bitmap: ImageBitmap) {
    return Object.values(BEE_ATLAS_CROPS).every(([x, y, width, height]) => x >= 0 && y >= 0 && width > 0 && height > 0 && x + width <= bitmap.width && y + height <= bitmap.height);
}

async function loadBeeArt(pixi: Pixi, signal: AbortSignal): Promise<BeeArt | null> {
    let bitmap: ImageBitmap | null = null, source: ImageSource | null = null;
    const textures: Texture[] = [];
    try {
        const response = await fetch(BEE_ATLAS, {signal});
        if (!response.ok) return null;
        bitmap = await createImageBitmap(await response.blob());
        // Texture() accepts an out-of-bounds frame, so reject the decoded
        // atlas before creating or publishing any partial art.
        if (!beeAtlasCropsFit(bitmap)) { bitmap.close(); return null; }
        source = new pixi.ImageSource({resource: bitmap});
        const frame = (spec: readonly number[]) => {
            const texture = new pixi.Texture({source: source!, frame: new pixi.Rectangle(spec[0], spec[1], spec[2], spec[3])});
            textures.push(texture); return texture;
        };
        return {bitmap, source, frames: {
            side: frame(BEE_ATLAS_CROPS.side), threeQuarter: frame(BEE_ATLAS_CROPS.threeQuarter), front: frame(BEE_ATLAS_CROPS.front),
            wing: frame(BEE_ATLAS_CROPS.wing), antenna: frame(BEE_ATLAS_CROPS.antenna), leg: frame(BEE_ATLAS_CROPS.leg),
        }};
    } catch {
        textures.forEach(texture => texture.destroy(false));
        source?.destroy(); bitmap?.close();
        return null;
    }
}

function disposeButterflyArt(art: readonly ButterflyArt[]) {
    for (const butterfly of art) {
        Object.values(butterfly.frames).forEach(texture => texture.destroy(false));
        butterfly.source.destroy(); butterfly.bitmap.close();
    }
}

function disposeCatbeetleArt(art: CatbeetleArt | null) {
    if (!art) return;
    art.wing.destroy(false);
    art.source.destroy(); art.bitmap.close();
}

function disposeCatbeetleActionArt(art: CatbeetleActionArt | null) {
    if (!art) return;
    art.frames.forEach(texture => texture.destroy(false));
    art.source.destroy(); art.bitmap.close();
}

/** A single owned texture gives Dark a continuous falloff instead of ring bands. */
function createFireflyArt(pixi: Pixi): FireflyArt | null {
    let source: CanvasSource | null = null;
    try {
        const canvas = document.createElement('canvas');
        canvas.width = 48; canvas.height = 48;
        const context = canvas.getContext('2d');
        if (!context) return null;
        const gradient = context.createRadialGradient(24, 24, 0, 24, 24, 24);
        gradient.addColorStop(0, 'rgb(255 247 211 / 1)');
        gradient.addColorStop(.07, 'rgb(255 232 139 / .98)');
        gradient.addColorStop(.14, 'rgb(240 202 94 / .88)');
        gradient.addColorStop(.25, 'rgb(226 185 73 / .48)');
        gradient.addColorStop(.38, 'rgb(226 185 73 / .19)');
        gradient.addColorStop(.52, 'rgb(226 185 73 / .065)');
        gradient.addColorStop(.68, 'rgb(226 185 73 / .012)');
        gradient.addColorStop(1, 'rgb(226 185 73 / 0)');
        context.fillStyle = gradient; context.fillRect(0, 0, 48, 48);
        source = new pixi.CanvasSource({resource: canvas, label: 'cattasks-dark-firefly-halo'});
        return {source, texture: new pixi.Texture({source, label: 'cattasks-dark-firefly-halo'})};
    } catch {
        // Decorative paint must not take down the existing ambient renderer.
        source?.destroy();
        return null;
    }
}

function disposeFireflyArt(art: FireflyArt | null) {
    if (!art) return;
    art.texture.destroy(false); art.source.destroy();
}

async function decodeCatbeetleAtlas(url: string, signal: AbortSignal) {
    const response = await fetch(url, {signal});
    if (!response.ok || signal.aborted) return null;
    const blob = await response.blob();
    if (signal.aborted) return null;
    const bitmap = await createImageBitmap(blob);
    if (!signal.aborted) return bitmap;
    bitmap.close();
    return null;
}

async function loadCatbeetleArt(pixi: Pixi, signal: AbortSignal): Promise<CatbeetleArt | null> {
    let bitmap: ImageBitmap | null = null, source: ImageSource | null = null;
    const textures: Texture[] = [];
    try {
        bitmap = await decodeCatbeetleAtlas(CATBEETLE_WING_ATLAS, signal);
        if (!bitmap) return null;
        if (signal.aborted || bitmap.width !== 768 || bitmap.height !== 976) { bitmap.close(); return null; }
        source = new pixi.ImageSource({resource: bitmap});
        const frame = (x: number, y: number, width: number, height: number) => {
            const texture = new pixi.Texture({source: source!, frame: new pixi.Rectangle(x, y, width, height)});
            textures.push(texture); return texture;
        };
        return {bitmap, source, wing: frame(528, 320, 223, 118)};
    } catch {
        textures.forEach(texture => texture.destroy(false));
        source?.destroy(); bitmap?.close();
        return null;
    }
}

async function loadCatbeetleActionArt(pixi: Pixi, signal: AbortSignal): Promise<CatbeetleActionArt | null> {
    let bitmap: ImageBitmap | null = null, source: ImageSource | null = null;
    const textures: Texture[] = [];
    try {
        bitmap = await decodeCatbeetleAtlas(CATBEETLE_ACTION_ATLAS, signal);
        if (!bitmap) return null;
        if (signal.aborted || bitmap.width !== 2048 || bitmap.height !== 1392) { bitmap.close(); return null; }
        source = new pixi.ImageSource({resource: bitmap});
        for (let index = 0; index < 44; index += 1) {
            const x = index % 8 * 256, y = Math.floor(index / 8) * 232;
            textures.push(new pixi.Texture({source, frame: new pixi.Rectangle(x, y, 256, 232), label: `cattasks-light-catbeetle-v3-${index}`}));
        }
        return {bitmap, source, frames: textures};
    } catch {
        textures.forEach(texture => texture.destroy(false));
        source?.destroy(); bitmap?.close();
        return null;
    }
}

async function loadButterflyArt(pixi: Pixi, atlas: typeof BUTTERFLY_ATLASES[number], signal: AbortSignal): Promise<ButterflyArt | null> {
    let bitmap: ImageBitmap | null = null, source: ImageSource | null = null;
    const textures: Texture[] = [];
    try {
        const response = await fetch(atlas.url, {signal});
        if (!response.ok) return null;
        bitmap = await createImageBitmap(await response.blob());
        if (bitmap.width < 512 || bitmap.height < 512) { bitmap.close(); return null; }
        const frame = (spec: readonly number[]) => {
            if (spec[0] < 0 || spec[1] < 0 || spec[2] <= 0 || spec[3] <= 0 || spec[0] + spec[2] > bitmap!.width || spec[1] + spec[3] > bitmap!.height) throw new Error('Butterfly frame lies outside its atlas');
            const texture = new pixi.Texture({source: source!, frame: new pixi.Rectangle(spec[0], spec[1], spec[2], spec[3])});
            textures.push(texture); return texture;
        };
        source = new pixi.ImageSource({resource: bitmap});
        return {bitmap, source, kind: atlas.kind, frames: {dorsal: frame(atlas.frames.dorsal), ventral: frame(atlas.frames.ventral), side: frame(atlas.frames.side), front: frame(atlas.frames.front)}};
    } catch {
        textures.forEach(texture => texture.destroy(false));
        source?.destroy(); bitmap?.close();
        return null;
    }
}

function bee(pixi: Pixi, art: BeeArt): DrawnNode & BeeDisplay {
    const node = new pixi.Container();
    const rearWing = new pixi.Sprite({texture: art.frames.wing, anchor: {x: .035, y: .66}});
    const body = new pixi.Sprite({texture: art.frames.side, anchor: .5});
    const bodyNext = new pixi.Sprite({texture: art.frames.side, anchor: .5});
    const frontWing = new pixi.Sprite({texture: art.frames.wing, anchor: {x: .035, y: .66}});
    const farAntenna = new pixi.Sprite({texture: art.frames.antenna, anchor: {x: .06, y: .96}});
    const antenna = new pixi.Sprite({texture: art.frames.antenna, anchor: {x: .06, y: .96}});
    const leg = new pixi.Sprite({texture: art.frames.leg, anchor: {x: .65, y: .1}});
    rearWing.position.set(11, BEE_WING_ROOT_Y); rearWing.alpha = .42;
    body.position.set(0, 0);
    bodyNext.position.set(0, 0); bodyNext.alpha = 0;
    frontWing.position.set(11, BEE_WING_ROOT_Y); frontWing.alpha = .94;
    farAntenna.position.set(57, -21); farAntenna.alpha = .42;
    antenna.position.set(57, -21);
    leg.position.set(24, 30);
    // Wings stay below the body for the full cycle. The body therefore
    // occludes their roots during a turn instead of letting a foreshortened
    // wing read as a blade across the forehead; alpha/size retain the depth.
    node.addChild(rearWing, farAntenna, frontWing, body, bodyNext, antenna, leg);
    return {kind: 'bee', node, bee: {body, bodyNext, frontWing, rearWing, antenna, farAntenna, leg, frames: art.frames}, ...BEE_SIZE};
}

function butterfly(pixi: Pixi, art: ButterflyArt): DrawnNode & ButterflyDisplay {
    const node = new pixi.Container();
    const atlas = BUTTERFLY_ATLASES.find(candidate => candidate.kind === art.kind)!;
    const anchor = (frame: readonly number[]) => ({x: frame[4] / frame[2], y: frame[5] / frame[3]});
    // Both wing sprites are independently rooted at the measured atlas pivot.
    // The far wing starts underneath the body; the near wing is raised only
    // while its projected plane actually comes toward the camera.
    const wing = () => {
        const node = new pixi.Container();
        const dorsal = new pixi.Sprite({texture: art.frames.dorsal, anchor: anchor(atlas.frames.dorsal)});
        const ventral = new pixi.Sprite({texture: art.frames.ventral, anchor: anchor(atlas.frames.ventral)});
        node.addChild(dorsal, ventral);
        return {node, dorsal, ventral, matrix: new pixi.Matrix()};
    };
    const rearWing = wing(), frontWing = wing();
    const body = new pixi.Sprite({texture: art.frames.side, anchor: anchor(atlas.frames.side)});
    const bodyNext = new pixi.Sprite({texture: art.frames.front, anchor: anchor(atlas.frames.front)});
    rearWing.ventral.visible = false; frontWing.ventral.visible = false; bodyNext.alpha = 0;
    // Both physical sides and their face layers stay behind the torso. The
    // thorax can then conceal their common root through every turn.
    node.sortableChildren = true;
    body.zIndex = 2; bodyNext.zIndex = 2;
    node.addChild(rearWing.node, frontWing.node, body, bodyNext);
    // A rotation preserves the largest corner-to-pivot radius. This measured
    // radial bound covers every crop and both hinged wings, unlike a guessed
    // body-sized rectangle.
    const radius = butterflyRadius(atlas);
    return {kind: 'butterfly', node, butterfly: {body, bodyNext, frontWing, rearWing, kind: art.kind}, halfWidth: radius, halfHeight: radius, preferredScale: art.kind === 'copper' ? .16 : .13};
}

function catbeetle(pixi: Pixi, {flight, actions}: CatbeetleAtlases, route: CatbeetleRoute, geometry: AmbientGeometry): CatbeetleMotif {
    const node = new pixi.Container();
    // One visible authored torso only: cels use a short held dwell rather than
    // a second overlaid body, so no double animal appears during action swaps.
    const body = new pixi.Sprite({texture: actions.frames[16], anchor: .5});
    // The detached wing crop is rooted at its painted base (4, 71), so both
    // hinged wings remain behind the shell instead of sweeping through its face.
    const farWing = new pixi.Sprite({texture: flight.wing, anchor: {x: 4 / 223, y: 71 / 118}});
    const nearWing = new pixi.Sprite({texture: flight.wing, anchor: {x: 4 / 223, y: 71 / 118}});
    farWing.alpha = .42;
    // The membranes originate behind the shell. Keeping both below every
    // torso cell lets the body conceal their common hinge during a turn;
    // translucency can then read as a wing rather than as a veil over the eye.
    node.addChild(farWing, nearWing, body);
    node.scale.set(CATBEETLE_SCALE);
    return {
        kind: 'catbeetle', node, catbeetle: {body, frames: actions.frames, nearWing, farWing, nearWingMatrix: new pixi.Matrix(), farWingMatrix: new pixi.Matrix(), scale: CATBEETLE_SCALE},
        route, zone: {x: 8, y: 8, width: geometry.width - 16, height: geometry.height - 16},
        ...CATBEETLE_HALF_SIZE, phase: 0, originX: 0, originY: 0, pulsePeriod: 0,
    };
}

function insect(pixi: Pixi, species: LightSpecies): DrawnMotif {
    const node = new pixi.Container();
    const left = new pixi.Graphics(), right = new pixi.Graphics(), body = new pixi.Graphics();
    if (species === 'butterfly') {
        // Two lobes on each side keep the butterfly legible while its wings
        // beat: a single flat ellipse reads as a brush at compact sizes.
        left.ellipse(-7, -4, 7, 5).fill({color: 0xffc35b, alpha: .86}).ellipse(-7, 4, 6, 4).fill({color: 0xffe4ad, alpha: .82});
        right.ellipse(7, -4, 7, 5).fill({color: 0xffc35b, alpha: .86}).ellipse(7, 4, 6, 4).fill({color: 0xffe4ad, alpha: .82});
        body.roundRect(-2, -5, 4, 10, 2).fill({color: 0x5a4635}).circle(0, -7, 2).fill({color: 0x5a4635})
            .moveTo(-1, -8).lineTo(-4, -10).stroke({color: 0x5a4635, width: 1, alpha: .9})
            .moveTo(1, -8).lineTo(4, -10).stroke({color: 0x5a4635, width: 1, alpha: .9});
    } else if (species === 'bee') {
        // A separate head and banded abdomen prevent the old amber pill with
        // two dots from reading as a snout. The wings stay as independent
        // display objects so the existing fast wing beat still applies.
        left.ellipse(-2, -7, 7, 3).fill({color: 0xeaf4f5, alpha: .82}).stroke({color: 0x8db7a2, width: .7, alpha: .5});
        right.ellipse(5, -7, 7, 3).fill({color: 0xeaf4f5, alpha: .82}).stroke({color: 0x8db7a2, width: .7, alpha: .5});
        body.circle(-7, 0, 3).fill({color: 0x5a4635}).circle(-8, -1, .7).fill({color: 0x312820})
            .roundRect(-5, -4, 14, 8, 4).fill({color: 0xdc982c}).rect(-1, -4, 2, 8).fill({color: 0x5a4635}).rect(4, -4, 2, 8).fill({color: 0x5a4635})
            .circle(9, 0, 1.5).fill({color: 0xdc982c})
            .moveTo(-8, -2).lineTo(-10, -5).stroke({color: 0x5a4635, width: 1, alpha: .9})
            .moveTo(-6, -2).lineTo(-5, -5).stroke({color: 0x5a4635, width: 1, alpha: .9});
    }
    node.addChild(left, right, body);
    return {kind: 'fallback-insect', node, wings: [left, right], species, halfWidth: species === 'butterfly' ? 15 : 13, halfHeight: 11};
}
function darkMotif(pixi: Pixi, art: FireflyArt | null): DrawnMotif {
    const primary = 0xf1d96f, secondary = 0x98ce72;
    const node = new pixi.Container();
    if (art) {
        const halo = new pixi.Sprite({texture: art.texture, anchor: .5});
        const core = new pixi.Graphics().circle(0, 0, 2.45).fill({color: primary, alpha: .96}).circle(0, 0, 1.05).fill({color: 0xfff4cf, alpha: .98});
        node.addChild(halo, core);
        return {kind: 'firefly', node, firefly: {halo, core}, halfWidth: 24, halfHeight: 24};
    }
    const graphic = new pixi.Graphics().circle(0, 0, 14).fill({color: secondary, alpha: .025}).circle(0, 0, 9).fill({color: primary, alpha: .07}).circle(0, 0, 4).fill({color: primary, alpha: .92});
    node.addChild(graphic);
    return {kind: 'dark-dot', node, halfWidth: 14, halfHeight: 14};
}

function clampNode(entry: PlacedNode, x: number, y: number, angle = entry.node.rotation) {
    const cosine = Math.abs(Math.cos(angle)), sine = Math.abs(Math.sin(angle));
    const extentX = cosine * entry.halfWidth + sine * entry.halfHeight;
    const extentY = sine * entry.halfWidth + cosine * entry.halfHeight;
    const left = entry.zone.x + extentX, right = entry.zone.x + entry.zone.width - extentX;
    const top = entry.zone.y + extentY, bottom = entry.zone.y + entry.zone.height - extentY;
    entry.node.x = left <= right ? Math.max(left, Math.min(right, x)) : entry.zone.x + entry.zone.width / 2;
    entry.node.y = top <= bottom ? Math.max(top, Math.min(bottom, y)) : entry.zone.y + entry.zone.height / 2;
}
function actorRouteSamples(entry: Motif): AmbientRouteSamples[] {
    if (entry.kind === 'bee') {
        const extent = bankedExtents(entry.halfWidth, entry.halfHeight);
        return [{points: beeRouteSamples(entry.route), extent: {x: extent.x, y: extent.y + entry.route.sway}}];
    }
    if (entry.kind !== 'butterfly') return [];
    // The constrained fallback retains its 14-second collision horizon.
    const points = entry.visibleSamples ?? Array.from({length: 80}, (_, sample) => entry.route.pointAt(sample / 80 * 14));
    return [{points, extent: {x: entry.halfWidth, y: entry.halfHeight}}];
}

function placeMotif(drawn: DrawnMotif, zone: AmbientRect, geometry: AmbientGeometry, index: number, broadRoute: ButterflyRoute | null, retainedBee: BeeMotif | undefined, workspaceLayoutPending: boolean): Motif | null {
    if (drawn.kind === 'bee') {
        // Leave room for rounding when the scaled banked envelope exactly fits a bay.
        const inset = 1e-6;
        zone = {x: zone.x + inset, y: zone.y + inset, width: zone.width - 2 * inset, height: zone.height - 2 * inset};
    }
    const rotating = drawn.kind === 'bee' || (drawn.kind === 'fallback-insect' && drawn.species === 'bee');
    const extent = rotating ? bankedExtents(drawn.halfWidth, drawn.halfHeight) : {x: drawn.halfWidth, y: drawn.halfHeight};
    const scale = Math.min(drawn.preferredScale ?? 1, zone.width / (extent.x * 2), zone.height / (extent.y * 2));
    drawn.node.scale.set(scale);
    const placed: PlacedNode = {
        node: drawn.node, zone, phase: index * 1.37, halfWidth: drawn.halfWidth * scale, halfHeight: drawn.halfHeight * scale,
        originX: 0, originY: 0, pulsePeriod: 4 + index % 4,
    };
    if (drawn.kind !== 'bee' || !retainedBee) {
        const availableX = Math.max(0, zone.width - placed.halfWidth * 2);
        const availableY = Math.max(0, zone.height - placed.halfHeight * 2);
        const initialX = drawn.kind === 'bee' ? zone.x + zone.width / 2 : zone.x + placed.halfWidth + availableX * ((index * .61803398875) % 1);
        const initialY = zone.y + placed.halfHeight + availableY * (drawn.kind === 'bee' ? .5 : (index * .38196601125) % 1);
        clampNode(placed, initialX, initialY);
    }
    placed.originX = drawn.node.x; placed.originY = drawn.node.y;
    if (drawn.kind === 'bee') {
        const route = createBeeRoute(geometry, zone, placed);
        if (!route) return null;
        const previousWidth = retainedBee?.routePage === geometry.page ? retainedBee.routeWidth : undefined;
        const routeWidth = workspaceLayoutPending ? previousWidth : geometry.width;
        return {
            ...placed, kind: 'bee', bee: drawn.bee, route, routePage: geometry.page, routeWidth,
            velocity: retainedBee?.velocity, epoch: retainedBee?.epoch, transition: retainedBee?.transition,
        };
    }
    if (drawn.kind === 'butterfly') {
        const route = broadRoute ?? createFallbackButterflyRoute({x: placed.originX, y: placed.originY}, zone, drawn.butterfly.kind, placed.phase);
        // An under-panel passage is masked, so only mutually visible actors can collide.
        const visibleSamples = broadRoute ? Array.from({length: 96}, (_, sample) => broadRoute.pointAt(sample / 96 * broadRoute.cycleDuration))
            .filter(point => geometry.butterfly.visibleRects.some(rect => point.x + placed.halfWidth > rect.x && point.x - placed.halfWidth < rect.x + rect.width && point.y + placed.halfHeight > rect.y && point.y - placed.halfHeight < rect.y + rect.height)) : undefined;
        return {...placed, kind: 'butterfly', butterfly: drawn.butterfly, route, visibleSamples};
    }
    return {...drawn, ...placed};
}

function handOffBee(entry: BeeMotif, previous: BeeMotif, geometry: AmbientGeometry, elapsed: number, catRoute?: CatbeetleRoute) {
    const clearsNeighbor = (bridge: BeeBridge) => !catRoute || catbeetleClearsActors(catRoute, [{
        points: beeBridgeSamples(bridge),
        extent: bankedExtents(entry.halfWidth, entry.halfHeight),
    }]);
    const {transition, bee, node} = entry;
    const samePage = previous.routePage === entry.routePage;
    if (samePage && sameBeeRoute(previous.route, entry.route) && (!transition || (beeBridgeFits(transition, entry, geometry) && clearsNeighbor(transition)))) return true;
    const width = previous.routeWidth;
    const previousWidth = samePage && width !== undefined && width > 0 && geometry.width > 0 && width !== geometry.width ? width : undefined;
    const bridge = createBeeBridge(entry.route, entry, geometry, {
        from: {x: node.x, y: node.y}, velocity: entry.velocity ?? {x: 0, y: 0}, facing: bee.body.scale.x, previousWidth, previousBridge: transition,
    }, clearsNeighbor);
    if (!bridge) return false;
    entry.transition = {
        ...bridge, startedAt: elapsed,
        bodyTexture: bee.body.texture, bodyNextTexture: bee.bodyNext.texture, bodyAlpha: bee.body.alpha, bodyNextAlpha: bee.bodyNext.alpha,
        frontWing: [bee.frontWing.scale.x, bee.frontWing.scale.y, bee.frontWing.rotation], rearWing: [bee.rearWing.scale.x, bee.rearWing.scale.y, bee.rearWing.rotation],
    };
    return true;
}

function fitBeeBesideCatbeetle(entry: BeeMotif, route: CatbeetleRoute, geometry: AmbientGeometry, retainedBee?: BeeMotif) {
    if (catbeetleClearsActors(route, actorRouteSamples(entry))) return true;
    const fallback = createBeeRoute(geometry, entry.zone, entry, 'sprout-loop');
    if (!fallback) return false;
    if (retainedBee && (retainedBee.routePage !== entry.routePage || !sameBeeRoute(retainedBee.route, fallback))) entry.transition = undefined;
    entry.route = fallback;
    return catbeetleClearsActors(route, actorRouteSamples(entry));
}

function populate(pixi: Pixi, scene: Container, geometry: AmbientGeometry, theme: CatTasksTheme, art: AmbientArt, capybaraCompact: boolean, previous: readonly Motif[], beeFrame: BeeFrame): AmbientPopulation {
    const retainedBee = theme === 'light'
        ? previous.find((entry): entry is BeeMotif => entry.kind === 'bee' && entry.node.parent === scene)
        : undefined;
    if (retainedBee) scene.removeChild(retainedBee.node);
    scene.removeChildren().forEach(child => child.destroy({children: true, context: true}));

    // Chaos figures live alone in the separately bounded CreatureMotion layer.
    const zones = geometry.safeZones.filter(zone => zone.width >= 12 && zone.height >= 12);
    if (isChaosTheme(theme) || !zones.length) {
        retainedBee?.node.destroy({children: true});
        return {motifs: [], catbeetleEligible: false};
    }
    const narrow = geometry.width < 600;
    const light = theme === 'light';
    const count = light ? (narrow ? 2 : 4) : (narrow ? 5 : 9);
    const corridor = light && (art.bee || art.butterflies.length) ? topBeeCorridor(geometry) : undefined;
    const fittingBeeZones = light && art.bee ? zones.filter(zone => zone.width >= 32 && zone.height >= 26) : [];
    const beeZone = (narrow ? corridor : undefined) ?? fittingBeeZones.find(zone => zone.y + zone.height <= geometry.height * .52) ?? fittingBeeZones[0] ?? corridor;
    const butterflyZones = light && art.butterflies.length
        ? zones.filter(zone => zone.y + zone.height <= geometry.height * .48 && zone.width >= 42 && zone.height >= 48)
        : [];
    const entries: Motif[] = [];
    let retainedBeeUsed = false;
    let butterflyLayer: Container | undefined;
    const appendButterflyLayer = () => {
        const layer = new pixi.Container();
        const mask = new pixi.Graphics();
        for (const zone of geometry.butterfly.visibleRects) mask.rect(zone.x, zone.y, zone.width, zone.height).fill({color: 0xffffff});
        layer.mask = mask;
        scene.addChild(layer, mask);
        return layer;
    };
    for (let index = 0; index < Math.min(count, zones.length * 2); index++) {
        // Preserve source indices for phase and zones, including empty light slots.
        if (light && (index % 3 === 2 || (capybaraCompact && index === 3))) continue;
        let zone = zones[index % zones.length];
        let broadRoute: ButterflyRoute | null = null;
        let drawn: DrawnMotif;
        if (!light) drawn = darkMotif(pixi, art.firefly);
        else if (index % 3 === 1) {
            // Unavailable art uses the legacy vector bee. Ready art requires a safe full route.
            if (!art.bee) {
                zone = beeZone ?? zone;
                drawn = insect(pixi, 'bee');
            }
            else {
                if (!beeZone) continue;
                zone = beeZone;
                drawn = retainedBee ? {kind: 'bee', node: retainedBee.node, bee: retainedBee.bee, ...BEE_SIZE} : bee(pixi, art.bee);
                retainedBeeUsed = Boolean(retainedBee);
            }
        } else if (art.butterflies.length) {
            drawn = butterfly(pixi, art.butterflies[index % art.butterflies.length]);
            const scale = drawn.preferredScale ?? 1;
            if (!capybaraCompact) broadRoute = createBroadButterflyRoute(geometry, {x: drawn.halfWidth * scale, y: drawn.halfHeight * scale}, Math.floor(index / 3));
            if (broadRoute) zone = geometry.butterfly.viewport;
            else {
                const candidate = capybaraCompact ? corridor : butterflyZones[Math.floor(index / 3) % butterflyZones.length];
                const bay = fitButterflyBay(candidate ?? zone, geometry.butterfly);
                if (!bay) { drawn.node.destroy({children: true}); continue; }
                zone = bay;
            }
        } else drawn = insect(pixi, 'butterfly');
        const placed = placeMotif(drawn, zone, geometry, index, broadRoute, retainedBee, beeFrame.workspaceLayoutPending);
        if (!placed) { drawn.node.destroy({children: true}); continue; }
        // One disjoint mask belongs only to the broad butterfly layer.
        const parent = broadRoute ? (butterflyLayer ??= appendButterflyLayer()) : scene;
        parent.addChild(placed.node);
        entries.push(placed);
    }
    if (!retainedBeeUsed) retainedBee?.node.destroy({children: true});

    // Task neighbors decide shelf eligibility; the catalogue shelf takes priority over a new yarn contact.
    const catalogue = geometry.page === 'all-tasks';
    const shelfRoute = light && !capybaraCompact ? createCatbeetleRoute(geometry) : null;
    const eligible = shelfRoute && (catalogue || catbeetleClearsActors(shelfRoute, entries.flatMap(actorRouteSamples))) ? shelfRoute : null;
    const route = art.catbeetle ? eligible : null;
    const motifs = entries.filter(entry => {
        if (entry.kind !== 'bee') return true;
        const fitsShelf = !route || !catalogue || fitBeeBesideCatbeetle(entry, route, geometry, retainedBee);
        if (fitsShelf && (!retainedBee || handOffBee(entry, retainedBee, geometry, beeFrame.elapsed, route ?? undefined))) return true;
        entry.node.parent?.removeChild(entry.node);
        entry.node.destroy({children: true});
        return false;
    });
    if (route && art.catbeetle) {
        const entry = catbeetle(pixi, art.catbeetle, route, geometry);
        updateCatbeetle(entry, 0);
        scene.addChild(entry.node);
        motifs.push(entry);
    }
    return {motifs, catbeetleEligible: Boolean(eligible)};
}

function catbeetleWingPhase(time: number) {
    // Integrate, rather than multiply time by a branch-specific rate.  The
    // phase and its rate remain continuous through fatigue, wake, take-off,
    // and the next loop.  Twenty-three complete beats keep the cycle seam
    // invisible while leaving the flight less frantic than the previous 10.5.
    const flightRate = 8, tiredRate = 4, wakeRate = (23 * Math.PI * 2 - 14 * flightRate - 4 * tiredRate) / 2;
    const integratedSmoothstep = (progress: number) => progress ** 3 - progress ** 4 / 2;
    const easeRate = (start: number, end: number, duration: number, progress: number) => start * progress + (end - start) * duration * integratedSmoothstep(progress / duration);
    const fatigueEnd = flightRate * 9.5 + easeRate(flightRate, tiredRate, 6.5, 6.5);
    const wakeEnd = fatigueEnd + easeRate(tiredRate, wakeRate, 1.5, 1.5);
    if (time < 9.5) return time * flightRate;
    if (time < 16) return flightRate * 9.5 + easeRate(flightRate, tiredRate, 6.5, time - 9.5);
    if (time < 22) return fatigueEnd;
    if (time < 23.5) return fatigueEnd + easeRate(tiredRate, wakeRate, 1.5, time - 22);
    return wakeEnd + easeRate(wakeRate, flightRate, 2.5, time - 23.5);
}

function projectCatbeetleWing(wing: Sprite, matrix: Matrix, side: -1 | 1, signedYaw: number, beat: number, energy: number, nearAlpha: number, farAlpha: number, opening = 1) {
    const profile = clamp01(Math.abs(signedYaw));
    const heading = signedYaw < 0 ? -1 : 1;
    // U points from the painted hinge to the wing tip; V is the short wing
    // chord. The two vectors share the body yaw rather than independently
    // mirroring screen sprites. At a frontal pose U opens beside the thorax;
    // at profile it sweeps behind the shell. Its vertical component stays
    // nonzero across the handoff, so the wing never collapses into a flat,
    // flipped transparent strip.
    const frontSpan = .39, profileSpan = .44;
    // Keep the projected tip rising even at the beat's upper extreme. That
    // avoids the former zero-U/zero-V instant that made a membrane look like
    // a flat transparent film half way through a turn.
    const flap = beat * (.065 + energy * .035);
    const openingSpan = .12 + .88 * opening;
    const a = ((1 - profile) * side * frontSpan - profile * heading * profileSpan) * openingSpan;
    const b = (-(.12 + profile * .14) + flap) * openingSpan;
    const spanLength = Math.hypot(a, b);
    const chordScale = ((.68 - profile * .08 + beat * .018 * energy) * openingSpan) / spanLength;
    // The chord is perpendicular to U with an identity-specific handedness.
    // Its determinant is therefore `side * spanLength * chord`, never a
    // zero-crossing reflection while the catbeetle turns through front view.
    const c = -side * b * chordScale;
    const d = side * a * chordScale;
    // The measured source pivot is (4, 71). These roots stay within ±18px of
    // the centered shell and converge behind it in profile, keeping the full
    // translucent pair attached without a tip crossing the face.
    const rootX = (1 - profile) * side * 16 - profile * heading * 15;
    const rootY = -10 + side * 2 + profile * 2;
    const depth = side * heading * profile;
    wing.setFromMatrix(matrix.set(a, b, c, d, rootX, rootY));
    // Identity never swaps: yaw merely adjusts each physical wing's visible
    // depth. The equal frontal value makes the crossover continuous.
    wing.alpha = farAlpha + (nearAlpha - farAlpha) * (1 + depth) / 2;
}

function setCatbeetleAction(cat: CatbeetleView, frames: readonly number[], progress: number, loop = false) {
    const position = loop ? ((progress % 1 + 1) % 1) * frames.length : clamp01(progress) * frames.length;
    // Each cel is held for its authored dwell. The body is never crossfaded,
    // mirrored, or transformed into a second torso.
    cat.body.texture = cat.frames[frames[Math.min(frames.length - 1, Math.floor(position))]];
}

function updateCatbeetle(entry: CatbeetleMotif, elapsed: number) {
    const {catbeetle: cat, route} = entry;
    const {time, point, tiredness, sleeping} = sampleCatbeetleRoute(route, elapsed);
    const ahead = sampleCatbeetleRoute(route, elapsed + .06), behind = sampleCatbeetleRoute(route, elapsed - .06);
    const vy = (ahead.point.y - behind.point.y) / .12;
    const phase = catbeetleWingPhase(time), wingBeat = Math.sin(phase);
    let wingYaw = 1, wingEnergy = 1, nearAlpha = .9, farAlpha = .38, wingOpening = 1;
    if (time < 9.5) {
        const routeProgress = catbeetleFlightProgress(time / 9.5);
        if (routeProgress < .17 || routeProgress >= .83) {
            setCatbeetleAction(cat, CATBEETLE_FLIGHT_RIGHT, time * .75, true);
        } else if (routeProgress < .33) {
            const turn = (routeProgress - .17) / .16;
            setCatbeetleAction(cat, CATBEETLE_TURN_RIGHT_TO_LEFT, turn); wingYaw = 1 - turn * 2;
        } else if (routeProgress < .67) {
            setCatbeetleAction(cat, CATBEETLE_TURN_RIGHT_TO_LEFT, 1); wingYaw = -1;
        } else if (routeProgress < .83) {
            const turn = (routeProgress - .67) / .16;
            setCatbeetleAction(cat, CATBEETLE_TURN_LEFT_TO_RIGHT, turn); wingYaw = -1 + turn * 2;
        }
        entry.node.rotation = Math.max(-.08, Math.min(.08, vy * .45));
    } else if (time < 13.5) {
        setCatbeetleAction(cat, CATBEETLE_TIRED, (time - 9.5) / 4);
        wingEnergy = 1 - tiredness * .45; nearAlpha = .9 - tiredness * .08; farAlpha = .38 - tiredness * .04;
        entry.node.rotation = -.025 + Math.sin(time * 2.1) * .018;
    } else if (time < 16) {
        const settling = smoothstep((time - 13.5) / 2.5);
        setCatbeetleAction(cat, CATBEETLE_SETTLE, (time - 13.5) / 2.5);
        wingYaw = 1; wingEnergy = .25 * (1 - settling); nearAlpha = .25 * (1 - settling); farAlpha = .1 * (1 - settling); entry.node.rotation = 0;
    } else if (sleeping) {
        // A short authored breath remains visible while the planted sole holds
        // the shelf contact; wings are intentionally folded behind the shell.
        setCatbeetleAction(cat, CATBEETLE_SLEEP, (time - 16) / 1.8, true);
        wingYaw = 1; wingEnergy = 0; nearAlpha = 0; farAlpha = 0; entry.node.rotation = 0;
    } else if (time < 22.5) {
        setCatbeetleAction(cat, CATBEETLE_WAKE, (time - 22) / .5);
        wingYaw = 1; wingEnergy = 0; nearAlpha = 0; farAlpha = 0; entry.node.rotation = 0;
    } else if (time < 23) {
        setCatbeetleAction(cat, CATBEETLE_IDLE, (time - 22.5) / .6, true);
        wingYaw = 1; wingEnergy = 0; nearAlpha = 0; farAlpha = 0; entry.node.rotation = 0;
    } else if (time < 23.5) {
        const open = smoothstep((time - 23) / .5);
        setCatbeetleAction(cat, CATBEETLE_OPEN, (time - 23) / .5);
        wingYaw = 1; wingEnergy = open; wingOpening = open; nearAlpha = .58 * open; farAlpha = .25 * open; entry.node.rotation = 0;
    } else {
        const lift = (time - 23.5) / .7;
        setCatbeetleAction(cat, lift < 1 ? CATBEETLE_LIFT : CATBEETLE_FLIGHT_RIGHT, lift < 1 ? lift : (time - 24.2) * .75, lift >= 1);
        const rise = smoothstep(clamp01(lift)); wingEnergy = 1; nearAlpha = .58 + (.9 - .58) * rise; farAlpha = .25 + (.38 - .25) * rise;
        entry.node.rotation = Math.max(-.08, Math.min(.08, vy * .45));
    }
    projectCatbeetleWing(cat.nearWing, cat.nearWingMatrix, 1, wingYaw, wingBeat, wingEnergy, nearAlpha, farAlpha, wingOpening);
    projectCatbeetleWing(cat.farWing, cat.farWingMatrix, -1, wingYaw, wingBeat, wingEnergy, nearAlpha, farAlpha, wingOpening);
    entry.node.position.set(point.x, point.y);
}

function updateButterfly(entry: ButterflyMotif, elapsed: number) {
    const {butterfly, route} = entry;
    // The copper butterfly makes a broad, unhurried glide. The smaller violet
    // one works through shorter, less regular arcs, so they never read as a
    // duplicated particle emitter.
    const cadence = butterfly.kind === 'copper' ? .42 : .7;
    const point = route.pointAt(elapsed), sampleSeconds = .035, ahead = route.pointAt(elapsed + sampleSeconds);
    // Route deltas are sampled in seconds; normalize them before comparing
    // against a px/s yaw floor so a normal glide can reach a real profile.
    const vx = (ahead.x - point.x) / sampleSeconds, vy = (ahead.y - point.y) / sampleSeconds;
    // A zero horizontal component reads as a front-facing hover. As the
    // route moves sideways the profile comes forward, without rotating the
    // whole animal through 180 degrees.
    const yaw = Math.atan2(vx, Math.max(8, Math.abs(vy) * 1.5));
    const frontness = 1 - Math.abs(Math.sin(yaw));
    const flapRate = butterfly.kind === 'copper' ? 7.4 : 9.1;
    // A butterfly's left and right sides beat together. Each atlas crop
    // already contains an overlapped fore/hind pair, so a phase offset here
    // would make it read as disconnected wings rather than one butterfly.
    const flap = .18 + ((Math.sin(elapsed * flapRate + entry.phase) + 1) * .5) * .80;
    const bodyFront = Math.pow(frontness, 1.25);
    butterfly.body.alpha = 1 - bodyFront;
    butterfly.bodyNext.alpha = bodyFront;
    // Only the disconnected profile changes handedness. The frontal body is
    // never mirrored, so its face remains stable while a leftward flight
    // changes into the matching profile.
    butterfly.body.scale.x = vx < 0 ? -1 : 1;
    butterfly.bodyNext.scale.x = 1;
    // Project the two physical wing planes from the same body yaw and hinge
    // angle. Atlas U points outward from the thorax and V points toward the
    // tail. This avoids rotating mirrored screen sprites through each other.
    const elevation = .62, span = Math.cos(flap);
    const projectWing = (wing: ButterflyWing, side: number) => {
        const a = side * Math.cos(yaw) * span;
        const b = side * Math.sin(yaw) * Math.sin(elevation) * span - Math.cos(elevation) * Math.sin(flap);
        const c = -Math.sin(yaw), d = Math.sin(elevation) * Math.cos(yaw);
        const matrix = wing.matrix.set(a, b, c, d, 0, 0);
        // Exactly one authored face is visible at a time. The determinant
        // supplies its physical handedness; at its zero-area edge-on crossing
        // the selected face changes while neither painted wing is faded.
        const ventral = side * (a * d - b * c) < 0;
        // The nearer physical side still changes with yaw; only its stacking
        // order changes, never the authored pigment opacity.
        const depth = -side * Math.sin(yaw);
        wing.node.zIndex = depth >= 0 ? 1 : 0;
        wing.dorsal.visible = !ventral; wing.ventral.visible = ventral;
        (ventral ? wing.ventral : wing.dorsal).setFromMatrix(matrix);
    };
    projectWing(butterfly.rearWing, -1);
    projectWing(butterfly.frontWing, 1);
    const bank = Math.max(-LIGHT_INSECT_MAX_ROTATION, Math.min(LIGHT_INSECT_MAX_ROTATION, vy * .0025 + Math.sin(elapsed * cadence * 1.7 + entry.phase) * .035));
    entry.node.rotation = bank;
    // The measured circular radius already contains every banked wing corner.
    clampNode(entry, point.x, point.y, 0);
}

function updateBee(entry: BeeMotif, elapsed: number, motionActive: boolean) {
    const {bee, route, transition} = entry;
    // Paint the destination pose throughout a handoff so the epoch resumes on that frame.
    const {point, velocity, landing, moving, progress, swayWave, incoming, outgoing, turn, leavingPerch, approachingPerch} =
        sampleBeeRoute(route, elapsed, entry.phase, entry.epoch ?? 0, transition?.targetOffset);
    const travelPose = moving ? Math.sin(progress * Math.PI) : 0;
    // Settle over the last part of an arrival and unfold during takeoff so
    // the quiet perched pose does not snap into the faster flight cycle.
    // A reversing perch yaw opens the wings to .28 before takeoff. Begin the
    // moving blend at that same weight, so launch stays visually continuous.
    const takeoffRest = leavingPerch && incoming !== outgoing ? .28 : 1;
    const departureRest = moving && leavingPerch ? takeoffRest * (1 - smoothstep(clamp01(progress / .18))) : 0;
    const arrivalRest = moving && approachingPerch ? smoothstep(clamp01((progress - .82) / .18)) : 0;
    const restMix = landing ? 1 - turn * .72 : Math.max(departureRest, arrivalRest);
    const heading = moving ? outgoing : incoming + (outgoing - incoming) * turn;
    const direction = moving ? outgoing : turn ? (turn < .5 ? incoming : outgoing) : incoming;
    const bank = moving ? outgoing * (.025 + Math.sin(progress * Math.PI) * .045) + swayWave * .032 : heading * (.035 - turn * .025);
    const turnProgress = turn;
    if (!turn) { bee.body.texture = bee.frames.side; bee.body.alpha = 1; bee.bodyNext.alpha = 0; }
    const flightBeat = Math.sin(elapsed * 28 + entry.phase);
    const settledBeat = Math.sin(elapsed * 2.4 + entry.phase);
    const flightWingScale = .62 + (flightBeat + 1) * .24;
    const settledWingScale = .48 + (settledBeat + 1) * .025;
    const wingScale = flightWingScale + (settledWingScale - flightWingScale) * restMix;
    // Keep the physical pair intact as the bee yaws. A positive sprite scale
    // and rotation around its left-hand atlas root keeps the wing visible at
    // front view; changing x scale would collapse it and then swap sides.
    const frontness = turn ? Math.sin(turnProgress * Math.PI) : 0;
    const wingCenter = -Math.PI / 2 - .85 * heading;
    const wingFan = .12 + .75 * frontness;
    // At front view, spread the roots beyond the face instead of stacking the
    // two full-width sprites over it. The profiles still share one thorax
    // attachment, so their backwards/upwards silhouette is unchanged.
    const rearRootX = 11 * heading - 32 * frontness;
    const frontRootX = 11 * heading + 32 * frontness;
    const wingRootY = BEE_WING_ROOT_Y + frontness * 5;
    bee.rearWing.position.set(rearRootX, wingRootY);
    bee.frontWing.position.set(frontRootX, wingRootY);
    // A yawed wing is visibly shorter before it becomes near-vertical. Keep
    // a positive projection, but reduce it smoothly so three-quarter poses
    // remain a fan behind the head rather than a tall foreground blade.
    const wingForeshorten = 1 - .38 * Math.pow(frontness, 1.4);
    const rearFlightScale = (.54 + (1 - flightBeat) * .14) * (1 - .15 * frontness);
    const rearSettledScale = (.54 + (1 - settledBeat) * .025) * (1 - .15 * frontness);
    bee.rearWing.scale.set(.5 * (1 - .34 * Math.pow(frontness, 1.4)), rearFlightScale + (rearSettledScale - rearFlightScale) * restMix);
    bee.frontWing.scale.set(.58 * wingForeshorten, wingScale * (1 - .24 * frontness));
    const wingBeat = flightBeat * .08 + (settledBeat * .018 - flightBeat * .08) * restMix;
    bee.rearWing.rotation = wingCenter - wingFan - wingBeat;
    bee.frontWing.rotation = wingCenter + wingFan + wingBeat;
    // The atlas antenna points up-right from its base. Aim that intrinsic
    // vector forward for a profile and fan the pair apart for the front view.
    const antennaForward = -Math.PI / 2 + .92 * heading;
    const flightAntennaWave = Math.sin(elapsed * 7 + entry.phase) * .06;
    const settledAntennaWave = Math.sin(elapsed * 2.6 + entry.phase) * .022;
    const antennaWave = flightAntennaWave + (settledAntennaWave - flightAntennaWave) * restMix;
    const antennaY = -21 - frontness * 7;
    bee.farAntenna.position.set(57 * heading - 10 * frontness, antennaY);
    bee.antenna.position.set(57 * heading + 10 * frontness, antennaY);
    const farFlightScale = Math.sin(elapsed * 5 + entry.phase + .7) * .05;
    const farSettledScale = Math.sin(elapsed * 2.3 + entry.phase + .7) * .018;
    const nearFlightScale = Math.sin(elapsed * 5 + entry.phase) * .05;
    const nearSettledScale = Math.sin(elapsed * 2.3 + entry.phase) * .018;
    bee.farAntenna.scale.set(.45, .43 * (1 + farFlightScale + (farSettledScale - farFlightScale) * restMix));
    bee.antenna.scale.set(.48, .46 * (1 + nearFlightScale + (nearSettledScale - nearFlightScale) * restMix));
    bee.farAntenna.rotation = antennaForward - .55 * frontness - BEE_ANTENNA_ART_ANGLE - antennaWave;
    bee.antenna.rotation = antennaForward + .55 * frontness - BEE_ANTENNA_ART_ANGLE + antennaWave;
    bee.body.scale.set(direction, 1); bee.bodyNext.scale.set(direction, 1);
    // Travel tucks legs through one smooth envelope, so no boolean pose
    // snaps are visible at hover/travel/turn boundaries.
    bee.leg.scale.set(direction * .52, .55 * (.98 - travelPose * .2));
    const flightLegWave = Math.sin(elapsed * 5 + entry.phase) * .05;
    const settledLegWave = Math.sin(elapsed * 2.5 + entry.phase) * .018;
    bee.leg.rotation = direction * (.04 - travelPose * .16) + flightLegWave + (settledLegWave - flightLegWave) * restMix;
    if (turn) {
        const nearFront = 1 - Math.abs(turnProgress - .5) * 2;
        const frames = [bee.frames.side, bee.frames.threeQuarter, bee.frames.front, bee.frames.threeQuarter, bee.frames.side];
        const pose = Math.min(3.999, turnProgress * 4), poseIndex = Math.floor(pose), blend = pose - poseIndex;
        bee.body.texture = frames[poseIndex]; bee.bodyNext.texture = frames[poseIndex + 1];
        const poseDirection = (index: number) => index <= 1 ? incoming : index === 2 ? 1 : outgoing;
        bee.body.scale.x = poseDirection(poseIndex); bee.bodyNext.scale.x = poseDirection(poseIndex + 1);
        bee.body.alpha = 1 - blend; bee.bodyNext.alpha = blend;
        bee.leg.position.set(24 - nearFront * 13, 30 - nearFront * 6);
    } else {
        bee.leg.position.set(24, 30);
    }
    entry.node.rotation = bank;
    entry.node.position.set(point.x, point.y);
    entry.velocity = velocity;
    if (transition) {
        // The clock stops while paused, so a hidden bridge settles at its safe re-entry stop in the frozen frame.
        const progress = transition.hidden && !motionActive ? 1 : clamp01((elapsed - transition.startedAt) / transition.duration);
        if (progress < 1) {
            const bridged = cubicPoint(transition.from, transition.controlA, transition.controlB, transition.to, progress);
            const derivative = cubicDerivative(transition.from, transition.controlA, transition.controlB, transition.to, progress);
            entry.node.position.set(bridged.x, bridged.y);
            if (Math.abs(derivative.x) + Math.abs(derivative.y) > .01) {
                entry.node.rotation = Math.max(-LIGHT_INSECT_MAX_ROTATION, Math.min(LIGHT_INSECT_MAX_ROTATION, derivative.y * .0025));
            }
            // Preserve the outgoing atlas pose at the handoff, then blend its
            // existing flap into the destination's settling pose instead of
            // replacing body/wing cells on the first bridge frame.
            bee.body.texture = transition.bodyTexture; bee.bodyNext.texture = transition.bodyNextTexture;
            bee.body.alpha = transition.bodyAlpha * (1 - progress) + bee.body.alpha * progress;
            bee.bodyNext.alpha = transition.bodyNextAlpha * (1 - progress) + bee.bodyNext.alpha * progress;
            if (transition.startDirection !== transition.endDirection) {
                const yaw = smoothstep(progress), frames = [bee.frames.side, bee.frames.threeQuarter, bee.frames.front, bee.frames.threeQuarter, bee.frames.side];
                const pose = Math.min(3.999, yaw * 4), poseIndex = Math.floor(pose), blend = pose - poseIndex;
                bee.body.texture = frames[poseIndex]; bee.bodyNext.texture = frames[poseIndex + 1];
                const direction = (index: number) => index <= 1 ? transition.startDirection : index === 2 ? 1 : transition.endDirection;
                bee.body.scale.x = direction(poseIndex); bee.bodyNext.scale.x = direction(poseIndex + 1);
                bee.body.alpha = 1 - blend; bee.bodyNext.alpha = blend;
            } else {
                bee.body.scale.x = transition.startDirection; bee.bodyNext.scale.x = transition.startDirection;
            }
            bee.frontWing.scale.set(transition.frontWing[0] * (1 - progress) + bee.frontWing.scale.x * progress, transition.frontWing[1] * (1 - progress) + bee.frontWing.scale.y * progress);
            bee.rearWing.scale.set(transition.rearWing[0] * (1 - progress) + bee.rearWing.scale.x * progress, transition.rearWing[1] * (1 - progress) + bee.rearWing.scale.y * progress);
            bee.frontWing.rotation = transition.frontWing[2] * (1 - progress) + bee.frontWing.rotation * progress;
            bee.rearWing.rotation = transition.rearWing[2] * (1 - progress) + bee.rearWing.rotation * progress;
            entry.node.visible = !transition.hidden;
            entry.node.alpha = 1;
            entry.velocity = {x: derivative.x / transition.duration, y: derivative.y / transition.duration};
        } else {
            entry.transition = undefined;
            entry.epoch = elapsed + entry.phase - transition.targetOffset;
            entry.node.position.set(transition.to.x, transition.to.y);
            entry.node.visible = true;
            entry.node.alpha = 1;
        }
    }
    return true;
}

/** A dashboard-owned canvas with one private ticker callback and no pet ownership. */
export default function AmbientCanvas({theme, motionEnabled}: Props) {
    const host = useRef<HTMLDivElement>(null);
    const [chaosRenderPolicy, setChaosRenderPolicy] = useState<ChaosRenderPolicy | null>(null);
    const latest = useRef({theme, motionEnabled, chaosRenderPolicy: null as ChaosRenderPolicy | null});
    const pixiRef = useRef<Pixi | null>(null);
    const appRef = useRef<Application | null>(null);
    const sceneRef = useRef<Container | null>(null);
    const creaturesRef = useRef<CreatureMotion | null>(null);
    const tickRef = useRef<AmbientTick | null>(null);
    const sceneFrameRef = useRef<AmbientSceneFrame | null>(null);
    const motifs = useRef<Motif[]>([]);
    const beeArtRef = useRef<BeeArt | null>(null);
    const butterflyArtRef = useRef<ButterflyArt[]>([]);
    const catbeetleAtlasesRef = useRef<CatbeetleAtlases | null>(null);
    const fireflyArtRef = useRef<FireflyArt | null>(null);
    const startLightArtRef = useRef<(() => void) | null>(null);
    const lightArtSettledRef = useRef(false);
    const syncCatbeetleAtlasesRef = useRef<(() => void) | null>(null);
    const activeElapsed = useRef(0);
    const chaosPaintGeometry = useRef<{key: string; theme: CatTasksTheme; policy: ChaosRenderPolicy} | null>(null);
    const [ready, setReady] = useState(false);
    const [beeArtVersion, setBeeArtVersion] = useState(0);
    const [butterflyArtVersion, setButterflyArtVersion] = useState(0);
    const [catbeetleArtVersion, setCatbeetleArtVersion] = useState(0);
    const [boundTheme, setBoundTheme] = useState<CatTasksTheme>();
    const [running, setRunning] = useState(false);
    latest.current = {theme, motionEnabled, chaosRenderPolicy};

    useLayoutEffect(() => {
        const target = host.current, root = target?.parentElement;
        if (!target || !root) return;
        const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
        let frame = 0;
        const commit = () => {
            const next = chaosPolicy(theme, root, motionEnabled);
            setChaosRenderPolicy(previous => sameChaosPolicy(previous, next) ? previous : next);
        };
        const sync = () => {
            if (frame) cancelAnimationFrame(frame);
            // Browsers can suspend rAF before delivering visibilitychange. Do
            // not leave the old policy/canvas alive while the tab is hidden.
            if (document.hidden) { commit(); return; }
            frame = requestAnimationFrame(() => {
                frame = 0;
                commit();
            });
        };
        if (!isChaosTheme(theme)) { setChaosRenderPolicy(null); return; }
        const observer = new ResizeObserver(sync);
        const mutations = new MutationObserver(sync);
        observer.observe(root);
        const workspace = root.querySelector<HTMLElement>('[data-cattasks-workspace-content]');
        if (workspace) observer.observe(workspace);
        mutations.observe(root, {subtree: true, childList: true, attributes: true, attributeFilter: ['hidden', 'aria-expanded', 'data-cattasks-page', 'data-capybara-compact']});
        window.addEventListener('resize', sync); document.addEventListener('visibilitychange', sync); reduced.addEventListener('change', sync); window.addEventListener('focusin', sync);
        sync();
        return () => {
            if (frame) cancelAnimationFrame(frame);
            observer.disconnect(); mutations.disconnect(); window.removeEventListener('resize', sync); document.removeEventListener('visibilitychange', sync); reduced.removeEventListener('change', sync); window.removeEventListener('focusin', sync);
        };
    }, [theme, motionEnabled]);

    const shouldInitialize = !isChaosTheme(theme) || Boolean(chaosRenderPolicy);

    useEffect(() => {
        if (isChaosTheme(theme) && !chaosRenderPolicy) {
            setBoundTheme(theme);
            setRunning(false);
        }
    }, [theme, chaosRenderPolicy]);

    useEffect(() => {
        if (!shouldInitialize) return;
        const target = host.current, root = target?.parentElement;
        if (!target || !root) return;
        let disposed = false;
        const assetAbort = new AbortController();
        let ownedApp: Application | null = null;
        let ownedBeeArt: BeeArt | null = null;
        let ownedButterflyArt: ButterflyArt[] = [];
        let ownedCreatures: CreatureMotion | null = null;
        let ownedCatbeetleAtlases: CatbeetleAtlases | null = null;
        let ownedFireflyArt: FireflyArt | null = null;
        let startLightArt: (() => void) | null = null;
        let syncCatbeetleAtlases: (() => void) | null = null;
        let catbeetleLoad: AbortController | null = null;
        const cancelCatbeetleLoad = () => {
            catbeetleLoad?.abort();
            catbeetleLoad = null;
        };
        void import('pixi.js').then(async pixi => {
            if (disposed || !target.isConnected) return;
            const app = new pixi.Application();
            try {
                const chaos = isChaosTheme(latest.current.theme);
                const resolution = chaos ? latest.current.chaosRenderPolicy?.movingActorId ? Math.min(window.devicePixelRatio || 1, 1.5) : 1 : undefined;
                const initOptions: Parameters<Application['init']>[0] & AccessibilitySystemOptions = {
                    backgroundAlpha: 0, antialias: true, autoStart: false, preference: 'webgl', autoDensity: true,
                    // Decorative layers must never install a global Tab or touch
                    // activation path; semantic controls remain in the DOM.
                    accessibilityOptions: {activateOnTab: false, enabledByDefault: false},
                    ...(!chaos ? {width: target.clientWidth, height: target.clientHeight} : {}), ...(resolution ? {resolution} : {}),
                };
                await app.init(initOptions);
                if (disposed || !target.isConnected) { app.destroy(true); return; }
                app.ticker.remove(app.render, app);
                app.canvas.style.cssText = `position:absolute;inset:0;width:100%;height:100%;pointer-events:none;visibility:${isChaosTheme(latest.current.theme) ? 'hidden' : 'visible'}`;
                target.appendChild(app.canvas);
                const scene = new pixi.Container();
                const creatureLayer = new pixi.Container();
                app.stage.addChild(scene, creatureLayer);
                ownedFireflyArt = createFireflyArt(pixi); fireflyArtRef.current = ownedFireflyArt;
                ownedCreatures = new CreatureMotion(pixi, creatureLayer, () => {
                    const {theme, motionEnabled, chaosRenderPolicy: policy} = latest.current;
                    const geometry = chaosPaintGeometry.current;
                    if (disposed || !target.isConnected || appRef.current !== app || tickRef.current || !motionEnabled || document.hidden || !policy || policy.movingActorId || geometry?.policy !== policy || geometry.theme !== theme) return;
                    app.render(); app.canvas.style.visibility = 'visible';
                }); creaturesRef.current = ownedCreatures;
                ownedApp = app;
                pixiRef.current = pixi; appRef.current = app; sceneRef.current = scene; setReady(true);
                const isCurrentApp = () => !disposed && target.isConnected && appRef.current === app;
                let lightArtStarted = false;
                let lightAtlasBatchesPending = 2, catbeetleLoadFailed = false;
                const markLightAtlasBatchSettled = () => {
                    lightAtlasBatchesPending -= 1;
                    if (!lightAtlasBatchesPending) lightArtSettledRef.current = true;
                };
                startLightArt = () => {
                    if (lightArtStarted || !isCurrentApp()) return;
                    lightArtStarted = true;
                    void (async () => {
                        const art = await loadBeeArt(pixi, assetAbort.signal);
                        if (!isCurrentApp()) { disposeBeeArt(art); return; }
                        ownedBeeArt = art; beeArtRef.current = art;
                        markLightAtlasBatchSettled();
                        if (latest.current.theme === 'light') setBeeArtVersion(version => version + 1);
                    })();
                    void (async () => {
                        const results = await Promise.all(BUTTERFLY_ATLASES.map(atlas => loadButterflyArt(pixi, atlas, assetAbort.signal)));
                        const art = results.filter((item): item is ButterflyArt => Boolean(item));
                        if (!isCurrentApp()) { disposeButterflyArt(art); return; }
                        // One malformed or failed decorative file never discards a
                        // valid sibling; the scene can still compose that species.
                        ownedButterflyArt = art; butterflyArtRef.current = art;
                        markLightAtlasBatchSettled();
                        if (latest.current.theme === 'light') setButterflyArtVersion(version => version + 1);
                    })();
                };
                syncCatbeetleAtlases = () => {
                    if (!isCurrentApp()) return;
                    if (latest.current.theme !== 'light') { cancelCatbeetleLoad(); return; }
                    if (ownedCatbeetleAtlases || catbeetleLoad || catbeetleLoadFailed) return;
                    const request = new AbortController();
                    catbeetleLoad = request;
                    void (async () => {
                        const [flight, actions] = await Promise.all([
                            loadCatbeetleArt(pixi, request.signal),
                            loadCatbeetleActionArt(pixi, request.signal),
                        ]);
                        const current = catbeetleLoad === request && isCurrentApp() && latest.current.theme === 'light';
                        if (catbeetleLoad === request) catbeetleLoad = null;
                        if (!current || !flight || !actions) {
                            disposeCatbeetleArt(flight);
                            disposeCatbeetleActionArt(actions);
                            if (current) catbeetleLoadFailed = true;
                            return;
                        }
                        ownedCatbeetleAtlases = {flight, actions};
                        catbeetleAtlasesRef.current = ownedCatbeetleAtlases;
                        setCatbeetleArtVersion(version => version + 1);
                    })();
                };
                startLightArtRef.current = startLightArt;
                syncCatbeetleAtlasesRef.current = syncCatbeetleAtlases;
                if (latest.current.theme === 'light') startLightArt();
            } catch {
                // Initialization can fail before Pixi assigns a renderer.
                // In that case, dispose the local stage directly.
                if (app.renderer) app.destroy(true, {children: true, context: true});
                else (app.stage as Container | undefined)?.destroy({children: true});
                if (!disposed) setRunning(false);
            }
        }).catch(() => {
            if (disposed) return;
            root.dataset.cattasksAmbientState = 'paused';
            setRunning(false);
        });
        return () => {
            disposed = true; assetAbort.abort(); cancelCatbeetleLoad();
            if (startLightArtRef.current === startLightArt) startLightArtRef.current = null;
            if (syncCatbeetleAtlasesRef.current === syncCatbeetleAtlases) syncCatbeetleAtlasesRef.current = null;
            if (ownedApp && appRef.current === ownedApp) {
                if (tickRef.current) ownedApp.ticker.remove(tickRef.current);
                ownedApp.ticker.stop();
                tickRef.current = null;
                motifs.current = [];
                activeElapsed.current = 0;
                chaosPaintGeometry.current = null;
                sceneRef.current?.destroy({children: true, context: true});
                sceneRef.current = null;
                appRef.current = null;
                pixiRef.current = null;
            }
            if (!appRef.current) {
                lightArtSettledRef.current = false;
                setReady(false);
                delete root.dataset.cattasksAmbientState;
            }
            if (beeArtRef.current === ownedBeeArt) beeArtRef.current = null;
            if (butterflyArtRef.current === ownedButterflyArt) butterflyArtRef.current = [];
            if (creaturesRef.current === ownedCreatures) creaturesRef.current = null;
            if (catbeetleAtlasesRef.current === ownedCatbeetleAtlases) catbeetleAtlasesRef.current = null;
            if (fireflyArtRef.current === ownedFireflyArt) fireflyArtRef.current = null;
            disposeBeeArt(ownedBeeArt); ownedBeeArt = null;
            disposeButterflyArt(ownedButterflyArt); ownedButterflyArt = [];
            ownedCreatures?.destroy(); ownedCreatures = null;
            if (ownedCatbeetleAtlases) {
                disposeCatbeetleArt(ownedCatbeetleAtlases.flight);
                disposeCatbeetleActionArt(ownedCatbeetleAtlases.actions);
                ownedCatbeetleAtlases = null;
            }
            disposeFireflyArt(ownedFireflyArt); ownedFireflyArt = null;
            // Pixi removes its own canvas. The host may contain other nodes.
            ownedApp?.destroy(true);
        };
    }, [shouldInitialize]);

    useEffect(() => {
        if (!ready) return;
        if (theme === 'light') startLightArtRef.current?.();
        else syncCatbeetleAtlasesRef.current?.();
    }, [ready, theme]);

    useEffect(() => {
        const target = host.current, root = target?.parentElement, app = appRef.current, scene = sceneRef.current, pixi = pixiRef.current;
        if (!ready || !target || !root || !app || !scene || !pixi) return;
        const chaos = isChaosTheme(theme);
        let frame = 0, disposed = false;
        let layoutDirty = false, paintRequested = false;
        let lastLayout: AmbientLayout | undefined;
        let previousCompact = false, previousLightArtSettled = false, catbeetleEligible = false;
        const syncCatbeetleEligibility = (workspaceLayoutPending: boolean) => {
            // A request started for an eligible route can finish across Light relayouts in the same renderer.
            if (catbeetleEligible && !workspaceLayoutPending) syncCatbeetleAtlasesRef.current?.();
        };
        const isCurrent = () => !disposed && target.isConnected && appRef.current === app && sceneRef.current === scene && pixiRef.current === pixi && latest.current.theme === theme;
        const observed = new Set<Element>();
        const syncProtectedObservers = (current: readonly Element[]) => {
            for (const element of observed) if (!current.includes(element)) { observer.unobserve(element); observed.delete(element); }
            for (const element of current) if (!observed.has(element)) { observer.observe(element); observed.add(element); }
        };
        const rebuild = (): boolean => {
            if (!isCurrent()) return false;
            const canvas = app.canvas;
            if (!canvas) return false;
            const policy = chaos ? latest.current.chaosRenderPolicy : null;
            // Measure policy before a Chaos canvas can become visible. A stale
            // state update is hidden and retried with the new safe slots.
            if (chaos) {
                const measuredPolicy = chaosPolicy(theme, root, latest.current.motionEnabled);
                if (!sameChaosPolicy(policy, measuredPolicy)) {
                    chaosPaintGeometry.current = null;
                    canvas.style.visibility = 'hidden';
                    setChaosRenderPolicy(measuredPolicy);
                    return false;
                }
            }
            const staticChaos = Boolean(policy && !policy.movingActorId);
            const elements = protectedAmbientElements(root);
            syncProtectedObservers(elements);
            const width = target.clientWidth, height = target.clientHeight;
            const resolution = policy?.movingActorId ? Math.min(window.devicePixelRatio || 1, 1.5) : 1;
            // Policy identity covers the measured slots and actor selection.
            // Scroll and editor mutations can reschedule an unchanged layout.
            const geometryKey = `${width}x${height}:${resolution}`;
            const painted = chaosPaintGeometry.current;
            if (policy && painted?.policy === policy && painted.theme === theme && painted.key === geometryKey) return false;
            if (chaos) {
                if (app.screen.width !== width || app.screen.height !== height || app.renderer.resolution !== resolution) {
                    app.renderer.resize(width, height, resolution);
                }
            } else if (app.screen.width !== width || app.screen.height !== height) {
                // ResizePlugin renders immediately. Resize here so this frame
                // measures and paints the new masks together.
                app.renderer.resize(width, height);
            }
            const capybaraCompact = root.querySelector('[data-cattasks-header="capybara"]')?.getAttribute('data-capybara-compact') === 'true';
            const layout = measureAmbientLayout(root, canvas, app.screen.width, app.screen.height, elements);
            const workspace = theme === 'light' ? root.querySelector('[data-cattasks-workspace]') : null;
            // TaskDashboard publishes this width in the same commit as the
            // header's artwork. Canvas resize can precede that commit.
            const workspaceLayoutPending = workspace !== null && Number(workspace.getAttribute('data-cattasks-workspace')) !== Math.floor(workspace.getBoundingClientRect().width);
            const lightArtSettled = theme === 'light' && lightArtSettledRef.current;
            if (!chaos && lastLayout && previousCompact === capybaraCompact && previousLightArtSettled === lightArtSettled && sameAmbientLayout(lastLayout, layout)) {
                if (workspace && !workspaceLayoutPending) {
                    const bee = motifs.current.find(entry => entry.kind === 'bee');
                    if (bee) bee.routeWidth = layout.width;
                }
                syncCatbeetleEligibility(workspaceLayoutPending);
                return false;
            }
            lastLayout = layout;
            previousCompact = capybaraCompact;
            previousLightArtSettled = lightArtSettled;
            const geometry = deriveAmbientGeometry(layout);
            if (chaos && !policy) {
                canvas.style.visibility = 'hidden';
                chaosPaintGeometry.current = null;
                scene.removeChildren().forEach(child => child.destroy({children: true, context: true}));
                creaturesRef.current?.sync(theme, geometry, false);
                setBoundTheme(theme); setRunning(false);
                return false;
            }
            chaosPaintGeometry.current = policy ? {key: geometryKey, theme, policy} : null;
            if (chaos) canvas.style.visibility = 'hidden';
            const population = populate(pixi, scene, geometry, theme, {
                bee: beeArtRef.current, butterflies: butterflyArtRef.current, catbeetle: catbeetleAtlasesRef.current, firefly: fireflyArtRef.current,
            }, capybaraCompact, motifs.current, {elapsed: activeElapsed.current, workspaceLayoutPending});
            motifs.current = population.motifs;
            // Task clearance must use settled neighbors, including their fallbacks.
            catbeetleEligible = lightArtSettled && population.catbeetleEligible;
            syncCatbeetleEligibility(workspaceLayoutPending);
            creaturesRef.current?.sync(theme, geometry, latest.current.motionEnabled, policy ?? undefined);
            if (!tickRef.current) {
                for (const entry of motifs.current) {
                    if (entry.kind === 'bee') updateBee(entry, activeElapsed.current, false);
                    else if (entry.kind === 'butterfly') updateButterfly(entry, activeElapsed.current);
                    else if (entry.kind === 'catbeetle') updateCatbeetle(entry, activeElapsed.current);
                }
            }
            setBoundTheme(theme);
            if (!chaos) {
                canvas.style.visibility = 'visible';
                return true;
            }
            if (!staticChaos || creaturesRef.current?.isSettled()) { app.render(); canvas.style.visibility = 'visible'; }
            return false;
        };
        const flushLayout = () => {
            if (frame) { cancelAnimationFrame(frame); frame = 0; }
            if (!layoutDirty) return false;
            layoutDirty = false;
            return rebuild();
        };
        const runScheduledFrame = () => {
            frame = 0;
            if (!isCurrent() || document.hidden) return;
            if (chaos) { rebuild(); return; }
            if (tickRef.current) return;
            const repaint = paintRequested;
            paintRequested = false;
            const rebuilt = flushLayout();
            if (repaint && !rebuilt) {
                const beeInHiddenBridge = motifs.current.find((entry): entry is BeeMotif => entry.kind === 'bee' && entry.transition?.hidden === true);
                if (beeInHiddenBridge) updateBee(beeInHiddenBridge, activeElapsed.current, false);
            }
            if (rebuilt || repaint) app.render();
        };
        const scheduleFrame = () => {
            if (!frame && !document.hidden) frame = requestAnimationFrame(runScheduledFrame);
        };
        const sceneFrame: AmbientSceneFrame = {
            flushLayout: () => { paintRequested = false; flushLayout(); },
            requestPaint: () => {
                paintRequested = true;
                if (!tickRef.current) scheduleFrame();
            },
        };
        if (!chaos) sceneFrameRef.current = sceneFrame;
        const dirty = () => {
            if (!isCurrent()) return;
            layoutDirty = true;
            if (document.hidden) {
                if (chaos && app.canvas) app.canvas.style.visibility = 'hidden';
                return;
            }
            // The moving Light/Dark scene applies layout before drawing on its
            // private ticker. The rAF is only a fallback when that ticker is off.
            if (chaos || !tickRef.current) scheduleFrame();
        };
        const observer = new ResizeObserver(dirty);
        const changesLayout = (record: MutationRecord) => {
            const target = record.target.nodeType === Node.ELEMENT_NODE ? record.target as Element : record.target.parentElement;
            return !target?.closest('.monaco-editor');
        };
        const mutations = new MutationObserver(records => {
            // Monaco text/decorations mutate for every keystroke but its outer
            // rectangle is already watched by ResizeObserver. Do not rebuild
            // a decorative scene for changes that remain wholly inside it.
            if (records.some(changesLayout)) dirty();
        });
        observer.observe(root);
        const fonts = document.fonts;
        const afterFonts = () => dirty();
        void fonts.ready.then(afterFonts).catch(() => undefined);
        fonts.addEventListener('loadingdone', afterFonts);
        mutations.observe(root, {subtree: true, childList: true, attributes: true, attributeFilter: ['hidden', 'aria-expanded', 'data-cattasks-theme', 'data-cattasks-page', 'data-capybara-compact', 'data-cattasks-workspace']});
        if (!chaos) document.addEventListener('visibilitychange', dirty);
        window.addEventListener('resize', dirty); window.addEventListener('scroll', dirty, {capture: true, passive: true}); dirty();
        return () => {
            disposed = true;
            if (sceneFrameRef.current === sceneFrame) sceneFrameRef.current = null;
            if (frame) cancelAnimationFrame(frame);
            if (!chaos) document.removeEventListener('visibilitychange', dirty);
            fonts.removeEventListener('loadingdone', afterFonts);
            observer.disconnect(); mutations.disconnect(); window.removeEventListener('resize', dirty); window.removeEventListener('scroll', dirty, true);
        };
    }, [ready, theme, motionEnabled, chaosRenderPolicy, beeArtVersion, butterflyArtVersion, catbeetleArtVersion]);

    useEffect(() => {
        const app = appRef.current, root = host.current?.parentElement;
        if (!ready || !app || !root) return;
        let disposed = false;
        let ownedTick: AmbientTick | null = null;
        const isCurrent = () => !disposed && appRef.current === app;
        const removeTick = () => {
            if (!ownedTick) return;
            if (appRef.current === app) app.ticker.remove(ownedTick);
            if (tickRef.current === ownedTick) tickRef.current = null;
            ownedTick = null;
        };
        const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
        const calm = () => {
            for (const entry of motifs.current) {
                entry.node.alpha = 1;
                if (entry.kind === 'firefly') {
                    entry.firefly.halo.alpha = .72; entry.firefly.halo.scale.set(1);
                    entry.firefly.core.alpha = .98; entry.firefly.core.scale.set(1);
                }
                if (entry.kind === 'bee') continue;
                entry.node.rotation = 0;
                if (entry.kind === 'fallback-insect') entry.wings.forEach(wing => { wing.scale.y = 1; });
            }
        };
        const pause = (hideCanvas: boolean) => {
            const wasTicking = Boolean(ownedTick);
            removeTick(); app.ticker.stop(); calm();
            root.dataset.cattasksAmbientState = 'paused'; setRunning(false);
            // A moving→static handoff must not expose an old animated frame;
            // a static→static pause keeps its already-measured paint visible.
            if ((hideCanvas || wasTicking) && isChaosTheme(latest.current.theme) && app.canvas) {
                chaosPaintGeometry.current = null;
                app.canvas.style.visibility = 'hidden';
            }
            else if (!isChaosTheme(latest.current.theme)) sceneFrameRef.current?.requestPaint();
        };
        const sync = () => {
            if (!isCurrent()) return;
            if (!latest.current.motionEnabled || reduced.matches || document.hidden) return pause(true);
            const policy = latest.current.chaosRenderPolicy;
            if (isChaosTheme(latest.current.theme) && !policy) return pause(true);
            if (isChaosTheme(latest.current.theme) && !policy?.movingActorId) return pause(false);
            if (tickRef.current) return;
            const tick: AmbientTick = ticker => {
                if (!isCurrent() || document.hidden) return;
                const activeTheme = latest.current.theme;
                const dt = Math.min(50, Math.max(0, ticker.deltaMS)) / 1000;
                if (isChaosTheme(activeTheme)) {
                    const activePolicy = latest.current.chaosRenderPolicy;
                    const geometry = chaosPaintGeometry.current;
                    if (!latest.current.motionEnabled || reduced.matches || !activePolicy?.movingActorId || geometry?.policy !== activePolicy || geometry.theme !== activeTheme || app.canvas.style.visibility !== 'visible') return;
                    activeElapsed.current += dt;
                    if (creaturesRef.current?.update(dt)) app.render();
                    return;
                }
                sceneFrameRef.current?.flushLayout();
                const elapsed = activeElapsed.current += dt;
                const animationTheme: CatTasksTheme = latest.current.theme;
                for (const entry of motifs.current) {
                    if (entry.kind === 'bee') {
                        if (animationTheme === 'light') updateBee(entry, elapsed, true);
                        continue;
                    }
                    if (entry.kind === 'butterfly') {
                        if (animationTheme === 'light') updateButterfly(entry, elapsed);
                        continue;
                    }
                    if (entry.kind === 'catbeetle') {
                        if (animationTheme === 'light') updateCatbeetle(entry, elapsed);
                        continue;
                    }
                    const speed = animationTheme === 'light' ? 8 : 6;
                    let nextX = entry.node.x + Math.sin(elapsed + entry.phase) * speed * dt;
                    let nextY = entry.node.y + Math.cos(elapsed * .8 + entry.phase) * speed * dt;
                    const rotation = Math.sin(elapsed * 1.2 + entry.phase) * LIGHT_INSECT_MAX_ROTATION;
                    if (entry.kind === 'fallback-insect') {
                        if (entry.species === 'butterfly') {
                            nextX = entry.originX + Math.sin(elapsed * .78 + entry.phase) * Math.max(3, entry.zone.width * .17);
                            nextY = entry.originY + Math.cos(elapsed * .63 + entry.phase) * Math.max(2, entry.zone.height * .08) + Math.sin(elapsed * 1.56 + entry.phase) * 2;
                        } else {
                            const cadence = 1.2, local = (elapsed + entry.phase) % cadence, hop = Math.floor((elapsed + entry.phase) / cadence);
                            const point = (index: number) => ({x: entry.originX + Math.sin(index * 1.71 + entry.phase) * Math.max(3, entry.zone.width * .15), y: entry.originY + Math.cos(index * 1.19 + entry.phase) * Math.max(2, entry.zone.height * .07)});
                            const current = point(hop), next = point(hop + 1), move = local > .75 ? smoothstep((local - .75) / .45) : 0;
                            nextX = current.x + (next.x - current.x) * move;
                            nextY = current.y + (next.y - current.y) * move;
                        }
                    }
                    entry.node.rotation = rotation; clampNode(entry, nextX, nextY, rotation);
                    if (entry.kind === 'fallback-insect') {
                        const rate = entry.species === 'butterfly' ? 7 : 18;
                        const beat = entry.species === 'butterfly'
                            ? .82 + (Math.sin(elapsed * rate + entry.phase) + 1) * .1
                            : .56 + (Math.sin(elapsed * rate + entry.phase) + 1) * .21;
                        entry.wings[0].scale.y = beat;
                        entry.wings[1].scale.y = entry.species === 'butterfly' ? beat : 1.34 - beat;
                    }
                    if (animationTheme === 'dark') {
                        if (entry.kind === 'firefly') {
                            const {halo, core} = entry.firefly;
                            const pulse = Math.sin((elapsed / entry.pulsePeriod) * Math.PI * 2 + entry.phase);
                            halo.alpha = .44 + (pulse + 1) * .2;
                            halo.scale.set(.91 + (pulse + 1) * .045);
                            core.alpha = .75 + (Math.sin((elapsed / entry.pulsePeriod) * Math.PI * 2 + entry.phase + .62) + 1) * .115;
                            core.scale.set(.94 + (pulse + 1) * .035);
                        } else entry.node.alpha = .54 + (Math.sin((elapsed / entry.pulsePeriod) * Math.PI * 2 + entry.phase) + 1) * .23;
                    }
                }
                app.render();
            };
            ownedTick = tick; tickRef.current = tick; app.ticker.start(); app.ticker.add(tick); root.dataset.cattasksAmbientState = 'running'; setRunning(true);
        };
        reduced.addEventListener('change', sync); document.addEventListener('visibilitychange', sync); sync();
        return () => {
            disposed = true;
            reduced.removeEventListener('change', sync);
            document.removeEventListener('visibilitychange', sync);
            removeTick();
        };
    }, [ready, motionEnabled, theme, chaosRenderPolicy]);

    return <div ref={host} data-cattasks-ambient="" data-ambient-state={running ? 'running' : 'paused'} data-ambient-theme={boundTheme} aria-hidden="true" style={{position: 'fixed', zIndex: 1, inset: 0, pointerEvents: 'none', overflow: 'hidden'}}/>;
}
