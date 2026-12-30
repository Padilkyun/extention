/**
 * Local Native OCR Engine (Browser TextDetector + Bundled Tesseract WASM)
 * Runs 100% locally in the browser — NO images are ever sent to the LLM.
 */

let cachedWorker = null;

function getOcrBaseUrl() {
  if (typeof chrome !== 'undefined' && chrome.runtime?.getURL) {
    return chrome.runtime.getURL('lib/ocr/');
  }
  return '/lib/ocr/';
}

/**
 * Load Tesseract.js script into global scope if not already loaded.
 */
async function ensureTesseractLoaded() {
  if (window.Tesseract) return window.Tesseract;

  await new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = `${getOcrBaseUrl()}tesseract.min.js`;
    script.onload = resolve;
    script.onerror = () => reject(new Error('Failed to load local tesseract.min.js'));
    document.head.appendChild(script);
  });

  if (!window.Tesseract) {
    throw new Error('Tesseract global not available after loading script.');
  }
  return window.Tesseract;
}

/**
 * Try browser-native Shape Detection TextDetector API if available.
 * @param {string|Blob|HTMLImageElement|HTMLCanvasElement} imageSource
 * @returns {Promise<{ text: string, engine: string } | null>}
 */
async function tryNativeTextDetector(imageSource) {
  if (typeof window.TextDetector !== 'function') return null;
  try {
    let bitmapSource = imageSource;
    if (typeof imageSource === 'string') {
      const resp = await fetch(imageSource);
      const blob = await resp.blob();
      bitmapSource = await createImageBitmap(blob);
    } else if (imageSource instanceof Blob) {
      bitmapSource = await createImageBitmap(imageSource);
    }
    const detector = new window.TextDetector();
    const blocks = await detector.detect(bitmapSource);
    const text = blocks.map((b) => b.rawValue).filter(Boolean).join('\n').trim();
    if (text) {
      return { text, engine: 'Browser Native TextDetector' };
    }
  } catch {
    // Fall back to local Tesseract WASM
  }
  return null;
}

/**
 * Get or initialize cached local Tesseract WASM worker.
 * @param {(pct: number, status: string) => void} [onProgress]
 */
async function getTesseractWorker(onProgress) {
  if (cachedWorker) return cachedWorker;

  const Tesseract = await ensureTesseractLoaded();
  const base = getOcrBaseUrl();

  cachedWorker = await Tesseract.createWorker(
    'eng',
    1,
    {
      logger: (m) => {
        if (onProgress) {
          const progress = typeof m.progress === 'number' ? Math.round(m.progress * 100) : 0;
          onProgress(progress, m.status || 'ocr');
        }
      }
    },
    {
      workerPath: `${base}worker.min.js`,
      corePath: `${base}tesseract-core-lstm.wasm.js`,
      langPath: base,
      workerBlobURL: false
    }
  );

  return cachedWorker;
}

/**
 * Run local OCR on an image (dataUrl, Blob, File, or URL).
 * Returns extracted plain text only.
 * @param {string|Blob} imageSource
 * @param {{ onProgress?: (pct: number, status: string) => void, preferTesseract?: boolean }} [options]
 * @returns {Promise<{ text: string, confidence: number | null, engine: string, durationMs: number }>}
 */
export async function runLocalOcr(imageSource, options = {}) {
  const started = Date.now();
  const { onProgress, preferTesseract = false } = options;

  if (!preferTesseract) {
    onProgress?.(10, 'Checking native browser OCR...');
    const nativeRes = await tryNativeTextDetector(imageSource);
    if (nativeRes) {
      return {
        text: nativeRes.text,
        confidence: null,
        engine: nativeRes.engine,
        durationMs: Date.now() - started
      };
    }
  }

  onProgress?.(15, 'Initializing local Tesseract WASM...');
  const worker = await getTesseractWorker(onProgress);

  onProgress?.(40, 'Recognizing text locally...');
  const result = await worker.recognize(imageSource);
  const text = (result?.data?.text || '').trim();
  const confidence =
    typeof result?.data?.confidence === 'number'
      ? Math.round(result.data.confidence)
      : null;

  return {
    text,
    confidence,
    engine: 'Local Tesseract WASM',
    durationMs: Date.now() - started
  };
}
