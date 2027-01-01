import { getClassicLayout as getCompactLayout } from './registered-header.mjs';

const THEMES = {
  nurgle: 'green', slaanesh: 'violet', khorne: 'ember', tzeentch: 'blue',
  green: 'green', violet: 'violet', ember: 'ember', blue: 'blue'
};

export const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
export const lerp = (from, to, progress) => from + (to - from) * progress;

export function smooth(value) {
  const progress = clamp(value, 0, 1);
  return progress * progress * (3 - 2 * progress);
}

export const mixRect = (from, to, progress) => from.map((value, index) => lerp(value, to[index], progress));
export const rounded = rect => rect.map(value => Math.round(value * 1000) / 1000);

function project(value, source, destination) {
  for (let index = 0; index < source.length - 1; index++) {
    if (value <= source[index + 1]) {
      return destination[index] + (value - source[index]) / (source[index + 1] - source[index]) * (destination[index + 1] - destination[index]);
    }
  }
  return destination.at(-1) + (value - source.at(-1));
}

export function measureFor(options) {
  return (text, size, role) => {
    let measured;
    try {
      measured = options.measureText?.(text, size, role);
    } catch {
      // A measurement callback can fail. Use the same estimate as a missing callback.
    }
    return Number.isFinite(measured) && measured >= 0 ? measured : String(text).length * size * .54;
  };
}

function wrap(value, width, size, measure) {
  const lines = [];
  let line = '';
  for (const word of String(value).trim().split(/\s+/)) {
    const next = line ? line + ' ' + word : word;
    if (measure(next, size, 'title') <= width) {
      line = next;
      continue;
    }
    if (measure(word, size, 'title') <= width) {
      if (line) lines.push(line);
      line = word;
      continue;
    }
    for (const [index, part] of word.split(/(?<=[-‐‑–—])/u).entries()) {
      const candidate = line + (line && index === 0 ? ' ' : '') + part;
      if (line && measure(candidate, size, 'title') > width) {
        lines.push(line);
        line = part;
      } else {
        line = candidate;
      }
    }
  }
  if (line) lines.push(line);
  return lines.length ? lines : [''];
}

function fitTitle(value, width, preferred, measure, maxLines) {
  let size = preferred;
  let lines = wrap(value, width, size, measure);
  while (size > 18 && (lines.length > maxLines || lines.some(line => measure(line, size, 'title') > width))) {
    size = Math.max(18, size - .5);
    lines = wrap(value, width, size, measure);
  }
  const omitted = lines.length > maxLines;
  const truncated = omitted || lines.some(line => measure(line, size, 'title') > width);
  lines = lines.slice(0, maxLines).map((line, index, shown) => {
    if (measure(line, size, 'title') <= width && !(omitted && index === shown.length - 1)) return line;
    while (line && measure(line.trimEnd() + '…', size, 'title') > width) line = line.slice(0, -1);
    return line.trimEnd() + '…';
  });
  return { text: String(value), fontSize: size, lines, lineHeight: size * 1.08, truncated };
}

// Fit the content inside the width-driven envelope without moving the frame.
export function fitInBox(value, box, preferred, measure) {
  let fitted = fitTitle(value, box[2], preferred, measure, 2);
  while (fitted.lines.length * fitted.lineHeight > box[3] && fitted.fontSize > 18) {
    fitted = fitTitle(value, box[2], Math.max(18, fitted.fontSize - .5), measure, 2);
  }
  if (fitted.lines.length * fitted.lineHeight > box[3]) {
    fitted = fitTitle(value, box[2], 18, measure, Math.max(1, Math.floor(box[3] / (18 * 1.08))));
  }
  return { ...fitted, rect: box };
}

