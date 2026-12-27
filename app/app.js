import { Cancelled, FileProblem, buildPdf, displaySize, drawPage, openFile, widthRatio } from './engine.js';

const $ = (id) => document.getElementById(id);
const plural = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`;

// ---- State -----------------------------------------------------------------

const sources = new Map(); // every file opened for the current document
let base = null; // the document being edited
let trayFiles = []; // files listed under "New scans"
let items = []; // the document's pages; replaced, never changed in place
let past = [];
let future = [];
let savedItems = null;
let armed = []; // scan pages that the next click will place
let armAnchor = null; // where a shift-click selection starts
let nextKey = 1;

const scanId = (scan) => `${scan.src}:${scan.index}`;
const sameScan = (a, b) => a.src === b.src && a.index === b.index;
const isNew = (item) => item.src !== base.id;
const allScans = () => trayFiles.flatMap((file) => file.sizes.map((_, index) => ({ src: file.id, index })));
const placedAt = (scan) => items.findIndex((item) => sameScan(item, scan));
const isDirty = () => base !== null && items !== savedItems;

function record(next) {
  past.push(items);
  future = [];
  items = next;
}

function commit(next) {
  record(next);
  render();
}

function undo() {
  if (!past.length) return;
  future.push(items);
  items = past.pop();
  rearm();
  render();
}

function redo() {
  if (!future.length) return;
  past.push(items);
  items = future.pop();
  rearm();
  render();
}

// Gets the next unplaced scan ready, so several can be placed click by click.
function rearm(after = null) {
  const scans = allScans();
  const start = after ? scans.findIndex((scan) => sameScan(scan, after)) + 1 : 0;
  const next = [...scans.slice(start), ...scans.slice(0, start)].find((scan) => placedAt(scan) < 0);
  armed = next ? [next] : [];
  armAnchor = next ?? null;
}

// ---- Edits -----------------------------------------------------------------

const newItem = (scan, was) => ({ key: `k${nextKey++}`, src: scan.src, index: scan.index, rot: 0, was });

function replaceFrom(position, scans = armed) {
  const placed = scans.slice(0, items.length - position);
  if (!placed.length) return;
  const next = items.slice();
  placed.forEach((scan, i) => {
    const old = items[position + i];
    const was = isNew(old) ? old.was : old;
    next[position + i] = { ...newItem(scan, was), key: old.key };
  });
  finishPlacing(next, placed.at(-1), scans.slice(placed.length));
}

function insertAt(position, scans = armed) {
  if (!scans.length) return;
  const next = items.slice();
  next.splice(position, 0, ...scans.map((scan) => newItem(scan, null)));
  finishPlacing(next, scans.at(-1), []);
}

function finishPlacing(next, last, left) {
  record(next);
  if (left.length) armed = left;
  else rearm(last);
  render();
}

function movePage(from, to) {
  if (to === from || to === from + 1) return;
  const next = items.slice();
  const [item] = next.splice(from, 1);
  next.splice(to > from ? to - 1 : to, 0, item);
  commit(next);
}

const rotate = (position) => commit(items.with(position, { ...items[position], rot: (items[position].rot + 90) % 360 }));

function remove(position) {
  if (items.length === 1) return toast('A PDF needs at least one page.');
  commit(items.toSpliced(position, 1));
}

function putBack(position) {
  record(items.with(position, { ...items[position].was, key: items[position].key }));
  rearm();
  render();
}

// ---- Opening files ---------------------------------------------------------

async function readFiles(files) {
  const opened = [];
  const problems = [];
  for (const file of files) {
    try {
      opened.push(await openFile(file, askPassword));
    } catch (error) {
      if (error instanceof Cancelled) continue;
      if (!(error instanceof FileProblem)) console.error(error);
      problems.push(error instanceof FileProblem ? error.message : `${file.name} couldn’t be opened.`);
    }
  }
  return { opened, problem: problems.join(' ') };
}

async function startWith(files) {
  $('start-problem').textContent = '';
  $('start-pick').disabled = true;
  const { opened, problem } = await readFiles(files);
  $('start-pick').disabled = false;
  if (!opened.length) {
    $('start-problem').textContent = problem;
    return;
  }
  const document_ = opened.reduce((a, b) => (b.sizes.length > a.sizes.length ? b : a));
  opened.forEach((source) => sources.set(source.id, source));
  base = document_;
  trayFiles = opened.filter((source) => source !== document_);
  items = base.sizes.map((_, index) => ({ key: `k${nextKey++}`, src: base.id, index, rot: 0, was: null }));
  savedItems = items;
  past = [];
  future = [];
  rearm();
  $('start').hidden = true;
  $('work').hidden = false;
  render();
  lookForMatches();
  if (problem) toast(problem);
}

// `place` says what to do when a file is dropped on a page or between pages.
async function addScans(files, place = null) {
  const { opened, problem } = await readFiles(files);
  if (opened.length) {
    opened.forEach((source) => sources.set(source.id, source));
    trayFiles = [...trayFiles, ...opened];
    const scans = opened.flatMap((file) => file.sizes.map((_, index) => ({ src: file.id, index })));
    if (place && scans.length === 1) {
      place(scans);
    } else {
      armed = [scans[0]];
      armAnchor = scans[0];
      render();
    }
    lookForMatches();
  }
  if (problem) toast(problem);
}

function removeTrayFile(file) {
  trayFiles = trayFiles.filter((other) => other !== file);
  armed = armed.filter((scan) => scan.src !== file.id);
  if (!armed.length) rearm();
  render();
}

function closeDocument() {
  for (const source of sources.values()) source.pdf.loadingTask.destroy();
  for (const picture of pictures.values()) picture.then(URL.revokeObjectURL, () => {});
  matcher?.worker.terminate();
  matcher = null;
  matches.clear();
  sources.clear();
  pictures.clear();
  cards.clear();
  $('grid').replaceChildren();
  base = null;
  trayFiles = [];
  items = [];
  armed = [];
  $('work').hidden = true;
  $('start').hidden = false;
  document.title = 'Passport Keeper';
}

function pickFiles(then) {
  const picker = $('picker');
  picker.value = '';
  picker.onchange = () => picker.files.length && then([...picker.files]);
  picker.click();
}

// ---- Pictures --------------------------------------------------------------

const pictures = new Map();

function picture(page, box) {
  const key = `${scanId(page)}:${page.rot ?? 0}:${box.w}`;
  if (!pictures.has(key)) {
    const drawing = drawPage(sources.get(page.src), page.index, page.rot ?? 0, box);
    drawing.catch((error) => {
      pictures.delete(key);
      console.error(error);
    });
    pictures.set(key, drawing);
  }
  return pictures.get(key);
}

const thumbBox = { w: 600, h: 900 };
const wanted = new WeakMap(); // which page each sheet should be showing

// Draws thumbnails only once they are near the visible part of the window.
const nearby = new IntersectionObserver((entries) => {
  for (const { isIntersecting, target } of entries) {
    if (!isIntersecting) continue;
    nearby.unobserve(target);
    fillSheet(target);
  }
}, { rootMargin: '600px' });

async function fillSheet(sheet) {
  const page = wanted.get(sheet);
  const url = await picture(page, thumbBox).catch(() => null);
  if (wanted.get(sheet) !== page || !url) return;
  const image = new Image();
  image.alt = '';
  image.draggable = false;
  image.src = url;
  await image.decode().catch(() => {});
  if (wanted.get(sheet) === page) sheet.replaceChildren(image);
}

function showPage(sheet, page) {
  const now = wanted.get(sheet);
  if (now && sameScan(now, page) && (now.rot ?? 0) === (page.rot ?? 0)) return;
  wanted.set(sheet, page);
  const { w, h } = displaySize(sources.get(page.src), page.index, page.rot);
  sheet.style.aspectRatio = `${w} / ${h}`;
  nearby.unobserve(sheet);
  nearby.observe(sheet);
}

// ---- Suggesting pages ------------------------------------------------------

const MOST_PAGES_TO_MATCH = 100;

let matcher = null; // { worker, ready } for the open document
const matches = new Map(); // scan id -> 'looking', a page index, or null for "not sure"

async function lookForMatches() {
  if (base.sizes.length < 2 || base.sizes.length > MOST_PAGES_TO_MATCH) return;
  const waiting = allScans().filter((scan) => !matches.has(scanId(scan)));
  if (!waiting.length) return;
  matcher ??= startMatcher();
  const mine = matcher;
  waiting.forEach((scan) => matches.set(scanId(scan), 'looking'));
  showMatches();
  try {
    await mine.ready;
    for (const scan of waiting) {
      const drawn = await greyPicture(scan);
      if (matcher !== mine) return; // another document was opened meanwhile
      mine.worker.postMessage({ scan: scanId(scan), ...drawn }, [drawn.grey.buffer]);
    }
  } catch (error) {
    if (matcher === mine) stopLooking(error);
  }
}

function startMatcher() {
  const worker = new Worker(new URL('./match-worker.js', import.meta.url), { type: 'module' });
  const mine = { worker };
  worker.onmessage = ({ data }) => {
    matches.set(data.scan, data.page);
    showMatches();
  };
  worker.onerror = (event) => { if (matcher === mine) stopLooking(event.message); };
  mine.ready = (async () => {
    const { id, sizes } = base;
    for (let index = 0; index < sizes.length; index++) {
      const page = await greyPicture({ src: id, index });
      worker.postMessage({ page: index, ...page }, [page.grey.buffer]);
    }
  })();
  return mine;
}

// Suggestions are a bonus: without them, everything else still works.
function stopLooking(error) {
  console.error('Matching stopped:', error);
  for (const [scan, found] of matches) if (found === 'looking') matches.set(scan, null);
  showMatches();
}

async function greyPicture(page) {
  const image = new Image();
  image.src = await picture(page, thumbBox);
  await image.decode();
  const scale = Math.min(1, 720 / Math.max(image.naturalWidth, image.naturalHeight));
  const [width, height] = [image.naturalWidth, image.naturalHeight].map((side) => Math.round(side * scale));
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext('2d', { willReadFrequently: true });
  context.drawImage(image, 0, 0, width, height);
  const { data } = context.getImageData(0, 0, width, height);
  const grey = new Uint8Array(width * height);
  for (let i = 0; i < grey.length; i++) grey[i] = 0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2];
  return { grey, width, height };
}

// Where the matching page is now, or -1 if there is no match or it was removed.
function matchPosition(scan) {
  const index = matches.get(scanId(scan));
  if (typeof index !== 'number') return -1;
  return items.findIndex((item) => (isNew(item) ? item.was : item)?.index === index);
}

// Only changes labels and marks, so it can't interrupt a click or a drag.
function showMatches() {
  const suggested = armed.length === 1 ? matchPosition(armed[0]) : -1;
  items.forEach((item, i) => cards.get(item.key).classList.toggle('suggested', i === suggested));
  document.querySelectorAll('.scan').forEach((card) => {
    card.querySelector('.foot').textContent = scanLabel(scanFrom(card));
  });
  $('guide').textContent = guideText();
  $('guide-compare').hidden = suggested < 0;
  $('guide-compare').textContent = `Compare with page ${suggested + 1}`;
  $('guide-compare').onclick = () => openViewer(suggested);
}

function scanLabel(scan) {
  const placed = placedAt(scan);
  if (placed >= 0) return `Now page ${placed + 1}`;
  if (matches.get(scanId(scan)) === 'looking') return 'Finding its page…';
  const match = matchPosition(scan);
  if (match >= 0) return `Looks like page ${match + 1}`;
  return armed.some((other) => sameScan(other, scan)) ? 'Ready to place' : `Scan ${scan.index + 1}`;
}

// ---- Drawing the workspace -------------------------------------------------

const icons = {
  view: '<circle cx="8" cy="8" r="5"/><path d="M12 12l5 5"/>',
  rotate: '<path d="M16 10a6 6 0 1 1-2-4.5"/><path d="M14.5 2v4h-4"/>',
  back: '<path d="M7 4L3 8l4 4"/><path d="M3 8h9a4 4 0 0 1 0 8H9"/>',
  remove: '<path d="M5 5l10 10M15 5L5 15"/>',
};

function element(html) {
  const template = document.createElement('template');
  template.innerHTML = html.trim();
  return template.content.firstElementChild;
}

const cards = new Map();

function makeCard(key) {
  const tool = (name) => `<button type="button" data-tool="${name}"><svg viewBox="0 0 20 20" aria-hidden="true">${icons[name]}</svg></button>`;
  const card = element(`
    <li class="card" draggable="true">
      <button type="button" class="slot"><span>+</span></button>
      <div class="sheet" role="button" tabindex="0"></div>
      <div class="foot">
        <span class="num"></span><span class="tag"></span>
        <span class="tools">${['view', 'rotate', 'back', 'remove'].map(tool).join('')}</span>
      </div>
    </li>`);
  card.dataset.key = key;
  return card;
}

const endSlot = element('<li class="end"><button type="button" class="slot"><span>+</span></button></li>');

const positionOf = (card) => items.findIndex((item) => item.key === card.dataset.key);

function render() {
  const grid = $('grid');
  const keys = new Set(items.map((item) => item.key));
  for (const [key, card] of cards) {
    if (!keys.has(key)) {
      card.remove();
      cards.delete(key);
    }
  }
  items.forEach((item, i) => {
    if (!cards.has(item.key)) cards.set(item.key, makeCard(item.key));
    const card = cards.get(item.key);
    if (grid.children[i] !== card) grid.insertBefore(card, grid.children[i] ?? null);
    updateCard(card, item, i);
  });
  if (grid.lastElementChild !== endSlot) grid.append(endSlot);
  label(endSlot.firstElementChild, 'Add at the end');

  renderTray();
  document.body.classList.toggle('placing', armed.length > 0);
  showMatches();
  $('doc-name').textContent = base.name;
  $('doc-count').textContent = plural(items.length, 'page') + (isDirty() ? ', not saved yet' : '');
  document.title = `${isDirty() ? '• ' : ''}${base.name}`;
  $('undo').disabled = !past.length;
  $('redo').disabled = !future.length;
  $('save').disabled = !isDirty();
  clearTargets();
}

function updateCard(card, item, i) {
  const number = i + 1;
  const [slot, sheet, foot] = card.children;
  const replaced = isNew(item) && item.was;
  const tag = replaced ? 'Replaced' : isNew(item) ? 'Added' : item.rot ? 'Rotated' : '';
  card.classList.toggle('is-new', isNew(item));
  showPage(sheet, item);
  sheet.setAttribute('aria-label', `Page ${number}${tag && `, ${tag.toLowerCase()}`}`);
  foot.querySelector('.num').textContent = number;
  foot.querySelector('.tag').textContent = tag;
  label(slot, `Add before page ${number}`);
  label(foot.querySelector('[data-tool=view]'), `Look closely at page ${number}`);
  label(foot.querySelector('[data-tool=rotate]'), `Rotate page ${number}`);
  label(foot.querySelector('[data-tool=remove]'), `Remove page ${number}`);
  const back = foot.querySelector('[data-tool=back]');
  label(back, `Put the old page ${number} back`);
  back.hidden = !replaced;
}

function label(button, text) {
  button.title = text;
  button.setAttribute('aria-label', text);
}

function guideText() {
  if (armed.length > 1) return `Click the first of the ${armed.length} pages to replace, or a + between pages to add them there.`;
  if (armed.length === 1) {
    const [scan] = armed;
    const match = matchPosition(scan);
    if (match >= 0) return `${scanName(scan)} looks like page ${match + 1}. Click that page to replace it, or pick another.`;
    const unsure = matches.get(scanId(scan)) === null ? 'No clear match found. ' : '';
    return `${unsure}Click the page that ${scanName(scan)} replaces, or a + between pages to add it there.`;
  }
  if (!trayFiles.length) return 'Add a new scan on the right, then click the page it replaces.';
  if (allScans().every((scan) => placedAt(scan) >= 0)) return 'Every scan is placed. Look over the pages, then save.';
  return 'Pick a scan on the right to place it.';
}

function scanName({ src, index }) {
  const source = sources.get(src);
  return source.sizes.length === 1 ? source.name : `${source.name} page ${index + 1}`;
}

function renderTray() {
  const focused = document.activeElement?.closest?.('.scan')?.dataset.id;
  $('tray-empty').hidden = trayFiles.length > 0;
  $('tray').replaceChildren(...trayFiles.map((file) => {
    const section = element(`
      <section class="file">
        <div class="file-head"><span></span><button type="button">Remove</button></div>
        <ul class="scans"></ul>
      </section>`);
    section.querySelector('span').textContent = file.name;
    section.querySelector('span').title = file.name;
    const removeButton = section.querySelector('button');
    label(removeButton, `Remove ${file.name} from this list`);
    removeButton.onclick = () => removeTrayFile(file);
    const list = section.querySelector('ul');
    list.classList.toggle('single', file.sizes.length === 1);
    list.append(...file.sizes.map((_, index) => makeScan({ src: file.id, index })));
    return section;
  }));
  if (focused) $('tray').querySelector(`[data-id="${focused}"] .sheet`)?.focus();
}

function makeScan(scan) {
  const position = placedAt(scan);
  const isArmed = armed.some((other) => sameScan(other, scan));
  const card = element(`
    <li class="scan" draggable="true">
      <div class="sheet" role="button" tabindex="0"></div>
      <div class="foot"></div>
    </li>`);
  card.dataset.id = scanId(scan);
  card.classList.toggle('armed', isArmed);
  card.classList.toggle('used', position >= 0);
  const [sheet] = card.children;
  showPage(sheet, scan);
  sheet.setAttribute('aria-pressed', isArmed);
  sheet.setAttribute('aria-label', `Scan page ${scan.index + 1}`);
  return card;
}

const scanFrom = (card) => {
  const [src, index] = card.dataset.id.split(':');
  return { src, index: Number(index) };
};

function chooseScan(scan, event) {
  const already = armed.some((other) => sameScan(other, scan));
  if (event.shiftKey && armAnchor) {
    const scans = allScans();
    const ends = [armAnchor, scan].map((end) => scans.findIndex((other) => sameScan(other, end)));
    armed = scans.slice(Math.min(...ends), Math.max(...ends) + 1);
  } else {
    if (event.metaKey || event.ctrlKey) {
      armed = already ? armed.filter((other) => !sameScan(other, scan)) : [...armed, scan];
    } else {
      armed = already && armed.length === 1 ? [] : [scan];
    }
    armAnchor = scan;
  }
  render();
}

// ---- Clicking and keys in the workspace ------------------------------------

function showTargets(position, count) {
  clearTargets();
  items.slice(position, position + count).forEach((item) => {
    const card = cards.get(item.key);
    card.classList.add('targeted');
    card.querySelector('.sheet').dataset.hint = 'Replace this page';
  });
}

function clearTargets() {
  document.querySelectorAll('.targeted').forEach((node) => node.classList.remove('targeted'));
}

const slotPosition = (slot) => (slot.parentElement === endSlot ? items.length : positionOf(slot.parentElement));

$('grid').addEventListener('click', (event) => {
  const slot = event.target.closest('.slot');
  if (slot) return insertAt(slotPosition(slot));
  const card = event.target.closest('.card');
  if (!card) return;
  const position = positionOf(card);
  const tool = event.target.closest('[data-tool]')?.dataset.tool;
  if (tool) return { view: openViewer, rotate, back: putBack, remove }[tool](position);
  if (event.target.closest('.sheet')) armed.length ? replaceFrom(position) : openViewer(position);
});

$('grid').addEventListener('mouseover', (event) => {
  const sheet = event.target.closest('.card .sheet');
  if (sheet && armed.length) showTargets(positionOf(sheet.parentElement), armed.length);
  else clearTargets();
});
$('grid').addEventListener('mouseleave', clearTargets);

$('tray').addEventListener('click', (event) => {
  const card = event.target.closest('.scan');
  if (card && event.target.closest('.sheet')) chooseScan(scanFrom(card), event);
});

document.addEventListener('keydown', (event) => {
  if (!base) return;
  if (event.target.matches('.sheet') && (event.key === 'Enter' || event.key === ' ')) {
    event.preventDefault();
    event.target.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: event.shiftKey, metaKey: event.metaKey }));
    return;
  }
  const typing = event.target.matches('input');
  const dialogOpen = document.querySelector('dialog[open]');
  if (event.metaKey || event.ctrlKey) {
    const key = event.key.toLowerCase();
    if (key === 's') {
      event.preventDefault();
      if (!dialogOpen && isDirty()) openSaveDialog();
    } else if (key === 'z' && !typing && (!dialogOpen || $('viewer').open)) {
      event.preventDefault();
      event.shiftKey ? redo() : undo();
      if ($('viewer').open) renderViewer();
    }
  } else if ($('viewer').open) {
    if (event.key === 'ArrowLeft') stepViewer(-1);
    if (event.key === 'ArrowRight') stepViewer(1);
  } else if (event.key === 'Escape' && !dialogOpen && armed.length) {
    armed = [];
    render();
  }
});

// ---- Dragging --------------------------------------------------------------

let drag = null; // { scans } or { from } while something of ours is dragged

document.addEventListener('dragstart', (event) => {
  const scanCard = event.target.closest?.('.scan');
  const pageCard = event.target.closest?.('.card');
  if (!scanCard && !pageCard) return;
  if (scanCard) {
    const scan = scanFrom(scanCard);
    drag = { scans: armed.some((other) => sameScan(other, scan)) ? armed : [scan] };
  } else {
    drag = { from: positionOf(pageCard) };
  }
  event.dataTransfer.effectAllowed = scanCard ? 'copy' : 'move';
  event.dataTransfer.setData('text/plain', ''); // Firefox won't drag without it
  event.dataTransfer.setDragImage((scanCard ?? pageCard).querySelector('.sheet'), 40, 40);
  // Changing the page during dragstart itself cancels the drag in Chrome.
  setTimeout(() => document.body.classList.add(scanCard ? 'placing' : 'moving'));
});

document.addEventListener('dragend', endDrag);

function endDrag() {
  drag = null;
  clearTargets();
  document.querySelectorAll('.file-over').forEach((node) => node.classList.remove('file-over'));
  document.body.classList.remove('moving');
  document.body.classList.toggle('placing', armed.length > 0);
}

// Works out what a drop at this spot would do, and marks it on screen.
function dropAction(event) {
  const bringingFiles = event.dataTransfer.types.includes('Files');
  if (!drag && !bringingFiles) return null;
  const slot = event.target.closest?.('.slot');
  const card = event.target.closest?.('.card');

  if (drag && 'from' in drag) {
    if (!card && !slot) return null;
    let to = slot ? slotPosition(slot) : positionOf(card);
    if (!slot) {
      const { left, width } = card.getBoundingClientRect();
      if (event.clientX > left + width / 2) to += 1;
    }
    return {
      mark: () => ($('grid').children[to].querySelector('.slot')).classList.add('targeted'),
      run: () => movePage(drag.from, to),
    };
  }

  const count = drag ? drag.scans.length : 1;
  const place = (action) => (drag ? () => action(drag.scans) : () => addScans([...event.dataTransfer.files], action));
  if (slot) {
    const to = slotPosition(slot);
    return { mark: () => slot.classList.add('targeted'), run: place((scans) => insertAt(to, scans)) };
  }
  if (card) {
    const position = positionOf(card);
    return { mark: () => showTargets(position, count), run: place((scans) => replaceFrom(position, scans)) };
  }
  if (drag) return null;
  if (!base) return { mark: () => $('start-drop').classList.add('file-over'), run: () => startWith([...event.dataTransfer.files]) };
  return { mark: () => $('tray-panel').classList.add('file-over'), run: () => addScans([...event.dataTransfer.files]) };
}

document.addEventListener('dragover', (event) => {
  // Always claimed, so that a stray drop never makes the browser leave the page.
  event.preventDefault();
  clearTargets();
  document.querySelectorAll('.file-over').forEach((node) => node.classList.remove('file-over'));
  const action = document.querySelector('dialog[open]') ? null : dropAction(event);
  event.dataTransfer.dropEffect = !action ? 'none' : drag && 'from' in drag ? 'move' : 'copy';
  if (event.dataTransfer.types.includes('Files') && base) document.body.classList.add('placing');
  action?.mark();
});

document.addEventListener('drop', (event) => {
  event.preventDefault();
  const action = document.querySelector('dialog[open]') ? null : dropAction(event);
  action?.run();
  endDrag();
});

document.addEventListener('dragleave', (event) => {
  if (!event.relatedTarget && !drag) endDrag();
});

// ---- Looking closely -------------------------------------------------------

let viewing = 0;

function openViewer(position) {
  viewing = position;
  renderViewer();
  $('viewer').showModal();
}

function stepViewer(by) {
  viewing = Math.min(items.length - 1, Math.max(0, viewing + by));
  renderViewer();
}

function renderViewer() {
  viewing = Math.min(viewing, items.length - 1);
  const item = items[viewing];
  const number = viewing + 1;
  const action = $('view-action');
  let panes;
  if (isNew(item) && item.was) {
    panes = [pane('Before', item.was), pane(`Now: ${scanName(item)}`, item, true)];
    action.textContent = 'Put the old page back';
    action.onclick = () => { putBack(viewing); renderViewer(); };
  } else if (armed.length) {
    panes = [pane(`Page ${number}`, item, isNew(item)), pane(`New scan: ${scanName(armed[0])}`, { ...armed[0], rot: 0 }, true)];
    action.textContent = 'Replace this page';
    action.onclick = () => { replaceFrom(viewing, armed.slice(0, 1)); renderViewer(); };
  } else {
    panes = [pane(`Page ${number}`, item, isNew(item))];
  }
  action.hidden = panes.length < 2;
  action.classList.toggle('primary', !item.was);
  $('view-title').textContent = `Page ${number} of ${items.length}`;
  $('view-prev').disabled = viewing === 0;
  $('view-next').disabled = viewing === items.length - 1;
  $('panes').replaceChildren(...panes);
}

function pane(title, page, fresh = false) {
  const node = element('<div class="pane"><p class="pane-title"></p><div class="pane-body"></div></div>');
  node.classList.toggle('is-new', fresh);
  node.querySelector('p').textContent = title;
  const body = node.querySelector('div');
  picture(page, { w: 1800, h: 2400 }).then((url) => {
    const image = new Image();
    image.alt = title;
    image.title = 'Click to zoom';
    image.src = url;
    image.onclick = (event) => {
      const { offsetX, offsetY, target } = event;
      const [x, y] = [offsetX / target.clientWidth, offsetY / target.clientHeight];
      if (body.classList.toggle('zoomed')) {
        body.scrollTo(x * target.clientWidth - body.clientWidth / 2, y * target.clientHeight - body.clientHeight / 2);
      }
    };
    body.append(image);
  }, () => { body.textContent = 'This page couldn’t be drawn.'; });
  return node;
}

$('view-prev').onclick = () => stepViewer(-1);
$('view-next').onclick = () => stepViewer(1);
$('view-close').onclick = () => $('viewer').close();

// ---- Saving ----------------------------------------------------------------

function openSaveDialog() {
  const replaced = items.flatMap((item, i) => (isNew(item) && item.was ? [i + 1] : []));
  const added = items.filter((item) => isNew(item) && !item.was).length;
  const originals = new Set(items.map((item) => (isNew(item) ? item.was : item)?.index));
  const removed = base.sizes.length - originals.size + (originals.has(undefined) ? 1 : 0);
  const lines = [
    replaced.length && `Replaced: page ${replaced.join(', ')}`,
    added && `Added: ${plural(added, 'page')}`,
    removed && `Removed: ${plural(removed, 'page')}`,
    `${plural(items.length, 'page')} in total`,
  ].filter(Boolean);
  $('save-summary').replaceChildren(...lines.map((text) => Object.assign(document.createElement('li'), { textContent: text })));

  $('save-name').value = datedName(base.name);
  $('save-password').value = base.password ?? '';
  $('save-password-note').textContent = base.password
    ? 'Filled in with the document’s current password. Clear it to save without one.'
    : 'Anyone opening the file will need it.';

  const resized = items.filter((item) => isNew(item) && item.was && Math.abs(widthRatio(base, sources, item) - 1) > 0.02);
  $('save-match-row').hidden = !resized.length;
  if (resized.length) {
    const [first] = resized;
    const size = (page) => {
      const { w, h } = displaySize(sources.get(page.src), page.index, page.rot);
      return [w, h].map((points) => Math.round((points / 72) * 25.4)).join(' × ');
    };
    $('save-match-note').textContent = `Page ${items.indexOf(first) + 1} is ${size(first)} mm and was ${size(first.was)} mm. Scaling keeps full image quality.`;
  }
  $('save-problem').textContent = '';
  $('save-dialog').showModal();
  $('save-name').focus();
}

// passport.pdf and passport-2026-03-01.pdf both become passport-<today>.pdf
function datedName(name) {
  const stem = name.replace(/\.[^.]+$/, '').replace(/[-_ ]\d{4}-\d{2}-\d{2}$/, '');
  const now = new Date();
  const today = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
  return `${stem}-${today}.pdf`;
}

$('save-form').onsubmit = async (event) => {
  event.preventDefault();
  const name = $('save-name').value.trim().replace(/(\.pdf)?$/i, '.pdf');
  const saving = items;
  $('save-problem').textContent = '';
  $('save-go').disabled = true;
  $('save-go').textContent = 'Saving…';
  let target = null;
  try {
    // Chrome can ask where to save, but only straight after the click.
    // Firefox and Safari save to the usual downloads folder.
    if (window.showSaveFilePicker) {
      target = await window.showSaveFilePicker({
        suggestedName: name,
        types: [{ description: 'PDF', accept: { 'application/pdf': ['.pdf'] } }],
      });
    }
    const bytes = await buildPdf({
      base,
      sources,
      items: saving,
      password: $('save-password').value,
      matchWidth: !$('save-match-row').hidden && $('save-match').checked,
    });
    if (target) {
      const stream = await target.createWritable();
      await stream.write(bytes);
      await stream.close();
    } else {
      download(bytes, name);
    }
    savedItems = saving;
    $('save-dialog').close();
    render();
    const size = `${(bytes.length / 1e6).toFixed(1)} MB`;
    toast(target ? `Saved ${target.name} (${size}).` : `Saved ${name} (${size}) to your browser’s downloads folder.`);
  } catch (error) {
    if (error.name !== 'AbortError') { // AbortError: the save window was cancelled
      console.error(error);
      $('save-problem').textContent = `The PDF couldn’t be saved. Your original file is untouched. (${error.message})`;
      if (target && (await target.getFile()).size === 0) await target.remove?.();
    }
  } finally {
    $('save-go').disabled = false;
    $('save-go').textContent = 'Save';
  }
};

function download(bytes, name) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
}

// ---- Small dialogs and messages --------------------------------------------

document.querySelectorAll('[data-close]').forEach((button) => {
  button.onclick = () => button.closest('dialog').close();
});

function askPassword(name, wasWrong) {
  const dialog = $('password-dialog');
  $('password-text').textContent = `${name} is protected.`;
  $('password-problem').textContent = wasWrong ? 'That password didn’t work. Try again.' : '';
  $('password-input').value = '';
  dialog.showModal();
  return new Promise((resolve) => {
    let answer = null;
    $('password-form').onsubmit = (event) => {
      event.preventDefault();
      answer = $('password-input').value;
      dialog.close();
    };
    dialog.addEventListener('close', () => resolve(answer), { once: true });
  });
}

let toastTimer;
function toast(message) {
  $('toast').textContent = message;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 8000);
}

$('undo').onclick = undo;
$('redo').onclick = redo;
$('save').onclick = openSaveDialog;
$('add-scans').onclick = () => pickFiles(addScans);
$('start-pick').onclick = () => pickFiles(startWith);
$('open-other').onclick = () => (isDirty() ? $('discard-dialog').showModal() : closeDocument());
$('discard-form').onsubmit = (event) => {
  event.preventDefault();
  $('discard-dialog').close();
  closeDocument();
};

window.addEventListener('beforeunload', (event) => {
  if (isDirty()) event.preventDefault();
});
