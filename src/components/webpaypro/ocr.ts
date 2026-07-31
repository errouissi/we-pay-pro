import * as Tesseract from "tesseract.js";

// Client-side, assistive-only OCR for Moroccan CIN recto/verso photos.
// Never trusted blindly: every extracted field is only ever used to prefill
// an editable Step 2 field, and any failure here just leaves those fields
// empty/default for manual entry — it must never block Step 1 submission.

export type CinRectoFields = {
  cin: string;
  dateNaissance: string;
  lieuNaissance: string;
  dateExpiration: string;
  // Full recognized text for the whole-card OCR pass. Not used by any parser
  // here — exposed purely so a debug/test UI can show what OCR actually saw.
  rawText: string;
};

export type CinVersoFields = {
  sexe: "M" | "F" | "";
  adresse: string;
  // Best-effort CIN read from the verso's own OCR (some layouts show it
  // again in the MRZ line). Not currently merged into the form's N° CIN
  // field — NewWafacashForm only reads recto.cin today — but exposed here
  // since the verso's MRZ can be a more reliable source than a noisy recto
  // read; wiring it in as a fallback is a small follow-up if wanted.
  cin: string;
  rawText: string;
};

// A fresh Tesseract worker boots a multi-MB WASM core + traineddata every
// time it's created. Recto and verso photos are captured back-to-back right
// around the native camera handoff (capture="environment"), so creating one
// worker per photo doubled the memory/CPU spike at exactly the moment the OS
// is juggling backgrounding/foregrounding the tab — a known trigger for
// mobile Chrome to discard the tab under memory pressure and silently reload
// it later, which looks like "the page reloaded and lost my data" but isn't
// caused by any navigation in this app. Reusing a single worker (the
// documented tesseract.js pattern) roughly halves that spike.
let workerPromise: Promise<Tesseract.Worker> | null = null;

function getWorker(): Promise<Tesseract.Worker> {
  if (!workerPromise) {
    workerPromise = Tesseract.createWorker("fra");
  }
  return workerPromise;
}

// Call when the form using OCR unmounts, to free the worker's memory.
export async function terminateOcrWorker(): Promise<void> {
  const pending = workerPromise;
  workerPromise = null;
  if (!pending) return;
  try {
    const worker = await pending;
    await worker.terminate();
  } catch {
    // ignore — nothing to clean up if it never finished initializing
  }
}

// ---------------------------------------------------------------------------
// Image preprocessing
//
// Tesseract's accuracy on a phone-camera CIN photo is very sensitive to
// input quality: low/uneven contrast (glare, indoor lighting), a low-res
// source, and text that's small relative to the frame all hurt it badly —
// far more than a general-purpose "photo to text" web service which
// typically runs its own preprocessing server-side before OCR'ing. Since we
// only get to use free/local Tesseract.js, we do that preprocessing
// ourselves on <canvas> before handing anything to the worker.
// ---------------------------------------------------------------------------

// Tesseract does best with text that isn't tiny relative to the image, and
// wastes time on images that are needlessly huge. These bounds keep the
// longest edge of the working image in a sweet spot regardless of the
// source camera's native resolution.
const MIN_OCR_DIMENSION = 900;
const MAX_OCR_DIMENSION = 2200;

async function fileToImage(file: File): Promise<HTMLImageElement> {
  const url = URL.createObjectURL(file);
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      // Safe to revoke here: the browser has already decoded the bitmap
      // into the <img>, so later drawImage() calls don't need the blob URL.
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("Impossible de charger l'image pour l'OCR."));
    };
    img.src = url;
  });
}

function imageToCanvas(image: HTMLImageElement, scale = 1): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas non supporté.");
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
  return canvas;
}

function scaleCanvas(source: HTMLCanvasElement, factor: number): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(source.width * factor));
  canvas.height = Math.max(1, Math.round(source.height * factor));
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas non supporté.");
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas;
}

// Crops a percentage-based rectangle (0..1) out of a canvas, used to isolate
// the part of the CIN card a given field usually lives in (see "zone"
// extraction below) instead of OCR'ing the whole card for every field.
function cropCanvas(
  source: HTMLCanvasElement,
  xPct: number,
  yPct: number,
  wPct: number,
  hPct: number,
): HTMLCanvasElement {
  const sx = Math.round(source.width * xPct);
  const sy = Math.round(source.height * yPct);
  const sw = Math.round(source.width * wPct);
  const sh = Math.round(source.height * hPct);
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, sw);
  canvas.height = Math.max(1, sh);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas non supporté.");
  ctx.drawImage(source, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
  return canvas;
}

// Grayscale + linear contrast stretch (normalize the luminance histogram to
// span the full 0-255 range). This flattens out the washed-out, low-contrast
// look that indoor lighting/glare gives phone photos of a laminated CIN.
function grayscaleContrast(source: HTMLCanvasElement): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = source.width;
  canvas.height = source.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas non supporté.");
  ctx.drawImage(source, 0, 0);
  const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const { data } = imageData;
  const pixelCount = data.length / 4;
  const gray = new Uint8ClampedArray(pixelCount);

  let min = 255;
  let max = 0;
  for (let i = 0, p = 0; i < data.length; i += 4, p++) {
    const l = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    gray[p] = l;
    if (l < min) min = l;
    if (l > max) max = l;
  }

  const range = Math.max(max - min, 1);
  for (let i = 0, p = 0; i < data.length; i += 4, p++) {
    const stretched = ((gray[p] - min) / range) * 255;
    data[i] = stretched;
    data[i + 1] = stretched;
    data[i + 2] = stretched;
  }
  ctx.putImageData(imageData, 0, 0);
  return canvas;
}