// Both catalogue compositions start from the same opening. Each caller places
// its final controls and inscription after the compact painting has blended in.
export function getClassicCatalogGeometry(shell, options) {
  const { width, style, theme } = shell;
  const decor = { ...shell.decor };
  const { frame, q } = decor;
  const side = style === 'gothic' ? 8 + decor.towerW : frame[0] + 8;
  let field = [side, frame[1], width - side * 2, frame[3]];
  const backWidth = style === 'gothic' ? lerp(142, 278, q) : lerp(132, 220, q);
  const backHeight = style === 'gothic' ? lerp(50, 66, q) : lerp(48, 70, q);
  const backX = field[0] + field[2] - backWidth - 20;
  let back = [backX, field[1] + (field[3] - backHeight) / 2, backWidth, backHeight];
  let titleBox = [field[0] + 20, field[1] + 12, backX - field[0] - 60, field[3] - 24];
  let crown = decor.crest.slice();
  if (style === 'gothic') {
    const crownWidth = Math.min(width - decor.towerW * 2 - 24, decor.crest[2] * 1.45);
    const crownHeight = crownWidth * 345 / 1395;
    crown = [width / 2 - crownWidth / 2, frame[1] - crownHeight + 8, crownWidth, crownHeight];
  }
  let preferred = lerp(24, 34, q);
  let backFont = lerp(15, 18, q);
  let compactTheme = null;
  let compactMix = 1;
  if (width < 622) {
    const compact = getCompactLayout(Math.min(430, width), { ...options, style, theme, mode: 'catalog', page: 'catalog' });
    const progress = smooth((width - 430) / 192);
    const shift = Math.max(0, (width - 430) / 2);
    const shifted = rect => [rect[0] + shift, rect[1], rect[2], rect[3]];
    const compactBack = compact.rects.back;
    const compactTitle = compact.labels.title.rect;
    compactTheme = shifted(compact.rects.theme);
    compactMix = progress;
    const compactFieldTop = Math.min(compactTitle[1], compactBack[1]);
    const compactFieldBottom = Math.max(compactTitle[1] + compactTitle[3], compactBack[1] + compactBack[3]);
    const compactField = [compactTitle[0] - 12 + shift, compactFieldTop - 5,
      compactBack[0] + compactBack[2] - compactTitle[0] + 24, compactFieldBottom - compactFieldTop + 10];
    field = mixRect(compactField, field, progress);
    back = mixRect(shifted(compactBack), back, progress);
    titleBox = mixRect(shifted(compactTitle), titleBox, progress);
    preferred = lerp(compact.labels.title.fontSize, preferred, progress);
    backFont = lerp(compact.labels.back.fontSize, backFont, progress);
    if (style === 'gothic') {
      const art = compact.registeredArt;
      const source = [285, 12, 1395, 345];
      const x = project(source[0], art.xSource, art.xDestination) + shift;
      const y = project(source[1], art.ySource, art.yDestination);
      const base = [x, y, project(source[0] + source[2], art.xSource, art.xDestination) + shift - x,
        project(source[1] + source[3], art.ySource, art.yDestination) - y];
      crown = mixRect(base, crown, progress);
    } else {
      const smallScale = Math.min(1, (width - 16) / 414);
      const crownHeight = 80 * smallScale;
      const crownWidth = crownHeight * 368 / 255;
      crown = mixRect([width / 2 - crownWidth / 2, 4, crownWidth, crownHeight], crown, progress);
      decor.shoulderH = lerp(112 * smallScale, lerp(126, 182, q), progress);
      const shoulderWidth = decor.shoulderH * 271 / 361;
      const shoulderX = Math.max(7, frame[0] - shoulderWidth + 3);
      const compactBackWidth = 140 * smallScale;
      back = mixRect([width - shoulderX - shoulderWidth * .56 - compactBackWidth, back[1], compactBackWidth, back[3]], back, progress);
      const safeLeft = Math.max(titleBox[0], shoulderX + shoulderWidth * .9 + 4);
      const safeRight = back[0] - 6;
      titleBox = [safeLeft, titleBox[1], Math.max(44, safeRight - safeLeft), titleBox[3]];
      preferred = lerp(20, preferred, progress);
    }
  }
  // Keep the slate connected to the lower casting and fit longer headings inside it.
  field[3] = Math.max(field[3], frame[1] + frame[3] - field[1]);
  const titleShift = (style === 'gothic' ? 36 : 28) * smooth((width - 622) / 418);
  titleBox[2] = Math.max(44, titleBox[2] - titleShift * 2);
  if (style === 'gothic') {
    // The visible stone ends above the bottom of the slate, behind the casting.
    const crownScale = crown[2] / 1395;
    const openingTop = crown[1] + 318 * crownScale;
    const openingBottom = frame[1] + frame[3] + 8 - (22 + 4 * q);
    const openingCenter = (openingTop + openingBottom) / 2;
    const centering = smooth((width - 430) / 192);
    const oldCenter = back[1] + back[3] / 2;
    const newCenter = lerp(oldCenter, openingCenter, centering);
    back[1] = newCenter - back[3] / 2;
    titleBox[1] += (openingCenter - (titleBox[1] + titleBox[3] / 2)) * centering;
    decor.catalogOpening = [field[0], openingTop, field[2], openingBottom - openingTop];
    decor.catalogContentCenter = newCenter;
  }
  decor.catalogField = field;
  decor.catalogCrown = style === 'gothic' ? crown : null;
  if (style === 'armor') decor.crest = crown;
  decor.back = back.slice();
  decor.catalogReliefOpacity = style === 'gothic' ? smooth((width - 622) / 318) : 0;
  return { decor, field, back, titleBox, crown, preferred, backFont, compactTheme, compactMix };
}

