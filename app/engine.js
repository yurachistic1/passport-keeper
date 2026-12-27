// Opening, drawing and rebuilding PDFs. No interface code in here.
//
// A "source" is an opened file. An "item" is one page of the document being
// edited:
//   { key, src, index, rot, was }
//   src, index  which page of which source it shows
//   rot         extra clockwise rotation in degrees
//   was         the original item it replaced, or null

import * as pdfjs from './vendor/pdfjs/pdf.min.mjs';
import {
  PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRef, PDFStream, degrees,
} from './vendor/pdf-lib/pdf-lib.esm.min.js';

const vendor = new URL('./vendor/pdfjs/', import.meta.url).href;
pdfjs.GlobalWorkerOptions.workerSrc = `${vendor}pdf.worker.min.mjs`;

const A4 = { short: 595.28, long: 841.89 };
const INHERITED = ['Resources', 'MediaBox', 'CropBox', 'Rotate'].map((n) => PDFName.of(n));
const BOXES = ['MediaBox', 'CropBox', 'BleedBox', 'TrimBox', 'ArtBox'].map((n) => PDFName.of(n));

export class FileProblem extends Error {}
export class Cancelled extends Error {}

let nextId = 1;

// ---- Opening ---------------------------------------------------------------

export async function openFile(file, askPassword) {
  let bytes = new Uint8Array(await file.arrayBuffer());
  const kind = sniff(bytes);
  if (kind === 'heic') {
    throw new FileProblem(`${file.name} is a HEIC photo, which browsers can’t read. Open it in Preview, choose File > Export, and save it as PDF or JPEG.`);
  }
  if (!kind) throw new FileProblem(`${file.name} isn’t a PDF, JPEG or PNG.`);
  if (kind !== 'pdf') bytes = await imageToPdf(bytes, kind);

  const { pdf, password } = await openForViewing(file.name, bytes, askPassword);
  try {
    const lib = await openForEditing(file.name, bytes, password);
    if (lib.getPageCount() !== pdf.numPages) {
      throw new FileProblem(`${file.name} looks damaged: its page count doesn’t add up. Open it in Preview, export it as a new PDF, and use that.`);
    }
    const sizes = [];
    for (let n = 1; n <= pdf.numPages; n++) {
      const { width, height } = (await pdf.getPage(n)).getViewport({ scale: 1 });
      sizes.push({ w: width, h: height });
    }
    return { id: `s${nextId++}`, name: file.name, bytes, password, pdf, lib, sizes };
  } catch (error) {
    pdf.loadingTask.destroy();
    throw error;
  }
}

function sniff(bytes) {
  const text = (from, to) => String.fromCharCode(...bytes.subarray(from, to));
  if (text(0, 1024).includes('%PDF-')) return 'pdf';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg';
  if (text(1, 4) === 'PNG') return 'png';
  if (text(4, 8) === 'ftyp' && /^(hei|hev|mif|msf)/.test(text(8, 12))) return 'heic';
  return null;
}

async function openForViewing(name, bytes, askPassword) {
  let password;
  let cancelled = false;
  const task = pdfjs.getDocument({
    data: bytes.slice(), // the viewer takes ownership of what it is given
    password,
    cMapUrl: `${vendor}cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${vendor}standard_fonts/`,
    wasmUrl: `${vendor}wasm/`,
    iccUrl: `${vendor}iccs/`,
  });
  task.onPassword = async (answer, reason) => {
    const wrong = reason === pdfjs.PasswordResponses.INCORRECT_PASSWORD;
    password = askPassword ? await askPassword(name, wrong) : null;
    if (password === null) {
      cancelled = true;
      answer(new Error('cancelled'));
    } else {
      answer(password);
    }
  };
  try {
    return { pdf: await task.promise, password };
  } catch (error) {
    task.destroy();
    if (cancelled) throw new Cancelled();
    console.error(error);
    throw new FileProblem(`${name} couldn’t be opened. The file may be damaged.`);
  }
}

