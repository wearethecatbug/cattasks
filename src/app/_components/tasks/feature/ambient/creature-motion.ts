'use client';

import type {AnimatedSprite, Container, ImageSource, Texture} from 'pixi.js';
import type {AmbientGeometry, AmbientRect} from './ambient-anchors';
import {creatureAssets, type CreatureArtSpec, type CreatureClipSpec, type CreatureTheme} from './creature-assets';

type Pixi = typeof import('pixi.js');
type LoadedClip = {spec: CreatureClipSpec; bitmap: ImageBitmap; source: ImageSource; frames: readonly Texture[]};
type Facing = 'left' | 'right';
const IDLE_PAINT_BOUNDS: Readonly<Record<string, readonly [number, number, number, number]>> = {
    juggernaut: [29, 113, 355, 345], scorpion: [45, 115, 354, 355], mokhovik: [29, 112, 239, 232], puzan: [33, 80, 185, 232],
    fiend: [26, 90, 356, 354], moth: [86, 170, 297, 348], familiar: [69, 39, 320, 345], screamer: [42, 85, 368, 316],
};
export type ChaosRenderPolicy = Readonly<{
    /** Ordered approved identities, limited to the sides which clear the host envelope. */
    actorIds: readonly string[];
    silhouettePx: number;
    movingActorId?: string;
    slots: readonly AmbientRect[];
}>;
type Actor = {
    art: CreatureArtSpec;
    slot: number;
    node: Container;
    body: AnimatedSprite;
    zone: AmbientRect;
    scale: number;
    facing: Facing;
    actionElapsed: number;
    current: LoadedClip | null;
    abort: AbortController;
    disposed: boolean;
    failed: boolean;
    static: boolean;
    settled: boolean;
};


function disposeClip(clip: LoadedClip | null) {
    if (!clip) return;
    clip.frames.forEach(frame => frame.destroy(false));
    clip.source.destroy();
    clip.bitmap.close();
}

async function loadClip(pixi: Pixi, spec: CreatureClipSpec, signal: AbortSignal): Promise<LoadedClip | null> {
    let bitmap: ImageBitmap | null = null, source: ImageSource | null = null;
    const frames: Texture[] = [];
    try {
        const response = await fetch(spec.url, {signal});
        if (!response.ok) return null;
        const blob = await response.blob();
        // A removed actor must not start decoding a stale idle sheet.
        if (signal.aborted) return null;
        bitmap = await createImageBitmap(blob);
        if (signal.aborted) { bitmap.close(); return null; }
        if (bitmap.width !== spec.cellSize * spec.columns || bitmap.height !== spec.cellSize * spec.rows || spec.frameCount > spec.columns * spec.rows) {
            bitmap.close(); return null;
        }
        source = new pixi.ImageSource({resource: bitmap});
        for (let index = 0; index < spec.frameCount; index += 1) {
            frames.push(new pixi.Texture({source, frame: new pixi.Rectangle(index % spec.columns * spec.cellSize, Math.floor(index / spec.columns) * spec.cellSize, spec.cellSize, spec.cellSize), label: `cattasks-creature-${index}`}));
        }
        return {spec, bitmap, source, frames};
    } catch {
        frames.forEach(frame => frame.destroy(false)); source?.destroy(); bitmap?.close();
        return null;
    }
}

function paintBounds(art: CreatureArtSpec, cellSize: number): readonly [number, number, number, number] {
    const exact = IDLE_PAINT_BOUNDS[art.id];
    if (exact) return exact;
    const [left, top, right, bottom] = art.bounds;
    return [left * cellSize, top * cellSize, right * cellSize, bottom * cellSize];
}

function boundedScale(art: CreatureArtSpec, zone: AmbientRect, silhouettePx?: number) {
    const cellSize = Object.values(art.clips)[0]?.cellSize ?? 384;
    const [left, top, right, bottom] = paintBounds(art, cellSize);
    // Measured alpha-pixel bounds cap the idle silhouette; normalized art bounds
    // are only the fallback when a sheet has no measured entry.
    const width = Math.max(Number.EPSILON, right - left), height = Math.max(Number.EPSILON, bottom - top);
    const silhouetteCap = silhouettePx ? silhouettePx / Math.max(width, height) : .24;
    return Math.max(.01, Math.min(silhouetteCap, (zone.width - 4) / width, (zone.height - 4) / height));
}