// Otsu's method: picks the luminance threshold that best separates the
// image into two classes (ink vs. card background), then produces a clean
// black/white version. This variant is a second, independent bet alongside
// the contrast-stretched grayscale one — whichever one Tesseract reports
// higher confidence on is used (see recognizeVariants below).
function binarize(source: HTMLCanvasElement): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = source.width;
  canvas.height = source.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas non supporté.");
  ctx.drawImage(source, 0, 0);
  const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const { data } = imageData;
  const pixelCount = data.length / 4;
  const gray = new Uint8ClampedArray(pixelCount);
  const histogram = new Array(256).fill(0);

  for (let i = 0, p = 0; i < data.length; i += 4, p++) {
    const l = Math.round(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]);
    gray[p] = l;
    histogram[l]++;
  }

  let sum = 0;
  for (let t = 0; t < 256; t++) sum += t * histogram[t];

  let sumB = 0;
  let weightB = 0;
  let maxVariance = 0;
  let threshold = 127;
  for (let t = 0; t < 256; t++) {
    weightB += histogram[t];
    if (weightB === 0) continue;
    const weightF = pixelCount - weightB;
    if (weightF === 0) break;
    sumB += t * histogram[t];
    const meanB = sumB / weightB;
    const meanF = (sum - sumB) / weightF;
    const variance = weightB * weightF * (meanB - meanF) * (meanB - meanF);
    if (variance > maxVariance) {
      maxVariance = variance;
      threshold = t;
    }
  }

  for (let i = 0, p = 0; i < data.length; i += 4, p++) {
    const v = gray[p] > threshold ? 255 : 0;
    data[i] = v;
    data[i + 1] = v;
    data[i + 2] = v;
  }
  ctx.putImageData(imageData, 0, 0);
  return canvas;
}

// Unsharp-mask style 3x3 convolution ([0,-1,0,-1,5,-1,0,-1,0]) applied to a
// grayscale (R=G=B) canvas. A third independent bet alongside contrast and
// binary — helps on photos where the text edges are present but soft
// (slight focus miss, or JPEG compression blur) rather than genuinely
// low-contrast or needing a hard black/white split.
function sharpen(source: HTMLCanvasElement): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = source.width;
  canvas.height = source.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas non supporté.");
  ctx.drawImage(source, 0, 0);
  const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const { data, width, height } = imageData;
  const src = Uint8ClampedArray.from(data);

  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = (y * width + x) * 4;
      const center = src[i];
      const up = src[i - width * 4];
      const down = src[i + width * 4];
      const left = src[i - 4];
      const right = src[i + 4];
      const v = Math.max(0, Math.min(255, 5 * center - up - down - left - right));
      data[i] = v;
      data[i + 1] = v;
      data[i + 2] = v;
    }
  }
  ctx.putImageData(imageData, 0, 0);
  return canvas;
}

// Simple color inversion. Rarely useful on a normal dark-ink-on-light-card
// CIN photo, so this is only ever tried as a last-resort fallback (see
// LOW_CONFIDENCE_FLOOR below) rather than as one of the default variants.
function invertCanvas(source: HTMLCanvasElement): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = source.width;
  canvas.height = source.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas non supporté.");
  ctx.drawImage(source, 0, 0);
  const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const { data } = imageData;
  for (let i = 0; i < data.length; i += 4) {
    data[i] = 255 - data[i];
    data[i + 1] = 255 - data[i + 1];
    data[i + 2] = 255 - data[i + 2];
  }
  ctx.putImageData(imageData, 0, 0);
  return canvas;
}

function canvasToFile(canvas: HTMLCanvasElement, name: string): Promise<File> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          reject(new Error("Erreur de conversion d'image pour l'OCR."));
          return;
        }
        resolve(new File([blob], name, { type: "image/jpeg" }));
      },
      "image/jpeg",
      0.95,
    );
  });
}

// Loads a file and returns it as a canvas scaled into the OCR sweet spot
// (see MIN/MAX_OCR_DIMENSION). Shared by full-card and zone-crop passes so
// the source image is only decoded/scaled once per photo.
async function loadScaledCanvas(file: File): Promise<HTMLCanvasElement> {
  const image = await fileToImage(file);
  const longest = Math.max(image.naturalWidth, image.naturalHeight);
  let scale = 1;
  if (longest < MIN_OCR_DIMENSION) scale = MIN_OCR_DIMENSION / longest;
  else if (longest > MAX_OCR_DIMENSION) scale = MAX_OCR_DIMENSION / longest;
  return imageToCanvas(image, scale);
}

type OcrVariant = { name: string; file: File };

// Four independent preprocessing bets for whole-card OCR, tried in the order
// they're most likely to help: contrast-stretched grayscale, Otsu-binarized
// black/white, a sharpened version of the contrast variant, and the
// original color image (already scaled into the OCR sweet spot by
// loadScaledCanvas, so "upscaled" is already covered for small source
// photos). `invertVariant` is a lazy last-resort bet — see
// recognizeWithFallback — built only if the primary variants all score low,
// since inverting rarely helps on a normal dark-ink-on-light-card photo.
async function buildOcrVariants(file: File): Promise<{
  base: HTMLCanvasElement;
  primary: OcrVariant[];
  invertVariant: () => Promise<OcrVariant>;
}> {
  const base = await loadScaledCanvas(file);
  const contrastCanvas = grayscaleContrast(base);
  const binaryCanvas = binarize(contrastCanvas);
  const sharpenCanvas = sharpen(contrastCanvas);

  const [contrastFile, binaryFile, sharpenFile, originalFile] = await Promise.all([
    canvasToFile(contrastCanvas, "ocr-contrast.jpg"),
    canvasToFile(binaryCanvas, "ocr-binary.jpg"),
    canvasToFile(sharpenCanvas, "ocr-sharpen.jpg"),
    canvasToFile(base, "ocr-original.jpg"),
  ]);

  const primary: OcrVariant[] = [
    { name: "contrast", file: contrastFile },
    { name: "binary", file: binaryFile },
    { name: "sharpen", file: sharpenFile },
    { name: "original", file: originalFile },
  ];

  const invertVariant = async (): Promise<OcrVariant> => {
    const file = await canvasToFile(invertCanvas(binaryCanvas), "ocr-invert.jpg");
    return { name: "invert", file };
  };

  return { base, primary, invertVariant };
}

// ---------------------------------------------------------------------------
// Recognition
// ---------------------------------------------------------------------------

// Tesseract reports 0-100 mean confidence per recognize() call; once a
// variant clears this bar we stop trying further variants for that pass
// instead of always paying for every preprocessing bet.
const GOOD_ENOUGH_CONFIDENCE = 80;

// Below this, even after all primary variants, the photo is bad enough that
// it's worth paying for one more (rare-case) bet before giving up.
const LOW_CONFIDENCE_FLOOR = 35;

