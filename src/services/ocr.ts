import { createWorker, OEM, PSM, type Worker } from 'tesseract.js';
import { pickAmountReading, type OcrLine } from '../lib/ocrParser';

// All OCR files are served from this app (public/ocr) and precached by the service worker.
// Nothing is fetched from a CDN, and images never leave the device.
const base = new URL('./ocr/', document.baseURI).href;

const workers = new Map<string, Promise<Worker>>();
let progressCb: ((p: number) => void) | undefined;

function getWorker(langs: string[]): Promise<Worker> {
  const key = langs.join('+');
  let w = workers.get(key);
  if (!w) {
    w = createWorker(langs, OEM.LSTM_ONLY, {
      workerPath: base + 'worker.min.js',
      corePath: base + 'core/',
      langPath: base + 'lang/',
      gzip: true,
      workerBlobURL: false,
      cacheMethod: 'none',
      logger: (m) => {
        if (m.status === 'recognizing text' && progressCb) progressCb(m.progress);
      },
    }).then(async (wk) => {
      await wk.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_BLOCK, preserve_interword_spaces: '1' });
      return wk;
    });
    w.catch(() => workers.delete(key));
    workers.set(key, w);
  }
  return w;
}

export function getOcrWorker(onProgress?: (p: number) => void): Promise<Worker> {
  progressCb = onProgress;
  return getWorker(['heb', 'eng']);
}

/** Upscales small screenshots and converts to grayscale for better OCR of small statement text. */
async function preprocess(file: Blob): Promise<HTMLCanvasElement> {
  const bmp = await createImageBitmap(file);
  const scale = bmp.width < 1400 ? 2 : 1;
  const canvas = document.createElement('canvas');
  canvas.width = bmp.width * scale;
  canvas.height = bmp.height * scale;
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const d = img.data;
  let sum = 0;
  for (let i = 0; i < d.length; i += 4) sum += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
  const dark = sum / (d.length / 4) < 110; // dark-mode screenshots: invert so text is dark on light
  for (let i = 0; i < d.length; i += 4) {
    let g = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    if (dark) g = 255 - g;
    d[i] = d[i + 1] = d[i + 2] = g;
  }
  ctx.putImageData(img, 0, 0);
  bmp.close();
  return canvas;
}

interface Box { x0: number; y0: number; x1: number; y1: number }
interface Word extends Box { text: string }
interface BoxLine { text: string; confidence: number; y0: number; y1: number; words: Word[]; amountUnsure?: boolean }

async function readLines(worker: Worker, canvas: HTMLCanvasElement): Promise<BoxLine[]> {
  const { data } = await worker.recognize(canvas, {}, { blocks: true, text: true });
  const lines: BoxLine[] = [];
  for (const block of data.blocks ?? []) {
    for (const para of block.paragraphs) {
      for (const line of para.lines) {
        const words = line.words.map((w) => ({ text: w.text, ...w.bbox }));
        lines.push({ text: line.text.trim(), confidence: line.confidence, y0: line.bbox.y0, y1: line.bbox.y1, words });
      }
    }
  }
  if (lines.length === 0 && data.text) {
    for (const t of data.text.split('\n')) if (t.trim()) lines.push({ text: t.trim(), confidence: data.confidence, y0: 0, y1: 0, words: [] });
  }
  return lines;
}

const DATE_LIKE = /\d{1,2}\/\d{1,2}|\d{1,2}[.-]\d{1,2}[.-]\d{2}/;

function crop(canvas: HTMLCanvasElement, b: Box, binarize: boolean): HTMLCanvasElement {
  const pad = Math.round((b.y1 - b.y0) * 0.35);
  const x0 = Math.max(0, b.x0 - pad);
  const y0 = Math.max(0, b.y0 - pad);
  const w = Math.min(canvas.width, b.x1 + pad) - x0;
  const h = Math.min(canvas.height, b.y1 + pad) - y0;
  const out = document.createElement('canvas');
  out.width = w;
  out.height = h;
  const ctx = out.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(canvas, x0, y0, w, h, 0, 0, w, h);
  if (binarize) {
    const img = ctx.getImageData(0, 0, w, h);
    for (let i = 0; i < img.data.length; i += 4) img.data[i] = img.data[i + 1] = img.data[i + 2] = img.data[i] < 150 ? 0 : 255;
    ctx.putImageData(img, 0, 0);
  }
  return out;
}

/**
 * Card apps often print the shekels large and the agorot small ("₪54.35"); a full-page pass then drops or
 * misreads digits ("4.35", "250 51", "1/.00"). Each number on the Latin pass is read again on its own,
 * digits only, in a few ways, and the reading most of them agree on replaces it.
 */
