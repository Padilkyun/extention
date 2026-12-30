import { getDocument, GlobalWorkerOptions } from './pdfjs/pdf.mjs';
import { runLocalOcr } from './ocr-engine.js';

const PDF_WORKER_URL =
  typeof chrome !== 'undefined' && chrome.runtime?.getURL
    ? chrome.runtime.getURL('lib/pdfjs/pdf.worker.mjs')
    : '/lib/pdfjs/pdf.worker.mjs';

GlobalWorkerOptions.workerSrc = PDF_WORKER_URL;

/**
 * Extract selectable text from a PDF and locally OCR scanned pages.
 * @param {Blob|ArrayBuffer|Uint8Array} source
 * @param {{ maxPages?: number, maxChars?: number, onProgress?: (message: string) => void }} [options]
 * @returns {Promise<{ text: string, pageCount: number, processedPages: number, ocrPages: number }>}
 */
export async function extractPdfKnowledge(source, options = {}) {
  const { maxPages = 30, maxChars = 16000, onProgress } = options;
  onProgress?.('Opening PDF locally...');
  const data =
    source instanceof Blob
      ? new Uint8Array(await source.arrayBuffer())
      : source instanceof ArrayBuffer
        ? new Uint8Array(source)
        : source;
  const loadingTask = getDocument({
    data,
    isEvalSupported: false,
    useWorkerFetch: false
  });
  loadingTask.onProgress = ({ loaded, total }) => {
    if (total) onProgress?.(`Loading PDF ${Math.round((loaded / total) * 100)}%...`);
  };

  let pdfDocument;
  try {
    pdfDocument = await loadingTask.promise;
    const processedPages = Math.min(pdfDocument.numPages, maxPages);
    const sections = [];
    let remainingChars = maxChars;
    let ocrPages = 0;

    for (let pageNumber = 1; pageNumber <= processedPages && remainingChars > 0; pageNumber++) {
      onProgress?.(`Reading PDF page ${pageNumber}/${processedPages}...`);
      const page = await pdfDocument.getPage(pageNumber);
      const content = await page.getTextContent();
      let text = content.items
        .map((item) => (typeof item.str === 'string' ? item.str : ''))
        .filter(Boolean)
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();

      if (text.length < 24) {
        const baseViewport = page.getViewport({ scale: 1 });
        const scale = Math.min(1.5, 2200 / Math.max(baseViewport.width, baseViewport.height));
        const viewport = page.getViewport({ scale });
        const canvas = globalThis.document.createElement('canvas');
        canvas.width = Math.ceil(viewport.width);
        canvas.height = Math.ceil(viewport.height);
        const context = canvas.getContext('2d', { alpha: false });
        if (!context) throw new Error(`Could not create canvas for PDF page ${pageNumber}.`);

        try {
          await page.render({ canvasContext: context, viewport }).promise;
          onProgress?.(`Running local OCR on PDF page ${pageNumber}/${processedPages}...`);
          const result = await runLocalOcr(canvas, {
            onProgress: (progress, status) =>
              onProgress?.(`Local OCR ${progress}% - ${status} (PDF page ${pageNumber})...`)
          });
          if (result.text) {
            text = text ? `${text}\n${result.text}` : result.text;
            ocrPages++;
          }
        } finally {
          canvas.width = 0;
          canvas.height = 0;
        }
      }

      if (text) {
        const section = `Page ${pageNumber}:\n${text}`.slice(0, remainingChars);
        sections.push(section);
        remainingChars -= section.length;
      }
      page.cleanup();
    }

    if (pdfDocument.numPages > processedPages) {
      sections.push(`[Only the first ${processedPages} of ${pdfDocument.numPages} pages were processed.]`);
    }

    return {
      text: sections.join('\n\n'),
      pageCount: pdfDocument.numPages,
      processedPages,
      ocrPages
    };
  } finally {
    if (pdfDocument) await pdfDocument.destroy();
    else await loadingTask.destroy();
  }
}