// Runs recognize() over each variant *sequentially* on the single shared
// worker (never in parallel — recognizeCinNumberZone below temporarily
// mutates the worker's character whitelist, which would race with a
// concurrent unrestricted call on the same worker) and keeps whichever
// variant scored the highest confidence. Only reaches for the (lazily built)
// invert variant if every primary variant still scored below
// LOW_CONFIDENCE_FLOOR, keeping the common case (a decent photo) at 1-4
// recognize() calls instead of always paying for 5.
async function recognizeWithFallback(
  worker: Tesseract.Worker,
  primary: OcrVariant[],
  invertVariant: () => Promise<OcrVariant>,
): Promise<string> {
  let bestText = "";
  let bestConfidence = -1;
  let bestName = "";

  for (const variant of primary) {
    const { data } = await worker.recognize(variant.file);
    const confidence = data.confidence ?? 0;
    console.debug("[Wafacash OCR] variant", variant.name, "confidence", confidence);
    if (confidence > bestConfidence) {
      bestConfidence = confidence;
      bestText = data.text;
      bestName = variant.name;
    }
    if (bestConfidence >= GOOD_ENOUGH_CONFIDENCE) break;
  }

  if (bestConfidence < LOW_CONFIDENCE_FLOOR) {
    const variant = await invertVariant();
    const { data } = await worker.recognize(variant.file);
    const confidence = data.confidence ?? 0;
    console.debug("[Wafacash OCR] variant", variant.name, "confidence", confidence);
    if (confidence > bestConfidence) {
      bestConfidence = confidence;
      bestText = data.text;
      bestName = variant.name;
    }
  }

  console.debug("[Wafacash OCR] chosen variant", bestName, "confidence", bestConfidence);
  return bestText;
}

// Zone extraction: the CIN number sits in a small, predictable band (top
// area, right of the "Carte Nationale d'Identité" title) rather than
// anywhere in the free-form text a whole-card OCR pass returns. Cropping to
// just that band, upscaling it further (it's a small region), and
// restricting Tesseract to the alphanumeric characters a CIN number can
// contain removes most of the noise (address text, French labels, Arabic
// script) that otherwise causes the whole-card regex to grab a false match.
async function recognizeCinNumberZone(
  worker: Tesseract.Worker,
  base: HTMLCanvasElement,
): Promise<string> {
  try {
    const zone = cropCanvas(base, 0.38, 0, 0.62, 0.34);
    const enhanced = binarize(grayscaleContrast(scaleCanvas(zone, 2)));
    const file = await canvasToFile(enhanced, "ocr-cin-zone.jpg");
    await worker.setParameters({
      tessedit_char_whitelist: "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789",
    });
    const { data } = await worker.recognize(file);
    return data.text;
  } finally {
    // Always reset — a stale whitelist would silently break every OCR pass
    // that runs after this one on the shared worker (verso, next photo...).
    await worker.setParameters({ tessedit_char_whitelist: "" });
  }
}