async function refineAmounts(worker: Worker, canvas: HTMLCanvasElement, lines: BoxLine[]): Promise<void> {
  const groups: { line: BoxLine; words: Word[]; box: Box; readings: string[] }[] = [];
  for (const line of lines) {
    let cur: Word[] = [];
    const flush = () => {
      const digits = cur.map((w) => w.text).join('').replace(/\D/g, '');
      if (digits.length >= 3) {
        groups.push({ line, words: cur, readings: [], box: { x0: Math.min(...cur.map((w) => w.x0)), y0: Math.min(...cur.map((w) => w.y0)), x1: Math.max(...cur.map((w) => w.x1)), y1: Math.max(...cur.map((w) => w.y1)) } });
      }
      cur = [];
    };
    for (const w of [...line.words].sort((a, b) => a.x0 - b.x0)) {
      const numeric = /\d/.test(w.text) && !DATE_LIKE.test(w.text);
      const last = cur[cur.length - 1];
      if (numeric && last && w.x0 - last.x1 < (w.y1 - w.y0) * 1.2) cur.push(w);
      else {
        flush();
        if (numeric) cur.push(w);
      }
    }
    flush();
  }
  if (groups.length === 0) return;
  const read = async (list: typeof groups, psm: PSM, binarize: boolean) => {
    await worker.setParameters({ tessedit_pageseg_mode: psm });
    for (const g of list) g.readings.push((await worker.recognize(crop(canvas, g.box, binarize))).data.text.trim());
  };
  try {
    await worker.setParameters({ tessedit_char_whitelist: '0123456789.,' });
    await read(groups, PSM.SINGLE_LINE, false);
    await read(groups, PSM.SINGLE_WORD, false);
    // Only numbers the two readings disagree on are read twice more, from a black-and-white crop.
    const unsure = groups.filter((g) => g.readings[0].replace(/\D/g, '') !== g.readings[1].replace(/\D/g, ''));
    if (unsure.length) {
      await read(unsure, PSM.SINGLE_LINE, true);
      await read(unsure, PSM.SINGLE_WORD, true);
    }
  } finally {
    await worker.setParameters({ tessedit_char_whitelist: '', tessedit_pageseg_mode: PSM.SINGLE_BLOCK });
  }
  for (const g of groups) {
    const best = pickAmountReading(g.readings);
    if (!best) {
      // Looked like an amount on the page but no separate reading confirms it.
      if (/\d[.,]\d{2}(?!\d)/.test(g.words.map((w) => w.text).join(' '))) g.line.amountUnsure = true;
      continue;
    }
    // Unsure unless most readings gave exactly these digits.
    const digits = best.replace(/\D/g, '');
    if (g.readings.filter((r) => r.replace(/\D/g, '') === digits).length * 2 <= g.readings.length) g.line.amountUnsure = true;
    // Blank the other words first, so replacing the first word cannot be undone by a later replace.
    for (const w of g.words.slice(1)) g.line.text = g.line.text.replace(w.text, ' ');
    g.line.text = g.line.text.replace(g.words[0].text, best);
  }
}

/**
 * Reads a screenshot twice: a Hebrew pass for merchant names and a Latin-only pass that reads dates and
 * amounts reliably (the Hebrew model often garbles left-to-right numbers in table rows). Each Hebrew
 * line gets the Latin line that overlaps it most vertically as `numText`.
 */
export async function recognizeImage(file: Blob, onProgress?: (p: number) => void): Promise<OcrLine[]> {
  const canvas = await preprocess(file);
  progressCb = onProgress && ((p) => onProgress(p / 2));
  const heb = await readLines(await getWorker(['heb', 'eng']), canvas);
  progressCb = onProgress && ((p) => onProgress(0.5 + p / 2));
  let eng: BoxLine[] = [];
  try {
    const engWorker = await getWorker(['eng']);
    eng = await readLines(engWorker, canvas);
    try {
      await refineAmounts(engWorker, canvas, eng);
    } catch (e) {
      console.warn('amount re-read failed', e);
    }
  } catch {
    // The Latin pass only improves numbers; without it the Hebrew pass is used alone.
  }
  // One-to-one: each Latin line goes to the Hebrew line it overlaps most (at least half the shorter
  // line's height); a Hebrew line left without one is parsed from its own text only.
  const numFor = new Map<number, { text: string; overlap: number; unsure?: boolean }>();
  for (const e of eng) {
    let bestI = -1;
    let bestOverlap = 0;
    heb.forEach((h, i) => {
      const overlap = Math.min(h.y1, e.y1) - Math.max(h.y0, e.y0);
      if (overlap > bestOverlap) {
        bestOverlap = overlap;
        bestI = i;
      }
    });
    if (bestI < 0) continue;
    const h = heb[bestI];
    if (bestOverlap < Math.min(h.y1 - h.y0, e.y1 - e.y0) * 0.5) continue;
    const prev = numFor.get(bestI);
    if (!prev || prev.overlap < bestOverlap) numFor.set(bestI, { text: e.text, overlap: bestOverlap, unsure: e.amountUnsure });
  }
  const merged: OcrLine[] = heb.map((h, i) => ({ text: h.text, confidence: h.confidence, numText: numFor.get(i)?.text, amountUnsure: numFor.get(i)?.unsure }));
  return merged;
}
