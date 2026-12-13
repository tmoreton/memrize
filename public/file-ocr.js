// All assets come from the workspace. Tesseract runs in a dedicated worker
// and receives only the pixels drawn on the canvas.
import reader from './reader.js';

const pageLimit = 12;
const pixelLimit = 4000000;
const textLimit = 76800;

async function bounded(operation) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Text recognition timed out. Try a smaller image or PDF.')), 60000);
  });
  try { return await Promise.race([operation, timeout]); }
  finally { clearTimeout(timer); }
}

function ratio(width, height, preferred) {
  const scale = Math.min(preferred, 4096 / Math.max(width, height), Math.sqrt(pixelLimit / (width * height)));
  if (!Number.isFinite(scale) || scale <= 0 || Math.min(width, height) * scale < 1) throw new Error('Invalid page size.');
  return scale;
}

async function renderImage(canvas, file, bytes) {
  const image = await createImageBitmap(new Blob([bytes], { type: file.mime }));
  try {
    const scale = ratio(image.width, image.height, 1);
    canvas.width = image.width * scale;
    canvas.height = image.height * scale;
    const context = canvas.getContext('2d');
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
  } finally {
    image.close();
  }
}

async function renderPage(canvas, pdf, index) {
  const page = await pdf.getPage(index);
  try {
    const { width, height } = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: ratio(width, height, 2.5) });
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    await page.render({ canvasContext: canvas.getContext('2d'), viewport, annotationMode: 0 }).promise;
  } finally {
    page.cleanup();
  }
}

export async function scan(file, bytes, progress) {
  let task, worker;
  const canvas = document.createElement('canvas');
  try {
    progress('Preparing the text reader…');
    if (file.mime === 'application/pdf' || /\.pdf$/iu.test(file.name)) {
      const { getDocument } = await import('./pdf.js');
      task = getDocument({ data: bytes.slice(), isEvalSupported: false, useWorkerFetch: false,
        useWasm: false, disableFontFace: true, enableXfa: false, maxImageSize: 16000000, verbosity: 0 });
    }
    const pdf = task && await bounded(task.promise);
    // A failed language download reaches the worker error callback before
    // the initialization promise settles. Let the user retry either failure.
    worker = await bounded(new Promise((resolve, reject) => {
      reader.createWorker('eng', 1, {
        workerPath: '/ocr/worker.js', workerBlobURL: false, corePath: '/ocr/core.js',
        langPath: '/ocr', gzip: false, cacheMethod: 'none',
        errorHandler: () => reject(new Error('Cannot load the text reader. Check your connection and retry.')),
      }).then(resolve, reject);
    }));
    const ocrPages = [];
    const pages = pdf?.numPages ?? 1;
    const count = Math.min(pageLimit, pages);
    let remaining = textLimit, ocrTruncated = pages > count;
    for (let n = 1; n <= count; n++) {
      progress('Reading page ' + n + ' of ' + count + '…');
      await bounded(pdf ? renderPage(canvas, pdf, n) : renderImage(canvas, file, bytes));
      const { data } = await bounded(worker.recognize(canvas));
      const text = data.text.trim().replace(/\n{2,}/gu, '\n');
      ocrPages.push(text.slice(0, remaining).replace(/[\uD800-\uDBFF]$/u, ''));
      if (text.length > remaining || (n < count && remaining - text.length <= 2)) {
        ocrTruncated = true;
        break;
      }
      remaining -= text.length + 2;
    }
    progress('Updating search…');
    return { ocrPages, ocrTruncated };
  } catch (error) {
    if (error instanceof Error) throw error;
    throw new Error('Could not read this image or PDF. Try an unlocked, higher-resolution copy.');
  } finally {
    await worker?.terminate();
    await task?.destroy();
    canvas.width = canvas.height = 0;
  }
}