// ---------------------------------------------------------------------------
// Shared markers — declared here (ahead of cleanCinAddress/ADDRESS_STOP_MARKER
// further below, which also use them) so the lieu-de-naissance stop-marker
// regex built later in this section can reference them at module-load time
// without a temporal-dead-zone error.
//
// Matches the "N° état civil ..." block (état civil registry number, e.g.
// "1374/1991") and the "Sexe M/F" block — both of which OCR tends to run
// straight into whatever field precedes them (address on verso, occasionally
// birth place on recto) with no real separator, e.g.:
//   "ARSET BLAL NO 3 DR IZIKI MARRAKECHN° état civil 1374/1991 ... Sexe M cd"
// No leading \b before "N": OCR frequently glues this marker straight onto
// the preceding word with no space, a letter-to-letter transition a word
// boundary can't match.
// ---------------------------------------------------------------------------
// The optional character between "N" and "état" tolerates OCR reading the
// "°" degree sign as a nearby-looking glyph (straight/curly quotes), and
// "[co]ivil" tolerates "civil" losing its leading "c" to an "o" misread and
// the space before it being dropped entirely — both observed in the wild,
// e.g. "N‘étatoivil 1374/1991" for what should be "N° état civil 1374/1991".
const ETAT_CIVIL_MARKER = /N\s*['’‘°ºo]?\s*(?:é|e)tat\s*[co]ivil\b/i;
const SEXE_MARKER = /\bSexe\s*[:.-]?\s*[MF]\b/i;
const REGISTRY_NUMBER_MARKER = /\b\d{3,4}\/\d{4}\b/;

// ---------------------------------------------------------------------------
// Document header/static-text rejection
//
// Both current Moroccan CIN layouts print the same static header text
// ("ROYAUME DU MAROC", "CARTE NATIONALE D'IDENTITE", plus its Arabic
// equivalent) near the top of the recto. A layout/OCR line-ordering quirk
// can occasionally place this static text where a real field's value is
// expected — this is exactly how "Lieu de naissance" once came back as
// "CARTE NATIONALE D'IDENTITE". isDocumentHeaderLine lets every field
// extractor reject a candidate that's actually just the document header,
// instead of ever surfacing it as if it were real data.
// ---------------------------------------------------------------------------
const DOCUMENT_HEADER_PHRASES = [
  "ROYAUME DU MAROC",
  "CARTE NATIONALE D IDENTITE",
  "CARTE D IDENTITE",
  "IDENTITE",
  "MAROC",
  "NATIONALE",
  "ROYAUME",
  "CNIE",
  "CIN",
];

const ARABIC_SCRIPT = /[؀-ۿ]/;

// Uppercase, accent-stripped, apostrophe/punctuation-collapsed comparison
// form, so "Carte Nationale d'Identité", "CARTE NATIONALE D IDENTITE" and a
// stray "D'identite" all normalize to the same comparable string.
function normalizeHeaderCandidate(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[’‘`]/g, "'")
    .replace(/'/g, " ")
    .toUpperCase()
    .replace(/[^A-Z0-9 ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function isDocumentHeaderLine(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  // Arabic-script text on these cards is always a header/label, never a
  // Latin-script field value (names/places/dates print in Latin on both
  // layouts) — treat it as header-like rather than risk surfacing it.
  if (ARABIC_SCRIPT.test(trimmed)) return true;
  const normalized = normalizeHeaderCandidate(trimmed);
  if (!normalized) return false;
  return DOCUMENT_HEADER_PHRASES.some((phrase) => normalized.includes(phrase));
}

// Day/month tolerate a single missing leading zero (noisy OCR occasionally
// drops a faint "0", e.g. reading "09" as "9"); the year is still required
// to be a full 4 digits to avoid guessing a century. A single space is
// accepted as a separator alongside ".", "/", "-" (e.g. "24 01 1994" — OCR
// sometimes drops the punctuation entirely but keeps the digit grouping) —
// deliberately not "\s", which also matches newlines and could otherwise
// glue together digits from two unrelated lines. Each match is renormalized
// to 2-digit day/month (padded) using its own first non-space separator for
// both gaps (falling back to "." when the raw match used spaces only), so
// e.g. "21.09.1991" round-trips unchanged, "9.7.2030" becomes "09.07.2030",
// and "24 01 1994" becomes "24.01.1994".
const RECTO_DATE_PATTERN = /(\d{1,2})[./ -](\d{1,2})[./ -](\d{4})/g;

function extractAndNormalizeDates(text: string): string[] {
  const dates: string[] = [];
  for (const match of text.matchAll(RECTO_DATE_PATTERN)) {
    const sep = match[0].match(/[./-]/)?.[0] ?? ".";
    const day = match[1].padStart(2, "0");
    const month = match[2].padStart(2, "0");
    const year = match[3];
    dates.push(`${day}${sep}${month}${sep}${year}`);
  }
  return dates;
}

// ---------------------------------------------------------------------------
// Birth date vs. expiration date association
//
// Previously assumed the first date found anywhere in the text was the
// birth date and the last was the expiration date — reasonable when OCR
// reads both dates cleanly in card order, but wrong the moment only one
// date is legible (or a spurious one only) and it happens to be the
// expiration date: it was getting assigned to dateNaissance with
// dateExpiration left empty. Dates are now associated with whichever field
// label (however noisy) appears on the same line, with a same-count/
// chronological-order fallback only when labels aren't legible at all.
// ---------------------------------------------------------------------------

// Leading-boundary only (no trailing \b): "Né le", "Née le", "Ne le",
// "Né e", and the label glued straight onto "le" with no space at all
// ("Nele") all need to match, and a trailing \b would fail on that last,
// very common OCR form (no boundary between the run-together "e" and "l").
const BIRTH_CONTEXT = /\bn[eé]{1,2}/i;

// "Valable" and the "Valabie" misread (b/i confusion) — deliberately not
// requiring "jusqu'au" to also be legible, since that part is often the
// most garbled ("Valable ysa/0u", "Va/2bio jusqu'au") while "Valab[li]e"
// itself usually still is.
const EXPIRATION_CONTEXT = /valab[li]e/i;

function parseNormalizedDate(value: string): { day: number; month: number; year: number } {
  const [day, month, year] = value.split(/[./-]/).map(Number);
  return { day, month, year };
}

function dateSortKey(value: string): number {
  const { day, month, year } = parseNormalizedDate(value);
  return year * 10000 + month * 100 + day;
}

type RectoDateContext = { value: string; hasBirth: boolean; hasExpiration: boolean };

// Scans line by line (not the whole text at once) so each date can be
// tagged with whether its OWN line carries a birth- or expiration-context
// label — RECTO_DATE_PATTERN's space separator never crosses a newline, so
// per-line scanning finds exactly the same dates as scanning the whole text.
function collectRectoDateContexts(text: string): RectoDateContext[] {
  const contexts: RectoDateContext[] = [];
  for (const line of text.split("\n")) {
    const hasBirth = BIRTH_CONTEXT.test(line);
    const hasExpiration = EXPIRATION_CONTEXT.test(line);
    for (const match of line.matchAll(RECTO_DATE_PATTERN)) {
      const sep = match[0].match(/[./-]/)?.[0] ?? ".";
      const day = match[1].padStart(2, "0");
      const month = match[2].padStart(2, "0");
      const year = match[3];
      contexts.push({ value: `${day}${sep}${month}${sep}${year}`, hasBirth, hasExpiration });
    }
  }
  return contexts;
}

// Resolution order:
//   1. A date whose own line carries the expiration label wins
//      dateExpiration outright.
//   2. A date whose own line carries the birth label — and NOT also the
//      expiration label, and isn't the value just assigned to
//      dateExpiration — wins dateNaissance. This is what makes "never use
//      the expiration date as the birth date" hold even when a line
//      confusingly matches both.
//   3. Whatever field is still empty falls back to elimination/chronology
//      over every distinct date found, regardless of context: if exactly
//      one distinct date remains once the resolved field's value is
//      excluded, it's the missing field; if neither field resolved via
//      labels and there are exactly two distinct dates total, the earlier
//      one is the birth date and the later one is the expiration date
//      (a CIN's validity period is always in the future relative to
//      birth). Anything less certain than that (a single unlabeled date,
//      or three or more with no label to anchor on) is left empty rather
//      than guessed.
function assignRectoDates(text: string): { dateNaissance: string; dateExpiration: string } {
  const contexts = collectRectoDateContexts(text);
  if (contexts.length === 0) return { dateNaissance: "", dateExpiration: "" };

  let dateExpiration = contexts.find((c) => c.hasExpiration)?.value ?? "";
  let dateNaissance =
    contexts.find((c) => c.hasBirth && !c.hasExpiration && c.value !== dateExpiration)?.value ?? "";

  const distinctValues = [...new Set(contexts.map((c) => c.value))];
  const remaining = distinctValues.filter((v) => v !== dateExpiration && v !== dateNaissance);

  if (!dateNaissance && !dateExpiration && distinctValues.length === 2) {
    const [earliest, latest] = [...distinctValues].sort((a, b) => dateSortKey(a) - dateSortKey(b));
    dateNaissance = earliest;
    dateExpiration = latest;
  } else if (!dateNaissance && dateExpiration && remaining.length === 1) {
    dateNaissance = remaining[0];
  } else if (!dateExpiration && dateNaissance && remaining.length === 1) {
    dateExpiration = remaining[0];
  } else if (!dateNaissance && !dateExpiration && distinctValues.length === 1) {
    const only = contexts[0];
    if (only.hasExpiration) dateExpiration = only.value;
    else if (only.hasBirth) dateNaissance = only.value;
    // otherwise leave both empty — no label, no second date to compare
    // against, nothing safe to guess from.
  }

  return { dateNaissance, dateExpiration };
}

// ---------------------------------------------------------------------------
// CIN number selection
//
// Works the same whether the CIN sits top-left ("N° EE503312"), bottom near
// the photo ("EE503312"), or in the shorter newer-layout form ("JK54203").
// Shape alone ("1-2 letters + 5-6 digits") is NOT enough to trust a
// candidate — a noisy zone-crop read (background pattern, watermark) can
// satisfy that shape purely by accident and still be complete nonsense
// (e.g. "NL411102"), and a genuinely-found CIN can still pick up an extra
// trailing digit from adjacent noise (e.g. "JK54203" misread as
// "JK542034"). Every candidate is scored: the MRZ line's document-number
// field (a fixed, standardized position — see MRZ_CIN_TOKEN) is the most
// reliable source when present, then a candidate whose own line carries the
// "MP" security-code marker Moroccan cards print right after the real CIN
// number — see pickBestCinCandidate below.
// ---------------------------------------------------------------------------

// Handles the specific OCR letter/digit confusions seen in the CIN's digit
// run (never applied to the 1-2 letter prefix): 'S'->5, 'O'->0, 'I'/'L'->1.
// Substitution is strictly 1-for-1 per character, so it only ever recovers
// a digit run that's already the right length but has a couple of digits
// misread as look-alike letters (e.g. "EES03312" -> "EE503312") — it never
// invents or drops digits, and is only trusted when the result is a clean
// 5-6 digit string (see collectCinCandidates below).
function normalizeDigitConfusions(raw: string): string {
  return raw.replace(/S/g, "5").replace(/O/g, "0").replace(/[IL]/g, "1");
}

// 1-2 uppercase letters immediately followed by a 5-6 character run that's
// either already all-digit, or becomes all-digit once the confusions above
// are undone. No `\b` anchors: OCR frequently glues the CIN straight onto
// whatever noise precedes it on the same (whitespace-stripped) line —
// isGarbageLine below already filters out lines dominated by MRZ/barcode
// noise before this ever runs.
const CIN_RAW_TOKEN = /([A-Z]{1,2})([0-9SOIL]{5,6})/g;

// The MRZ document-number field: 1-2 letters + 5-6 digits sitting
// immediately before the "<" fill run (ICAO 9303 format). This fixed,
// standardized position stays reliable even though the rest of an MRZ line
// is otherwise unparseable noise (see isGarbageLine) — mined separately
// from those garbage lines rather than skipped along with them.
const MRZ_CIN_TOKEN = /([A-Z]{1,2})(\d{5,6})(?=<)/g;

type CinCandidate = { value: string; hasMpContext: boolean; fromMrz: boolean };

// Scans every line of a text for CIN-shaped tokens: MRZ lines (identified
// by isGarbageLine, dominated by "<" padding) are mined via MRZ_CIN_TOKEN
// instead of being skipped entirely, since their document-number field sits
// at a reliable fixed position; every other line is scanned normally and
// tagged with whether it also contains "MP" — a much stronger positional
// signal than shape alone (see module comment above).
function collectCinCandidates(text: string): CinCandidate[] {
  const candidates: CinCandidate[] = [];
  for (const line of text.split("\n")) {
    if (isGarbageLine(line)) {
      for (const match of line.matchAll(MRZ_CIN_TOKEN)) {
        candidates.push({ value: match[1] + match[2], hasMpContext: false, fromMrz: true });
      }
      continue;
    }
    const compact = line.replace(/\s+/g, "");
    const hasMpContext = /\bM\s*P\b/i.test(line);
    for (const match of compact.matchAll(CIN_RAW_TOKEN)) {
      const prefix = match[1];
      const rawDigits = match[2];
      const digits = /^\d{5,6}$/.test(rawDigits) ? rawDigits : normalizeDigitConfusions(rawDigits);
      if (!/^\d{5,6}$/.test(digits)) continue;
      candidates.push({ value: prefix + digits, hasMpContext, fromMrz: false });
    }
  }
  return candidates;
}

// Drops a non-MRZ candidate that's just an MRZ-corroborated candidate plus
// extra trailing digit noise tacked on (same letter prefix, same leading
// digits, one or more stray digits appended) — e.g. keeps MRZ-sourced
// "JK54203" and drops a noisy "JK542034" read elsewhere. Deliberately only
// ever prefers "shorter" when an independent MRZ reading backs it up —
// never a blind "shorter wins" rule, which could just as easily truncate a
// genuinely 6-digit CIN like "EE503312" down to something wrong.
function dedupeCinCandidates(candidates: CinCandidate[]): CinCandidate[] {
  const mrzTokens = candidates
    .filter((c) => c.fromMrz)
    .map((c) => c.value.match(/^([A-Z]{1,2})(\d+)$/i))
    .filter((m): m is RegExpMatchArray => m !== null);

  return candidates.filter((c) => {
    if (c.fromMrz) return true;
    const match = c.value.match(/^([A-Z]{1,2})(\d+)$/i);
    if (!match) return true;
    const [, letters, digits] = match;
    const isNoisyExtensionOfMrz = mrzTokens.some(
      ([, mrzLetters, mrzDigits]) =>
        letters.toUpperCase() === mrzLetters.toUpperCase() &&
        digits.length > mrzDigits.length &&
        digits.startsWith(mrzDigits),
    );
    return !isNoisyExtensionOfMrz;
  });
}

// Prefers an MRZ-sourced candidate first (the most structurally reliable
// source when present), then one whose own line is backed by the "MP"
// marker context, then the more complete 6-digit form, and only falls back
// to the first candidate found (callers list zone-crop candidates first,
// then full-card ones, preserving the original "trust the focused zone crop
// first" order as the last-resort tie-breaker) when nothing else
// distinguishes them. Returns "" — never a guess — if there's nothing to
// choose from at all.
function pickBestCinCandidate(rawCandidates: CinCandidate[]): string {
  const candidates = dedupeCinCandidates(rawCandidates);
  const mrz = candidates.find((c) => c.fromMrz);
  if (mrz) return mrz.value;
  const withMp = candidates.find((c) => c.hasMpContext);
  if (withMp) return withMp.value;
  const sixDigit = candidates.find((c) => /\d{6}$/.test(c.value));
  if (sixDigit) return sixDigit.value;
  return candidates[0]?.value ?? "";
}

// ---------------------------------------------------------------------------
// Lieu de naissance extraction
//
// Deliberately does NOT fall back to "any à/a followed by a capitalized
// word anywhere in the text" — that loose match is what previously let the
// document header get picked up as a birth place when OCR line order got
// scrambled. Every candidate here is line-anchored to an actual
// "Né(e) (le ...) à ..." context and re-validated (not a header, not a
// date, not a CIN number) before being accepted; if nothing passes, the
// field is left empty for manual entry rather than guessed.
// ---------------------------------------------------------------------------
const VALABLE_MARKER = /valable\s*jusqu[’'` ]?\s*au\b/i;
const ADRESSE_MARKER = /\badresse\b/i;
const DATE_TOKEN = /\d{1,2}[./-]\d{1,2}[./-]\d{2,4}/;
const CIN_NUMBER_TOKEN = /\b[A-Z]{1,2}\d{5,6}\b/i;
const NAISSANCE_LABEL = /n[eé]{1,2}\s*(?:\(e\))?\s*le\b/i;

// A line that itself starts (optionally after a "Né"/"Née"/"Né(e)" prefix)
// with the "à"/"a" birth-place marker — the layout where the place is on
// its own line, e.g. "à SAADA MARRAKECH".
const LIEU_LINE_MARKER = /^(?:n[eé]{1,2}\s*\(?e\)?\s*)?[àa](?=[\s:.,]|$)/i;

// The same-line layout: "Née le 12.05.1990 à SAADA MARRAKECH" — birth date
// and birth place both on the line that starts with "Né(e) le". The
// "(?:^|\s)[àa](?=[\s:.,]|$)" pair (instead of \b, which doesn't reliably
// bound a non-ASCII "à") makes sure only a standalone à/a token counts, not
// an "a" that's just part of another word (e.g. inside "SAADA").
const LIEU_SAME_LINE_MARKER =
  /n[eé]{1,2}\s*(?:\(e\))?\s*le\b[^\n]*?(?:^|\s)[àa](?=[\s:.,]|$)\s*(.+)$/i;

const LIEU_STOP_MARKER = new RegExp(
  `(${VALABLE_MARKER.source})|(${DATE_TOKEN.source})|(${CIN_NUMBER_TOKEN.source})|(${SEXE_MARKER.source})|(${ADRESSE_MARKER.source})|(${ETAT_CIVIL_MARKER.source})|(${REGISTRY_NUMBER_MARKER.source})`,
  "i",
);

// Noisy OCR often prepends a stray digit/symbol before the real "à" marker
// (e.g. a misread frame border or page number bleeding onto the line, as in
// "8 à SAADA MARRAKECH"). Stripping any leading run of non-letters first
// lets LIEU_LINE_MARKER's start-anchored match still find the real marker.
function stripLeadingGarbage(line: string): string {
  return line.replace(/^[^A-Za-zÀ-ÖØ-öø-ÿ]+/, "");
}

function stripLieuLineMarker(line: string): string | null {
  const cleaned = stripLeadingGarbage(line);
  const match = cleaned.match(LIEU_LINE_MARKER);
  if (!match) return null;
  return cleaned.slice(match[0].length).trim();
}

// A token counts as a genuine place-name word only if it's letters-only
// (Latin, optionally accented) and at least 3 characters — no Moroccan
// city/commune name is shorter than that, which incidentally also drops
// stray short OCR artifacts (e.g. "ED") that tend to immediately precede
// symbol junk. Anything containing a digit or symbol (frame borders,
// watermark specks, stray marks) — or a too-short token — ends the scan
// right there, so trailing garbage after a real multi-word place name (e.g.
// "SAADA MARRAKECH ED « &-") never survives into the result.
const PLACE_WORD = /^[A-ZÀ-Ÿ]+$/;
const MIN_PLACE_WORD_LENGTH = 3;

function keepLikelyPlaceWords(value: string): string {
  const tokens = value.split(/\s+/).filter(Boolean);
  const kept: string[] = [];
  for (const token of tokens) {
    if (PLACE_WORD.test(token.toUpperCase()) && token.length >= MIN_PLACE_WORD_LENGTH) {
      kept.push(token);
      continue;
    }
    break;
  }
  return kept.join(" ");
}

function cleanLieuNaissance(value: string): string {
  const stopMatch = value.match(LIEU_STOP_MARKER);
  const truncated =
    stopMatch && stopMatch.index !== undefined ? value.slice(0, stopMatch.index) : value;
  return keepLikelyPlaceWords(truncated.replace(/\s+/g, " ").trim());
}

function isLikelyDateToken(value: string): boolean {
  return new RegExp(`^${DATE_TOKEN.source}$`).test(value.trim());
}

function isLikelyCinNumberToken(value: string): boolean {
  return new RegExp(`^${CIN_NUMBER_TOKEN.source}$`, "i").test(value.trim());
}

function isAcceptableLieuCandidate(candidate: string): boolean {
  return (
    candidate.length >= 2 &&
    !isDocumentHeaderLine(candidate) &&
    !isLikelyDateToken(candidate) &&
    !isLikelyCinNumberToken(candidate)
  );
}

function extractLieuNaissance(text: string): string {
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

  // Strategy 1: date and place together on the same "Né(e) le ... à ..." line.
  for (const line of lines) {
    if (isGarbageLine(line)) continue;
    const match = line.match(LIEU_SAME_LINE_MARKER);
    if (!match) continue;
    const candidate = cleanLieuNaissance(match[1]);
    if (isAcceptableLieuCandidate(candidate)) {
      console.debug("[Wafacash OCR] lieu: matched via same-line strategy");
      return candidate;
    }
  }

  // Strategy 2: the place is on its own line, starting with "à"/"a".
  for (const line of lines) {
    if (isGarbageLine(line)) continue;
    const stripped = stripLieuLineMarker(line);
    if (stripped === null) continue;
    const candidate = cleanLieuNaissance(stripped);
    if (isAcceptableLieuCandidate(candidate)) {
      console.debug("[Wafacash OCR] lieu: matched via own-line strategy");
      return candidate;
    }
  }

  // Strategy 3: label and value split further apart — find "Né(e) le" and
  // check the next couple of lines for the birth-place marker.
  const naissanceIndex = lines.findIndex((l) => NAISSANCE_LABEL.test(l));
  if (naissanceIndex !== -1) {
    for (let i = naissanceIndex + 1; i < Math.min(naissanceIndex + 3, lines.length); i++) {
      const line = lines[i];
      if (isGarbageLine(line)) continue;
      const stripped = stripLieuLineMarker(line);
      if (stripped === null) continue;
      const candidate = cleanLieuNaissance(stripped);
      if (isAcceptableLieuCandidate(candidate)) {
        console.debug("[Wafacash OCR] lieu: matched via label+next-line strategy");
        return candidate;
      }
    }
  }

  // No reliable candidate — leave empty for manual entry rather than guess.
  console.debug("[Wafacash OCR] lieu: no candidate found");
  return "";
}

export async function extractCinRecto(file: File): Promise<Partial<CinRectoFields>> {
  console.debug("[Wafacash OCR] recto: start");
  try {
    const worker = await getWorker();
    const { base, primary, invertVariant } = await buildOcrVariants(file);

    const fullText = await recognizeWithFallback(worker, primary, invertVariant);
    const zoneCinText = await recognizeCinNumberZone(worker, base);

    // Zone-crop candidates are listed first so they still win the final
    // tie-breaker (see pickBestCinCandidate) when nothing else distinguishes
    // the pool — but a full-card candidate backed by "MP" context can still
    // win over a shape-only zone-crop read.
    const zoneCandidates = collectCinCandidates(zoneCinText);
    const fullTextCandidates = collectCinCandidates(fullText);
    const cin = pickBestCinCandidate([...zoneCandidates, ...fullTextCandidates]);
    const dates = extractAndNormalizeDates(fullText);
    const { dateNaissance, dateExpiration } = assignRectoDates(fullText);
    const lieuNaissance = extractLieuNaissance(fullText);

    // Plain booleans/counts only — never log the actual recognized CIN
    // number, dates, or birth place (real personal data) to the console.
    console.debug("[Wafacash OCR] recto: done", {
      cinFound: !!cin,
      cinCandidateCount: zoneCandidates.length + fullTextCandidates.length,
      datesFound: dates.length,
      dateNaissanceFound: !!dateNaissance,
      dateExpirationFound: !!dateExpiration,
      lieuFound: !!lieuNaissance,
    });
    return {
      cin,
      dateNaissance,
      dateExpiration,
      lieuNaissance,
      rawText: fullText,
    };
  } catch (err) {
    console.debug("[Wafacash OCR] recto: failed, leaving fields empty", err);
    return {};
  }
}

// "N°" alone (without "état civil") is still a stop marker for the address
// below — ETAT_CIVIL_MARKER/SEXE_MARKER/REGISTRY_NUMBER_MARKER are declared
// earlier in this file (shared with the lieu-de-naissance extraction above).
const N_MARKER = /\bN\s*[°º]\b/i;

function cleanCinAddress(value: string): string {
  return value
    .replace(new RegExp(`${ETAT_CIVIL_MARKER.source}.*$`, "i"), "")
    .replace(/\b(?:é|e)tat\s*[co]ivil\b.*$/i, "")
    .replace(new RegExp(`${SEXE_MARKER.source}.*$`, "i"), "")
    .replace(new RegExp(`${REGISTRY_NUMBER_MARKER.source}.*$`), "")
    .replace(new RegExp(`${N_MARKER.source}.*$`, "i"), "")
    .replace(/\s+/g, " ")
    .trim();
}

// Lines dominated by MRZ/barcode-style noise (long runs of angle brackets,
// pipes, or all-caps/digit blocks with no spaces) are never a real address —
// filtering them out keeps the "join the next line" heuristic below from
// grabbing garbage instead of a genuine second address line.
function isGarbageLine(line: string): boolean {
  const symbolCount = (line.match(/[<>|~^]/g) ?? []).length;
  if (symbolCount >= 2) return true;
  const compact = line.replace(/\s+/g, "");
  if (compact.length >= 10 && /^[A-Z0-9<]+$/.test(compact) && symbolCount > 0) return true;
  return false;
}

const ADDRESS_STOP_MARKER = new RegExp(
  `(${ETAT_CIVIL_MARKER.source})|(${SEXE_MARKER.source})|(${N_MARKER.source})|(${REGISTRY_NUMBER_MARKER.source})`,
  "i",
);

// ---------------------------------------------------------------------------
// Address fallback line selection (used when no "Adresse" label is found at
// all — some verso photos crop it out or OCR misses the word entirely).
// The previous fallback just joined the last two non-garbage lines, which
// happily glued a noisy decorative/background line onto the real address
// line right after it. This instead scores each candidate line and only
// ever returns one that actually looks like real address content.
// ---------------------------------------------------------------------------

// A token that plausibly belongs in a real Moroccan address: either a bare
// street/lot number, or a word that's mostly uppercase Latin letters with
// no stray symbols mixed in. Lowercase-heavy or symbol-laden tokens (stray
// OCR noise like "Sae$5", "pâ5", "V0)") never qualify.
function isAddressLikeToken(token: string): boolean {
  if (/^\d+$/.test(token)) return true;
  if (/[^A-Za-zÀ-ÿ0-9]/.test(token)) return false;
  const letters = token.replace(/[^A-Za-zÀ-ÿ]/g, "");
  if (letters.length < 2) return false;
  const upperLetters = letters.replace(/[^A-ZÀ-Ÿ]/g, "");
  return upperLetters.length / letters.length >= 0.8;
}

// A line only counts as "looks like a real address" if it has none of the
// MRZ/noise symbols this task's examples showed leaking in from a badly
// read decorative/background element (">", "<", "$"), and a clear majority
// of its words are address-like tokens rather than stray lowercase OCR
// garbage.
function looksLikeAddressLine(line: string): boolean {
  if (/[<>$]/.test(line)) return false;
  const tokens = line.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return false;
  const addressLikeCount = tokens.filter(isAddressLikeToken).length;
  return addressLikeCount / tokens.length >= 0.6;
}

// Scans lines in order and returns the first one that looks like real
// address content, instead of blindly joining the last N non-garbage
// lines — the noisy line and the real address line are usually adjacent,
// so "last non-garbage line" alone doesn't reliably separate them.
function findBestAddressLine(text: string): string {
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  for (const line of lines) {
    if (isGarbageLine(line)) continue;
    if (looksLikeAddressLine(line)) return line;
  }
  return "";
}

// The leading street/lot number ("166 HAYADRARNR...") is real data but
// isn't useful as the very first thing in a free-text address field —
// only strips a single leading number, never digits appearing later in the
// address (e.g. "1735" stays).
function stripLeadingNumericNoise(value: string): string {
  return value.replace(/^\d+\s+/, "");
}

// Very narrow, explicit corrections for a couple of OCR letter-confusions
// on specific known place-name spellings — never a blind substring
// replace, always a whole-word match, so it can never corrupt an unrelated
// address token. Deliberately does NOT attempt to split concatenated words
// like "HAYADRARNR" into "HAY ADRAR NR" — guessing word boundaries inside a
// run-together string with no dictionary of Moroccan street/neighborhood
// words to check against is exactly the over-normalization this must avoid;
// that stays as one token pending manual correction.
const KNOWN_PLACE_NAME_FIXES: Record<string, string> = {
  TICIOUINE: "TIKIOUINE",
};

function applyKnownPlaceNameFixes(value: string): string {
  return value
    .split(" ")
    .map((word) => KNOWN_PLACE_NAME_FIXES[word.toUpperCase()] ?? word)
    .join(" ");
}

// Finds the line containing the "Adresse" label, keeps only the text after
// the label on that line, and — only if it isn't a stop-marker/garbage line
// itself — appends the following line (some CIN layouts wrap the address
// onto a second line before the état civil/Sexe block starts).
function extractRawAddress(text: string): string {
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const addressLineIndex = lines.findIndex((l) => /adresse/i.test(l));
  if (addressLineIndex === -1) return "";

  const afterLabel = lines[addressLineIndex].replace(/^.*?Adresse\s*[:.-]?\s*/i, "").trim();
  const parts = [afterLabel];

  const nextLine = lines[addressLineIndex + 1];
  if (nextLine && !ADDRESS_STOP_MARKER.test(nextLine) && !isGarbageLine(nextLine)) {
    parts.push(nextLine);
  }
  return parts.filter(Boolean).join(" ");
}

export async function extractCinVerso(file: File): Promise<Partial<CinVersoFields>> {
  console.debug("[Wafacash OCR] verso: start");
  try {
    const worker = await getWorker();
    const { primary, invertVariant } = await buildOcrVariants(file);
    const text = await recognizeWithFallback(worker, primary, invertVariant);

    // 1. Sexe, extracted independently of the address so a bad address
    // parse can never affect it (and vice versa).
    const sexeMatch = text.match(/\bSexe\s*[:.-]?\s*([MF])\b/i) ?? text.match(/\b(M|F)\b/);
    const sexe: "M" | "F" | "" = sexeMatch ? (sexeMatch[1].toUpperCase() as "M" | "F") : "";

    // 2. Address: label-anchored extraction, then stripped of the état
    // civil/Sexe/registry-number tail that OCR runs into it.
    const rawAddress = extractRawAddress(text);
    const cleanedAddress = cleanCinAddress(rawAddress);

    // Fallback only kicks in when no "Adresse" label was found at all, or
    // label found but cleaning wiped almost everything (e.g. OCR misread
    // "Adresse" right next to Sexe) — picks the single best-scoring address
    // line instead of blindly joining the last two non-garbage lines.
    let adresse = cleanedAddress;
    if (adresse.length < 5) {
      const fallbackLine = findBestAddressLine(text);
      adresse = cleanCinAddress(fallbackLine) || fallbackLine;
    }
    if (adresse) {
      adresse = applyKnownPlaceNameFixes(stripLeadingNumericNoise(adresse));
    }
    // A document header is never a real address — same rejection used for
    // lieuNaissance, kept as a last safety net here too.
    if (isDocumentHeaderLine(adresse)) adresse = "";

    // 3. CIN, best-effort: some layouts show it again in the verso's own
    // MRZ line, which can be more reliable than a noisy recto read (see
    // collectCinCandidates/pickBestCinCandidate above). Not currently
    // merged into the form's N° CIN field.
    const cin = pickBestCinCandidate(collectCinCandidates(text));

    // Plain booleans only — never log the actual recognized address/sexe/
    // CIN (real personal data) to the console.
    console.debug("[Wafacash OCR] verso: done", {
      sexeFound: !!sexe,
      adresseFound: !!adresse,
      cinFound: !!cin,
    });
    return { sexe, adresse, cin, rawText: text };
  } catch (err) {
    console.debug("[Wafacash OCR] verso: failed, leaving fields empty", err);
    return {};
  }
}

export function titreFromSexe(sexe: string): "Mr" | "Ms" {
  return sexe === "F" ? "Ms" : "Mr";
}

// Best-effort cross-check between the recto's own CIN read and the verso's
// (see CinVersoFields.cin above). extractCinRecto/extractCinVerso run on
// two separate photos with no shared state, so this can only ever be
// called by code that already has both results (e.g. after
// `Promise.all([extractCinRecto(...), extractCinVerso(...)])`) — it isn't
// called from anywhere in this file today. Purely informational: logs a
// console warning and returns, never throws, never blocks, never touches
// any field the form actually uses. Never logs the actual CIN values.
export function warnIfCinMismatch(rectoCin: string, versoCin: string): void {
  if (!rectoCin || !versoCin) return;
  if (rectoCin.toUpperCase() === versoCin.toUpperCase()) return;
  console.warn("[Wafacash OCR] Possible mismatched CIN recto/verso");
}