/**
 * Theme-local idle-sheet playback. It deliberately substitutes no art: a
 * missing required sheet removes that actor. The owner canvas supplies the
 * sole ticker only for the one approved fitting-width left actor.
 */
export class CreatureMotion {
    private readonly actors: Actor[] = [];
    private activeTheme: CreatureTheme | null = null;
    private geometry: AmbientGeometry | null = null;
    private silhouettePx: number | undefined;
    private policySlots: readonly AmbientRect[] = [];
    private expectedLoads = 0;
    private settledLoads = 0;
    private visibleAssetChanged = false;

    constructor(private readonly pixi: Pixi, private readonly layer: Container, private readonly renderWhenIdle: () => void) {}

    sync(theme: string, geometry: AmbientGeometry, enabled: boolean, policy?: ChaosRenderPolicy) {
        this.visibleAssetChanged = false;
        this.geometry = geometry;
        const creatureTheme = theme === 'nurgle' || theme === 'khorne' || theme === 'tzeentch' || theme === 'slaanesh' ? theme : null;
        if (!creatureTheme) { this.clear(); return; }
        if (!policy) { this.clear(); return; }
        if (this.activeTheme && this.activeTheme !== creatureTheme) this.clear();
        if (!enabled) {
            if (this.activeTheme === creatureTheme) this.actors.forEach(actor => this.place(actor));
            return;
        }
        if (this.activeTheme !== creatureTheme) {
            this.clear(); this.activeTheme = creatureTheme; this.silhouettePx = policy.silhouettePx; this.policySlots = policy.slots;
            const assets = policy.actorIds.map(id => creatureAssets[creatureTheme].find(art => art.id === id)).filter((art): art is CreatureArtSpec => Boolean(art));
            assets.forEach((art, slot) => {
                this.addActor(art, slot, policy);
            });
        } else {
            this.silhouettePx = policy.silhouettePx; this.policySlots = policy.slots;
            const wanted = new Set(policy.actorIds);
            this.actors.filter(actor => !wanted.has(actor.art.id)).forEach(actor => this.remove(actor));
            policy.actorIds.forEach((id, slot) => {
                const actor = this.actors.find(candidate => candidate.art.id === id);
                if (actor) {
                    actor.slot = slot; actor.static = !policy.movingActorId || policy.movingActorId !== actor.art.id; this.place(actor);
                    return;
                }
                const art = creatureAssets[creatureTheme].find(candidate => candidate.id === id);
                if (art) this.addActor(art, slot, policy);
            });
        }
        this.refreshLoadState();
    }

    update(dt: number): boolean {
        // A delayed idle sheet can change the canvas even when no moving
        // actor is available to advance a frame.
        let changed = this.visibleAssetChanged;
        this.visibleAssetChanged = false;
        for (const actor of this.actors) {
            if (actor.disposed || actor.failed || !actor.current || actor.static) continue;
            if (!this.slotIsCurrent(actor)) {
                changed = actor.node.visible || changed;
                this.hide(actor);
                continue;
            }
            actor.actionElapsed += dt;
            const clip = actor.current.spec;
            const frame = Math.floor(actor.actionElapsed * clip.fps) % clip.frameCount;
            if (frame !== actor.body.currentFrame) {
                actor.body.gotoAndStop(frame);
                changed = actor.node.visible || changed;
            }
        }
        return changed;
    }

    destroy() { this.clear(); this.layer.destroy({children: true}); }

    private clear() {
        this.actors.splice(0).forEach(actor => this.remove(actor));
        this.layer.removeChildren(); this.activeTheme = null; this.silhouettePx = undefined; this.policySlots = []; this.expectedLoads = 0; this.settledLoads = 0;
    }

