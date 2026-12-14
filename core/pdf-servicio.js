/**
 * core/pdf-servicio.js — Carga única de PDF.js (versión fija) con Web Worker.
 *
 * Versión fijada: pdfjs-dist@4.10.38
 * Usa un Web Worker mediante Blob ESM para evitar bloqueos de origen cruzado (CORS)
 * en GitHub Pages / Netlify y capturar errores directamente desde el Worker.
 */

export const PDFJS_VERSION = '4.10.38';
const BASE_CDN = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VERSION}`;
const URL_LIB = `${BASE_CDN}/build/pdf.min.mjs`;
const URL_WORKER = `${BASE_CDN}/build/pdf.worker.min.mjs`;
const URL_CMAPS = `${BASE_CDN}/cmaps/`;
const URL_FUENTES = `${BASE_CDN}/standard_fonts/`;

let promesaLib = null;
let urlBlobWorker = null;

function obtenerUrlBlobWorker() {
  if (!urlBlobWorker) {
    const codigo = `import "${URL_WORKER}";`;
    const blob = new Blob([codigo], { type: 'text/javascript' });
    urlBlobWorker = URL.createObjectURL(blob);
  }
  return urlBlobWorker;
}

/**
 * Carga la librería PDF.js una sola vez.
 * @param {import('./errores.js').GestorErrores} [errores]
 * @returns {Promise<any>}
 */
export async function cargarPdfJs(errores) {
  if (!promesaLib) {
    promesaLib = import(URL_LIB)
      .then((mod) => {
        mod.GlobalWorkerOptions.workerSrc = obtenerUrlBlobWorker();
        return mod;
      })
      .catch((err) => {
        promesaLib = null;
        if (errores) {
          errores.error(
            'pdf',
            'PDF-001',
            'No se pudo cargar el motor PDF.js. Comprueba tu conexión a internet.',
            err
          );
        }
        throw err;
      });
  }
  return promesaLib;
}

/**
 * Abre un documento PDF desde un ArrayBuffer o Uint8Array usando un Web Worker dedicado
 * para liberar toda la memoria al cerrar el libro y capturar fallos del Worker.
 *
 * @param {ArrayBuffer|Uint8Array} datosBinarios
 * @param {import('./errores.js').GestorErrores} errores
 * @returns {Promise<{ pdfDoc: any, cerrar: () => Promise<void> }>}
 */
export async function abrirDocumentoPdf(datosBinarios, errores) {
  const pdfjs = await cargarPdfJs(errores);

  // Copia defensiva a Uint8Array para evitar transferir/desconectar el búfer original
  const bytes = datosBinarios instanceof Uint8Array
    ? new Uint8Array(datosBinarios)
    : new Uint8Array(datosBinarios.slice(0));

  let workerNativo = null;
  let pdfWorker = null;

  try {
    workerNativo = new Worker(obtenerUrlBlobWorker(), { type: 'module' });
    workerNativo.addEventListener('error', (ev) => {
      errores.error(
        'pdf-worker',
        'PDF-W01',
        'Error en el proceso secundario (Web Worker) de PDF.js.',
        { mensaje: ev.message, archivo: ev.filename, linea: ev.lineno }
      );
    });
    workerNativo.addEventListener('messageerror', (ev) => {
      errores.error(
        'pdf-worker',
        'PDF-W02',
        'Error al recibir datos desde el Web Worker de PDF.js.',
        { tipo: ev.type }
      );
    });
    pdfWorker = new pdfjs.PDFWorker({ port: workerNativo });
  } catch (err) {
    // Si el navegador no permite Worker dedicado por puerto, PDF.js usará GlobalWorkerOptions.workerSrc
    errores.warn(
      'pdf-worker',
      'PDF-W03',
      'Se usará el Web Worker estándar de PDF.js.',
      err
    );
  }

  const tarea = pdfjs.getDocument({
    data: bytes,
    worker: pdfWorker || undefined,
    cMapUrl: URL_CMAPS,
    cMapPacked: true,
    standardFontDataUrl: URL_FUENTES,
    isEvalSupported: false,
    useSystemFonts: true
  });

  const pdfDoc = await tarea.promise;

  const cerrar = async () => {
    try {
      await pdfDoc.destroy();
    } catch {
      // Ignorar errores al destruir un documento ya cerrado
    }
    try {
      if (pdfWorker) await pdfWorker.destroy();
    } catch {
      // Ignorar
    }
    try {
      if (workerNativo) workerNativo.terminate();
    } catch {
      // Ignorar
    }
  };

  return { pdfDoc, cerrar };
}
