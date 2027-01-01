const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const {loadTypeScript} = require("./helpers/load-typescript.cjs");

const ambient = path.join(__dirname, "..", "src", "app", "_components", "tasks", "feature", "ambient");
const {createBeeRoute} = loadTypeScript(path.join(ambient, "bee-route.ts"));
const {createCatbeetleRoute, sampleCatbeetleRoute} = loadTypeScript(path.join(ambient, "catbeetle-route.ts"));

const beeSize = {halfWidth: 12, halfHeight: 10};
const topBay = {x: 90, y: 30, width: 780, height: 110};
const study = {name: "study", point: {x: 170, y: 166}};
const nook = {name: "nook", point: {x: 790, y: 166}};
const sprout = {name: "sprout", point: {x: 230, y: 155}};
const yarn = {name: "yarn", point: {x: 720, y: 155}};
const shelf = {name: "shelf", point: {x: 1250, y: 298}};

function geometry(page, landings = [], protectedRects = [], width = 960, height = 640) {
  const viewport = {x: 0, y: 0, width, height};
  return {
    page, landings, protectedRects, width, height, safeZones: [topBay],
    butterfly: {viewport, excludedRects: protectedRects, visibleRects: []},
  };
}

function mix(left, right, fraction) {
  return {x: left.x + (right.x - left.x) * fraction, y: left.y + (right.y - left.y) * fraction};
}

function pointOnCubic(start, controlA, controlB, end, fraction) {
  const a = mix(start, controlA, fraction);
  const b = mix(controlA, controlB, fraction);
  const c = mix(controlB, end, fraction);
  return mix(mix(a, b, fraction), mix(b, c, fraction), fraction);
}

function assertClear(point, scene, radiusX, radiusY) {
  const left = point.x - radiusX, right = point.x + radiusX;
  const top = point.y - radiusY, bottom = point.y + radiusY;
  assert.ok(left >= 8 && right <= scene.width - 8 && top >= 8 && bottom <= scene.height - 8,
    `route footprint stays inside the canvas margin at ${JSON.stringify(point)}`);
  for (const rect of scene.protectedRects) {
    assert.ok(right <= rect.x - 12 || left >= rect.x + rect.width + 12 || bottom <= rect.y - 12 || top >= rect.y + rect.height + 12,
      `route footprint stays clear of the protected rectangle at ${JSON.stringify(point)}`);
  }
}

function assertBeeCycle(route, scene, expectedStops) {
  assert.ok(route, "the fitting layout has a route to inspect");
  assert.equal(route.stops.length, expectedStops);
  assert.equal(route.controls.length, expectedStops, "the route supplies both controls for every leg, including the return");
  assert.equal(route.timings.length, expectedStops, "every leg has a corresponding hold and travel time");
  assert.ok(Number.isFinite(route.sway) && route.sway >= 0 && route.sway <= 3, "vertical sway is finite and bounded");
  let cycleDuration = 0;
  for (const [index, start] of route.stops.entries()) {
    const end = route.stops[(index + 1) % route.stops.length];
    const [controlA, controlB] = route.controls[index];
    const {hold, travel} = route.timings[index];
    assert.ok(Number.isFinite(hold) && hold > 0 && Number.isFinite(travel) && travel > 0, "halts and flights advance the clock");
    cycleDuration += hold + travel;
    for (let sample = 0; sample <= 100; sample += 1) {
      const point = pointOnCubic(start.point, controlA, controlB, end.point, sample / 100);
      assertClear(point, scene, beeSize.halfWidth, beeSize.halfHeight + route.sway);
    }
  }
  assert.ok(Math.abs(route.cycleDuration - cycleDuration) < 1e-8, "the full cycle accounts for every hold and flight");
}

test("Task bee visits both authored perches and flies clear of the protected workspace on both legs", () => {
  const scene = geometry("task", [nook, yarn, study, sprout], [{x: 310, y: 156, width: 340, height: 344}]);
  const route = createBeeRoute(scene, topBay, beeSize);
  assertBeeCycle(route, scene, 2);
  assert.deepEqual(route.stops.map(({point, landed}) => ({point, landed})), [
    {point: {x: 170, y: 156}, landed: true},
    {point: {x: 790, y: 156}, landed: true},
  ], "the feet reach the Task contacts in page order despite catalogue anchors and opposite fixture order");
  assert.ok(route.timings.every(({hold}) => hold >= 4), "both true rests hold long enough to read as landings");
});

test("Task bee abandons blocked perches for a safe airborne circuit and disappears if there is no safe route", () => {
  const obstruction = {x: 128, y: 147, width: 110, height: 100};
  const scene = geometry("task", [study, nook], [obstruction]);
  const route = createBeeRoute(scene, topBay, beeSize);
  assertBeeCycle(route, scene, 3);
  assert.ok(route.stops.every(({landed}) => !landed), "the fallback does not claim contact with a blocked perch");
  const covered = geometry("task", [study, nook], [{x: 0, y: 0, width: 960, height: 640}]);
  assert.equal(createBeeRoute(covered, topBay, beeSize), null, "a wholly occluded surface rejects its fallback too");
});

