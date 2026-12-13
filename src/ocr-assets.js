import { readFile } from 'node:fs/promises';

// Ship the recognizer, language data and PDF renderer with the workspace.
// Only this dedicated worker may compile WebAssembly. No CDN or uploads to
// an OCR provider, and no user-selected paths into the dependency tree.
const assets = new Map([
  ['/ocr/scan.js', '../public/file-ocr.js'],
  ['/ocr/reader.js', 'tesseract.js/dist/tesseract.esm.min.js'],
  ['/ocr/worker.js', 'tesseract.js/dist/worker.min.js'],
  ['/ocr/core.js', 'tesseract.js-core/tesseract-core-lstm.wasm.js'],
  ['/ocr/pdf.js', 'unpdf/dist/pdfjs.mjs'],
  ['/ocr/eng.traineddata', '@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz'],
]);

export async function serveOcrAsset(path, response) {
  const file = assets.get(path);
  if (!file) return false;
  const data = await readFile(new URL('../node_modules/' + file, import.meta.url));
  response.setHeader('Cache-Control', 'private, max-age=3600');
  if (path === '/ocr/worker.js') {
    response.setHeader('Content-Security-Policy',
      "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'");
  }
  if (file.endsWith('.gz')) {
    response.setHeader('Content-Type', 'application/octet-stream');
    response.setHeader('Content-Encoding', 'gzip');
  } else response.setHeader('Content-Type', 'text/javascript; charset=utf-8');
  response.end(data);
  return true;
}