async function openForEditing(name, bytes, password) {
  try {
    // Files with editing restrictions open with an empty password.
    return await PDFDocument.load(bytes, { password: password ?? '', updateMetadata: false });
  } catch (error) {
    console.error(error);
    throw new FileProblem(`${name} can be viewed but not edited. Open it in Preview, export it as a new PDF, and use that.`);
  }
}

async function imageToPdf(bytes, kind) {
  const doc = await PDFDocument.create();
  const image = kind === 'jpg' ? await doc.embedJpg(bytes) : await doc.embedPng(bytes);
  const [short, long] = [image.width, image.height].sort((a, b) => a - b);
  const scale = Math.min(A4.short / short, A4.long / long);
  const size = { width: image.width * scale, height: image.height * scale };
  const page = doc.addPage([size.width, size.height]);
  page.drawImage(image, { x: 0, y: 0, ...size });
  if (kind === 'jpg') page.setRotation(degrees(photoRotation(bytes)));
  return doc.save();
}

// Phones store photos sideways plus a note saying which way is up (EXIF).
function photoRotation(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  try {
    let at = 2;
    while (view.getUint8(at) === 0xff && view.getUint8(at + 1) !== 0xda) {
      const isExif = view.getUint8(at + 1) === 0xe1 && view.getUint32(at + 4) === 0x45786966;
      if (!isExif) {
        at += 2 + view.getUint16(at + 2);
        continue;
      }
      const tiff = at + 10;
      const little = view.getUint16(tiff) === 0x4949;
      const directory = tiff + view.getUint32(tiff + 4, little);
      const count = view.getUint16(directory, little);
      for (let i = 0; i < count; i++) {
        const entry = directory + 2 + i * 12;
        if (view.getUint16(entry, little) === 0x0112) {
          return { 3: 180, 6: 90, 8: 270 }[view.getUint16(entry + 8, little)] ?? 0;
        }
      }
      return 0;
    }
  } catch {
    // Cut-off or odd EXIF data: treat the photo as upright.
  }
  return 0;
}

// ---- Drawing ---------------------------------------------------------------

export function displaySize(source, index, rot = 0) {
  const { w, h } = source.sizes[index];
  return rot % 180 ? { w: h, h: w } : { w, h };
}

// Draws a page to fit inside a box of device pixels and returns an image URL.
export async function drawPage(source, index, rot, box) {
  const page = await source.pdf.getPage(index + 1);
  const rotation = (page.rotate + rot) % 360;
  const natural = page.getViewport({ scale: 1, rotation });
  const scale = Math.min(box.w / natural.width, box.h / natural.height);
  const viewport = page.getViewport({ scale, rotation });
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(viewport.width));
  canvas.height = Math.max(1, Math.round(viewport.height));
  await page.render({ canvas, viewport }).promise;
  page.cleanup();
  const blob = await new Promise((done) => canvas.toBlob(done));
  canvas.width = canvas.height = 0; // frees the memory straight away
  return URL.createObjectURL(blob);
}

// ---- Rebuilding ------------------------------------------------------------

// Edits a fresh copy of the original, so untouched pages, bookmarks and links
// stay exactly as they were. Scans are moved across as they are, never
// recompressed.
export async function buildPdf({ base, sources, items, password, matchWidth }) {
  const doc = await openForEditing(base.name, base.bytes, base.password);
  const { context, catalog } = doc;

  const original = doc.getPages().map(({ ref, node }) => ({ ref, node }));
  for (const { node } of original) {
    for (const name of INHERITED) {
      const value = node.getInheritableAttribute(name);
      if (value && !node.get(name)) node.set(name, value);
    }
  }

  const copies = await copyIncoming(doc, base, sources, items);
  const root = catalog.Pages();
  const rootRef = catalog.get(PDFName.of('Pages'));

  const refs = items.map((item) => {
    let ref;
    let node;
    if (item.src === base.id) {
      ({ ref, node } = original[item.index]);
    } else {
      const page = copies.get(item);
      ({ ref, node } = page);
      if (item.was) {
        if (matchWidth) scalePage(page, widthRatio(base, sources, item));
        // Take over the old page's place, so bookmarks and links to it work.
        context.delete(ref);
        ref = original[item.was.index].ref;
        context.assign(ref, node);
      }
    }
    if (item.rot) {
      const turned = node.Rotate()?.asNumber() ?? 0;
      node.set(PDFName.of('Rotate'), PDFNumber.of((((turned + item.rot) % 360) + 360) % 360));
    }
    node.set(PDFName.of('Parent'), rootRef);
    return ref;
  });

  const kept = new Set(refs);
  for (const { ref } of original) if (!kept.has(ref)) context.delete(ref);

  root.set(PDFName.of('Kids'), context.obj(refs));
  root.set(PDFName.of('Count'), PDFNumber.of(refs.length));
  for (const name of INHERITED) root.delete(name);

  doc.setModificationDate(new Date());
  if (password) protect(doc, password);
  removeLeftovers(context);

  const bytes = await doc.save({ updateFieldAppearances: false, addDefaultPage: false });
  await check(bytes, password, items.length);
  return bytes;
}