test("All tasks uses catalogue perches while the sprout variant drops only the yarn contact", () => {
  const scene = geometry("all-tasks", [yarn, study, sprout, nook]);
  const both = createBeeRoute(scene, topBay, beeSize);
  assertBeeCycle(both, scene, 2);
  assert.deepEqual(both.stops.map(({point, landed}) => ({point, landed})), [
    {point: {x: 230, y: 145}, landed: true},
    {point: {x: 720, y: 145}, landed: true},
  ], "the catalogue touches sprout and yarn instead of the Task art");

  const loop = createBeeRoute(scene, topBay, beeSize, "sprout-loop");
  assertBeeCycle(loop, scene, 2);
  assert.deepEqual(loop.stops.map(stop => stop.landed), [true, false], "the sprout-only variant has one true landing and a flying turn");
  assert.deepEqual(loop.stops[0].point, both.stops[0].point, "the variant retains the original sprout contact");
  assert.ok(loop.stops[1].point.x > loop.stops[0].point.x && loop.stops[1].point.y < loop.stops[0].point.y,
    "the sprout-only turn lifts away from the perch");
  const onlySprout = createBeeRoute(geometry("all-tasks", [sprout]), topBay, beeSize);
  assert.deepEqual(onlySprout, loop, "the single available sprout automatically uses the same route as the explicit variant");
});

test("All tasks without artwork has an airborne loop while unsafe sprout variants are rejected", () => {
  const compactBay = {x: 48, y: 28, width: 294, height: 118};
  const compact = geometry("all-tasks", [], [], 390);
  const fallback = createBeeRoute(compact, compactBay, beeSize);
  assertBeeCycle(fallback, compact, 4);
  assert.ok(fallback.stops.every(({landed}) => !landed), "no invisible landing is invented for the compact page");
  assert.equal(createBeeRoute(geometry("all-tasks", [yarn]), topBay, beeSize, "sprout-loop"), null,
    "the explicit sprout route cannot borrow yarn as support");
  const blocked = geometry("all-tasks", [sprout, yarn], [{x: 200, y: 110, width: 120, height: 70}]);
  assert.equal(createBeeRoute(blocked, topBay, beeSize, "sprout-loop"), null, "a protected sprout anchoring space rejects the variant");
});

test("Catbeetle continuously flies, tires, sleeps on the shelf, and takes off on a repeating clock", () => {
  const scene = geometry("task", [study, shelf], [{x: 150, y: 165, width: 930, height: 420}], 1440, 900);
  const route = createCatbeetleRoute(scene);
  assert.ok(route, "the clear shelf and right bay produce a route");
  assert.deepEqual(route.support, shelf.point, "the catbeetle is attached to the shelf rather than other artwork");

  const at = elapsed => sampleCatbeetleRoute(route, elapsed);
  const flying = [0, 2, 5, 8].map(at);
  assert.ok(new Set(flying.map(({point}) => point.x)).size > 2, "flight actually moves along the bay");
  assert.ok(flying.every(sample => sample.tiredness === 0 && !sample.sleeping && !sample.waking));
  assert.ok(at(10).tiredness > 0 && at(13).tiredness > at(10).tiredness && at(15).tiredness === 1,
    "fatigue grows before shelf contact");
  const asleep = at(16);
  assert.equal(asleep.point.x, shelf.point.x);
  assert.ok(shelf.point.y - asleep.point.y > 14 && shelf.point.y - asleep.point.y < 16,
    "the sleeping body rests on the shelf contact with its center above the painted support");
  assert.ok(asleep.sleeping && !asleep.waking);
  assert.deepEqual(at(21).point, asleep.point, "the sleeping perch does not drift");
  const waking = at(22);
  assert.ok(waking.waking && !waking.sleeping);
  assert.deepEqual(waking.point, asleep.point, "the waking pose starts at the same contact");
  assert.notDeepEqual(at(25).point, asleep.point, "takeoff leaves the shelf before the next flight");

  const epsilon = 0.0001;
  for (const boundary of [9.5, 13.5, 16, 22, 23.5, 26]) {
    const before = at(boundary - epsilon).point, after = at(boundary + epsilon).point;
    assert.ok(Math.hypot(after.x - before.x, after.y - before.y) < 0.1, `no visible position jump at ${boundary} seconds`);
  }
  assert.deepEqual(at(26), at(0), "the cycle closes and resets its phase");
  assert.deepEqual(at(-1), at(25), "negative elapsed time wraps through the preceding cycle");
  for (let sample = 0; sample < 260; sample += 1) {
    assertClear(at(sample / 10).point, scene, 34, 30);
  }
});

test("Catbeetle rejects missing, obstructed and clipped shelves on either page", () => {
  const obstruction = {x: 1190, y: 201, width: 116, height: 102};
  const edgeShelf = {name: "shelf", point: {x: 1420, y: 298}};
  for (const page of ["task", "all-tasks"]) {
    assert.ok(createCatbeetleRoute(geometry(page, [shelf], [], 1440, 900)), `${page} has a fitting shelf control`);
    assert.equal(createCatbeetleRoute(geometry(page, [study], [], 1440, 900)), null, `${page} must have a real shelf contact`);
    assert.equal(createCatbeetleRoute(geometry(page, [shelf], [obstruction], 1440, 900)), null, `${page} cannot overlap a protected rectangle`);
    assert.equal(createCatbeetleRoute(geometry(page, [edgeShelf], [], 1440, 900)), null, `${page} cannot start a clipped shelf route`);
  }
});