    private addActor(art: CreatureArtSpec, slot: number, policy?: ChaosRenderPolicy) {
        const zone = this.geometry && this.zoneFor(slot);
        if (!zone || !art.clips.idle) return false;
        const node = new this.pixi.Container();
        const body = new this.pixi.AnimatedSprite({textures: [this.pixi.Texture.EMPTY], autoUpdate: false, autoPlay: false});
        body.eventMode = 'none'; node.addChild(body); this.layer.addChild(node);
        node.visible = false;
        const actor: Actor = {art, slot, node, body, zone, scale: 1, facing: slot ? 'right' : 'left', actionElapsed: 0, current: null, abort: new AbortController(), disposed: false, failed: false, static: !policy?.movingActorId || policy.movingActorId !== art.id, settled: false};
        this.actors.push(actor); this.place(actor); this.loadIdle(actor);
        return true;
    }

    private place(actor: Actor) {
        const zone = this.geometry && this.zoneFor(actor.slot);
        if (!zone) { this.hide(actor); return; }
        if (actor.failed) { this.hide(actor); return; }
        if (actor.current && actor.zone.x === zone.x && actor.zone.y === zone.y && actor.zone.width === zone.width && actor.zone.height === zone.height) return;
        actor.zone = zone; actor.scale = boundedScale(actor.art, zone, this.silhouettePx); actor.node.scale.set(actor.scale); actor.node.visible = false;
        const idle = actor.art.clips.idle ?? Object.values(actor.art.clips)[0];
        const [left, top, right, bottom] = paintBounds(actor.art, idle.cellSize);
        const scale = actor.scale;
        const midpointX = ((left + right) / 2 - idle.anchor[0] * idle.cellSize) * scale;
        const midpointY = ((top + bottom) / 2 - idle.anchor[1] * idle.cellSize) * scale;
        actor.node.position.set(zone.x + zone.width / 2 - (actor.facing === 'right' ? -midpointX : midpointX), zone.y + zone.height / 2 - midpointY);
        if (actor.current) actor.node.visible = true;
    }

    private slotIsCurrent(actor: Actor) {
        const zone = this.geometry && this.zoneFor(actor.slot);
        return Boolean(zone && actor.zone.x === zone.x && actor.zone.y === zone.y && actor.zone.width === zone.width && actor.zone.height === zone.height);
    }

    private zoneFor(slot: number) {
        if (!this.geometry) return null;
        return this.policySlots[slot] ?? null;
    }

    private hide(actor: Actor) {
        actor.node.visible = false;
    }

    private fail(actor: Actor) {
        if (actor.failed) return;
        actor.failed = true;
        this.hide(actor); actor.body.textures = [this.pixi.Texture.EMPTY]; actor.abort.abort();
        disposeClip(actor.current); actor.current = null;
    }

    private loadIdle(actor: Actor) {
        const idle = actor.art.clips.idle;
        if (!idle) { this.fail(actor); this.settleLoad(actor); return; }
        void loadClip(this.pixi, idle, actor.abort.signal).then(clip => {
            if (actor.disposed) { disposeClip(clip); return; }
            if (!clip) { this.fail(actor); this.settleLoad(actor); return; }
            actor.current = clip; actor.actionElapsed = 0;
            actor.body.anchor.set(clip.spec.anchor[0], clip.spec.anchor[1]);
            actor.body.textures = [...clip.frames]; actor.body.loop = false; actor.body.gotoAndStop(0);
            actor.body.scale.x = actor.facing === 'right' ? -1 : 1;
            if (this.slotIsCurrent(actor)) {
                actor.node.visible = true;
                this.visibleAssetChanged = true;
            }
            this.settleLoad(actor);
        });
    }

    private settleLoad(actor: Actor) {
        if (actor.disposed) return;
        actor.settled = true; this.refreshLoadState();
        // Static policy paints once only after all requested idle sheets have
        // resolved or failed. The moving policy's private ticker owns draws.
        if (this.expectedLoads > 0 && this.settledLoads === this.expectedLoads) this.renderWhenIdle();
    }

    private remove(actor: Actor) {
        const index = this.actors.indexOf(actor);
        if (index >= 0) this.actors.splice(index, 1);
        actor.disposed = true; actor.node.destroy({children: true});
        actor.abort.abort();
        disposeClip(actor.current);
    }

    private refreshLoadState() {
        this.expectedLoads = this.actors.length;
        this.settledLoads = this.actors.filter(actor => actor.settled).length;
    }

    isSettled() { return this.expectedLoads > 0 && this.settledLoads === this.expectedLoads; }
}