// Copies every page that comes from another file. Pages copied together share
// their fonts and images; a page used twice needs a second round, because two
// uses of it must not share the parts that get rotated or scaled.
async function copyIncoming(doc, base, sources, items) {
  const copies = new Map();
  let waiting = items.filter((item) => item.src !== base.id);
  while (waiting.length) {
    const src = waiting[0].src;
    const round = new Map();
    for (const item of waiting) {
      if (item.src === src && !round.has(item.index)) round.set(item.index, item);
    }
    const pages = await doc.copyPages(sources.get(src).lib, [...round.keys()]);
    [...round.values()].forEach((item, i) => copies.set(item, pages[i]));
    waiting = waiting.filter((item) => !copies.has(item));
  }
  return copies;
}

export function widthRatio(base, sources, item) {
  const before = displaySize(base, item.was.index, item.was.rot);
  const now = displaySize(sources.get(item.src), item.index, item.rot);
  return before.w / now.w;
}

function scalePage(page, factor) {
  for (const name of BOXES) {
    const box = page.node.lookup(name);
    if (!(box instanceof PDFArray)) continue;
    const scaled = box.asArray().map((_, i) => box.lookup(i, PDFNumber).asNumber() * factor);
    page.node.set(name, page.doc.context.obj(scaled));
  }
  page.scaleContent(factor, factor);
  page.scaleAnnotations(factor, factor);
}

function protect(doc, password) {
  const options = { userPassword: password, ownerPassword: password };
  try {
    doc.encrypt(options);
  } catch {
    // Archive files (PDF/A) aren't allowed passwords. Dropping the label that
    // says "this is PDF/A" makes it an ordinary PDF, which is.
    doc.catalog.delete(PDFName.of('Metadata'));
    doc.encrypt(options);
  }
}

// Without this, replaced and removed scans would stay hidden inside the file.
function removeLeftovers(context) {
  const { Root, Info, ID, Encrypt } = context.trailerInfo;
  const reachable = new Set();
  const queue = [Root, Info, ID, Encrypt];
  while (queue.length) {
    const object = queue.pop();
    if (object instanceof PDFRef) {
      if (reachable.has(object)) continue;
      reachable.add(object);
      queue.push(context.lookup(object));
    } else if (object instanceof PDFDict) {
      queue.push(...object.values());
    } else if (object instanceof PDFArray) {
      queue.push(...object.asArray());
    } else if (object instanceof PDFStream) {
      queue.push(object.dict);
    }
  }
  for (const [ref] of context.enumerateIndirectObjects()) {
    if (!reachable.has(ref)) context.delete(ref);
  }
}

// Opens the finished file again before it is handed over.
async function check(bytes, password, pageCount) {
  const task = pdfjs.getDocument({ data: bytes.slice(), password });
  try {
    const pdf = await task.promise;
    if (pdf.numPages !== pageCount) throw new Error(`expected ${pageCount} pages, got ${pdf.numPages}`);
    for (let n = 1; n <= pageCount; n++) await pdf.getPage(n);
  } finally {
    task.destroy();
  }
}