// Catalogue uses the same Task chassis as its starting point, then composes
// its own content and controls. Keep registered art in the narrow blend.
export function getClassicTaskLayout(availableWidth, options, style) {
  const width = clamp(Number(availableWidth) || 288, 288, 1040);
  const theme = THEMES[options.theme] || 'green';
  const q = clamp((width - 430) / 610, 0, 1);
  const measure = measureFor(options);
  const frameWidth = Math.min(680, lerp(334, 680, q));
  const frameX = (width - frameWidth) / 2;
  const frameY = style === 'gothic' ? lerp(82, 120, q) : lerp(100, 132, q);
  const frameHeight = lerp(92, 112, q);
  const nav = lerp(44, 52, q);
  const frameInset = nav + 22;
  const titleWidth = frameWidth - frameInset * 2;
  const navY = frameY + frameHeight / 2;
  const rects = {
    title: [frameX, frameY, frameWidth, frameHeight],
    previous: [frameX + 8, navY - nav / 2, nav, nav],
    next: [frameX + frameWidth - nav - 8, navY - nav / 2, nav, nav]
  };
  const hits = { previous: rects.previous.slice(), next: rects.next.slice() };
  rects.arrowPrevious = [rects.previous[0] + nav / 2 - 13, navY - 13, 26, 26];
  rects.arrowNext = [rects.next[0] + nav / 2 - 13, navY - 13, 26, 26];
  const labels = {
    number: {
      text: 'TASK ' + String(options.taskNumber ?? 1).padStart(2, '0'),
      rect: [frameX + frameInset, frameY + 15, titleWidth, 16],
      fontSize: lerp(12, 13, q)
    }
  };
  const title = options.taskTitle ?? options.title ?? 'Reverse a String';
  const titleBox = [frameX + frameInset, frameY + 34, titleWidth, frameHeight - 48];
  labels.title = fitInBox(title, titleBox, lerp(22, 32, q), measure);
  const backWidth = lerp(132, 220, q);
  const backHeight = lerp(48, 56, q);
  const ventBandHeight = lerp(38, 44, q);
  const crestClearX = style === 'gothic' ? width / 2 - lerp(210, 320, q) / 2 - backWidth - 14 : width;
  const backX = Math.max(28, Math.min(frameX - lerp(12, 30, q), crestClearX));
  const backY = style === 'armor' ? frameY - ventBandHeight + 6 - backHeight : frameY - backHeight + 10 - 34 * q;
  rects.back = [backX, backY, backWidth, backHeight];
  hits.back = rects.back.slice();
  const fullBackText = options.allTasksLabel || 'All tasks';
  let backFont = lerp(15, 18, q);
  const crestWidth = style === 'gothic' ? lerp(210, 320, q) : lerp(118, 162, q);
  const crestHeight = style === 'gothic' ? crestWidth * 382 / 954 : crestWidth * 255 / 368;
  const crest = [width / 2 - crestWidth / 2, Math.max(4, frameY - crestHeight + 10), crestWidth, crestHeight];
  const themeCenterY = style === 'gothic' ? crest[1] + crestHeight * .73 : crest[1] + crestHeight * .46;
  rects.theme = [width / 2 - 22, themeCenterY - 22, 44, 44];
  rects.themeHousing = crest.slice();
  const decor = {
    q, frame: rects.title.slice(), crest,
    ventBandH: style === 'armor' ? ventBandHeight : undefined,
    towerW: style === 'gothic' ? lerp(68, 86, q) : lerp(42, 86, q),
    back: rects.back.slice(), outerY: frameY - 56, outerBottom: frameY + frameHeight + 18
  };
  let height = decor.outerBottom + (style === 'gothic' ? 32 : 18);

  if (width < 622) {
    const compact = getCompactLayout(Math.min(430, width), { ...options, style, mode: 'task', theme });
    const progress = smooth((width - 430) / 192);
    const shift = Math.max(0, (width - 430) / 2);
    const smallScale = Math.min(1, (width - 16) / 414);
    const shifted = rect => [rect[0] + shift, rect[1], rect[2], rect[3]];
    const art = compact.registeredArt;
    const source = style === 'gothic' ? [292, 333, 1514, 331] : [268, 273, 1637, 367];
    const x = project(source[0], art.xSource, art.xDestination) + shift;
    const y = project(source[1], art.ySource, art.yDestination);
    const baseFrame = [x, y, project(source[0] + source[2], art.xSource, art.xDestination) + shift - x,
      project(source[1] + source[3], art.ySource, art.yDestination) - y];
    const compactCrestHeight = (style === 'gothic' ? 70 : 60) * smallScale;
    const compactCrestWidth = style === 'gothic' ? compactCrestHeight * 954 / 382 : compactCrestHeight * 368 / 255;
    const baseCrest = [width / 2 - compactCrestWidth / 2,
      Math.max(4, compact.rects.theme[1] + 22 - compactCrestHeight * (style === 'gothic' ? .73 : .46)),
      compactCrestWidth, compactCrestHeight];
    for (const [control, arrow] of [['previous', 'arrowPrevious'], ['next', 'arrowNext']]) {
      rects[control] = mixRect(shifted(compact.rects[control]), rects[control], progress);
      const hit = hits[control] = rects[control].slice();
      const size = lerp(18, 26, progress);
      const centerY = hit[1] + hit[3] / 2;
      rects[arrow] = [hit[0] + hit[2] / 2 - size / 2, centerY - size / 2, size, size];
    }
    labels.number.rect = mixRect(shifted(compact.labels.number.rect), labels.number.rect, progress);
    labels.number.fontSize = lerp(compact.labels.number.fontSize, labels.number.fontSize, progress);
    const compactTowerWidth = (style === 'gothic' ? 304 : 280) * Math.min(414, width - 16) / (style === 'gothic' ? 2088 : 2137);
    decor.towerW = lerp(compactTowerWidth, decor.towerW, progress);
    decor.shoulderH = lerp(84 * smallScale, lerp(126, 182, q), progress);
    decor.ornamentW = lerp(70 * smallScale, 108, progress);
    rects.title = mixRect(baseFrame, rects.title, progress);
    decor.crest = mixRect(baseCrest, decor.crest, progress);
    rects.themeHousing = decor.crest.slice();
    rects.theme = mixRect(shifted(compact.rects.theme), rects.theme, progress);
    // Blend the painted Back plate and its hit area separately. The registered plate
    // can extend beyond its hit area.
    const originalBack = compact.registeredArt.backReplacement?.destination || compact.rects.back;
    rects.back = mixRect(shifted(originalBack), rects.back, progress);
    hits.back = mixRect(shifted(compact.hits.back), hits.back, progress);
    backFont = lerp(compact.labels.back.fontSize, backFont, progress);
    const box = mixRect(shifted(compact.labels.title.rect), labels.title.rect, progress);
    const preferred = lerp(compact.labels.title.fontSize, labels.title.fontSize, progress);
    labels.title = fitInBox(title, box, preferred, measure);
    height = lerp(compact.height, height, progress);
  }
  // The Armor crest stem extends into the frame at narrow widths. Reserve
  // its lower edge before placing the live task number and title.
  if (style === 'armor') {
    const number = labels.number.rect;
    const crest = decor.crest;
    const numberY = Math.max(number[1], crest[1] + crest[3] + 2);
    labels.number.rect = [number[0], numberY, number[2], number[3]];
    const titleY = Math.max(labels.title.rect[1], numberY + number[3] + 2);
    const titleBottom = rects.title[1] + rects.title[3] - 4;
    labels.title = fitInBox(title, [labels.title.rect[0], titleY, labels.title.rect[2], titleBottom - titleY], labels.title.fontSize, measure);
  }
  const back = rects.back;
  const icon = 16, gap = 8, pad = 12;
  const backText = !options.allTasksLabel && (width < 480 || measure(fullBackText, backFont, 'back') + icon + gap + pad * 2 > back[2]) ? 'Back' : fullBackText;
  while (backFont > 12 && measure(backText, backFont, 'back') > back[2] - pad * 2) backFont -= .25;
  const useIcon = back[2] >= measure(backText, backFont, 'back') + icon + gap + pad * 2;
  const labelWidth = Math.min(measure(backText, backFont, 'back'), back[2] - pad * 2);
  const groupWidth = labelWidth + (useIcon ? icon + gap : 0);
  const groupX = back[0] + (back[2] - groupWidth) / 2;
  const centerY = back[1] + back[3] / 2;
  if (useIcon) rects.backArrow = [groupX, centerY - icon / 2, icon, icon];
  labels.back = { text: backText, fullText: fullBackText, rect: [groupX + (useIcon ? icon + gap : 0), centerY - 18, labelWidth, 36], fontSize: backFont };
  decor.frame = rects.title.slice();
  decor.back = rects.back.slice();
  decor.outerY = rects.title[1] - 56;
  decor.outerBottom = rects.title[1] + rects.title[3] + 18;
  for (const [key, rect] of Object.entries(rects)) rects[key] = rounded(rect);
  for (const [key, hit] of Object.entries(hits)) hits[key] = rounded(hit);
  for (const label of Object.values(labels)) label.rect = rounded(label.rect);
  const anchor = {
    width, height, baseline: decor.frame[1] + decor.frame[3], centerX: width / 2,
    frame: rects.title.slice(), crest: rects.themeHousing.slice(), back: rects.back.slice(), theme: rects.theme.slice(),
    outerY: decor.outerY, outerBottom: decor.outerBottom
  };
  return {
    version: '10.9', width, height, availableWidth: Number(availableWidth), style, mode: 'task', theme,
    rects, hits, labels, text: labels, decor, anchor, artScale: 1, composition: 'modular',
    showTheme: false, appearanceLocation: 'external'
  };
}
