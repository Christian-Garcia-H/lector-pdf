/**
 * modules/biblioteca/index.js — Pantalla de inicio, gestión de libros,
 * importación de PDF y detección de documentos escaneados.
 *
 * Interfaz del módulo:
 * - Recibe (eventos):
 *   - 'almacenamiento:libros-cambiaron' -> recarga el catálogo
 *   - 'navegacion:mostrar-biblioteca'   -> muestra esta vista
 * - Entrega (eventos):
 *   - 'lector:abrir-libro'              -> { libroId }
 *   - 'ajustes:abrir'                   -> abre el panel de ajustes
 * - Errores posibles:
 *   - BIB-001: Error al importar o analizar un archivo PDF.
 *   - BIB-002: Archivo no válido (no es PDF).
 *   - BIB-003: Error al generar la portada.
 */

import { icono } from '../../core/iconos.js';
import { abrirDocumentoPdf } from '../../core/pdf-servicio.js';

const MENSAJE_ESCANEADO =
  'Este PDF parece escaneado. La app no puede reorganizar, buscar ni resaltar su texto. Usa un PDF con texto seleccionable.';

/** Umbral mínimo de caracteres promedio por página muestreada para considerar texto seleccionable */
const MIN_CARACTERES_TEXTO = 25;

let contexto = null;
let contenedor = null;
let capaPaneles = null;
let libros = [];
let desuscripciones = [];
let urlsPortadas = [];

const estadoUI = {
  busqueda: '',
  orden: 'reciente', // 'reciente' | 'nombre' | 'progreso'
  estante: 'Todos',
  vista: 'cuadricula', // 'cuadricula' | 'lista'
  importando: false,
  progresoImportacion: ''
};

function escapar(texto) {
  const d = document.createElement('div');
  d.textContent = String(texto ?? '');
  return d.innerHTML;
}

function formatearFecha(ts) {
  if (!ts) return 'Sin abrir';
  const fecha = new Date(ts);
  const ahora = Date.now();
  const diffMin = Math.floor((ahora - ts) / 60000);
  if (diffMin < 1) return 'Hace un momento';
  if (diffMin < 60) return `Hace ${diffMin} min`;
  const diffHoras = Math.floor(diffMin / 60);
  if (diffHoras < 24) return `Hace ${diffHoras} h`;
  return fecha.toLocaleDateString('es-ES', { day: 'numeric', month: 'short' });
}

function formatearTamano(bytes) {
  if (!bytes) return '—';
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function generarId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return `lib_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
}

function limpiarUrlsPortadas() {
  for (const url of urlsPortadas) {
    URL.revokeObjectURL(url);
  }
  urlsPortadas = [];
}

function crearUrlPortada(blob) {
  if (!blob) return null;
  const url = URL.createObjectURL(blob);
  urlsPortadas.push(url);
  return url;
}

/**
 * Revisa varias páginas repartidas por el PDF para detectar si es escaneado.
 * Devuelve true si el promedio de caracteres de texto es muy bajo.
 */
async function detectarSiEsEscaneado(pdfDoc) {
  const total = pdfDoc.numPages;
  if (total === 0) return false;

  // Elegir hasta 5 páginas repartidas (evitando la portada si el libro tiene varias páginas)
  const indices = new Set();
  if (total <= 5) {
    for (let i = 1; i <= total; i++) indices.add(i);
  } else {
    const inicio = 2;
    const fin = total;
    for (let k = 0; k < 5; k++) {
      const p = Math.round(inicio + ((fin - inicio) * k) / 4);
      indices.add(Math.min(Math.max(1, p), total));
    }
  }

  let totalCaracteres = 0;
  let paginasRevisadas = 0;

  for (const numPag of indices) {
    try {
      const pagina = await pdfDoc.getPage(numPag);
      const contenidoTexto = await pagina.getTextContent();
      const texto = contenidoTexto.items.map((it) => it.str || '').join('').replace(/\s+/g, '');
      totalCaracteres += texto.length;
      paginasRevisadas += 1;
      pagina.cleanup();
    } catch {
      // Si falla una página puntual, seguimos con las demás
    }
  }

  if (paginasRevisadas === 0) return false;
  const promedio = totalCaracteres / paginasRevisadas;
  return promedio < MIN_CARACTERES_TEXTO;
}

/**
 * Renderiza la primera página del PDF a un Blob JPEG ligero para usar como portada.
 */
async function generarPortadaBlob(pdfDoc, errores) {
  try {
    const pagina = await pdfDoc.getPage(1);
    const vistaBase = pagina.getViewport({ scale: 1 });
    const anchoObjetivo = 280;
    const escala = Math.min(anchoObjetivo / vistaBase.width, 1.5);
    const viewport = pagina.getViewport({ scale: escala });

    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.floor(viewport.width));
    canvas.height = Math.max(1, Math.floor(viewport.height));
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    await pagina.render({ canvasContext: ctx, viewport }).promise;
    pagina.cleanup();

    const blob = await new Promise((resolver) => canvas.toBlob(resolver, 'image/jpeg', 0.8));
    canvas.width = 0;
    canvas.height = 0;
    return blob;
  } catch (err) {
    errores.warn('biblioteca', 'BIB-003', 'No se pudo generar la portada del libro.', err);
    return null;
  }
}

/**
 * Muestra el diálogo de confirmación cuando un PDF parece escaneado.
 * Devuelve true si el usuario decide guardarlo solo para modo original, false si cancela.
 */
function preguntarGuardarEscaneado(nombreArchivo) {
  return new Promise((resolver) => {
    const fondo = document.createElement('div');
    fondo.className = 'panel-fondo';
    fondo.innerHTML = `
      <div class="panel" role="dialog" aria-modal="true" aria-label="PDF escaneado detectado">
        <div class="panel__encabezado">
          <h2 class="panel__titulo">PDF sin texto seleccionable</h2>
          <button type="button" class="btn--icono" data-accion="cancelar" aria-label="Cerrar">
            ${icono('cerrar')}
          </button>
        </div>
        <div class="panel__contenido">
          <p class="texto-secundario">${escapar(nombreArchivo)}</p>
          <div class="nota-alerta">${escapar(MENSAJE_ESCANEADO)}</div>
          <p class="texto-secundario">
            Puedes cancelarlo o guardarlo únicamente para consultarlo en modo página original.
          </p>
        </div>
        <div class="panel__acciones">
          <button type="button" class="btn" data-accion="cancelar">Cancelar</button>
          <button type="button" class="btn btn--primario" data-accion="guardar">Guardar en modo original</button>
        </div>
      </div>
    `;

    const finalizar = (aceptado) => {
      fondo.remove();
      resolver(aceptado);
    };

    fondo.querySelectorAll('[data-accion="cancelar"]').forEach((b) =>
      b.addEventListener('click', () => finalizar(false))
    );
    fondo.querySelector('[data-accion="guardar"]').addEventListener('click', () => finalizar(true));
    capaPaneles.appendChild(fondo);
  });
}

/**
 * Abre el panel de importación con selector múltiple y aviso sobre PDF escaneados.
 */
function abrirPanelImportar() {
  const estantesExistentes = obtenerEstantesDisponibles().filter((e) => e !== 'Todos');

  const fondo = document.createElement('div');
  fondo.className = 'panel-fondo';
  fondo.innerHTML = `
    <div class="panel" role="dialog" aria-modal="true" aria-label="Importar libros PDF">
      <div class="panel__encabezado">
        <h2 class="panel__titulo">Importar PDF</h2>
        <button type="button" class="btn--icono" data-accion="cerrar" aria-label="Cerrar">
          ${icono('cerrar')}
        </button>
      </div>
      <div class="panel__contenido">
        <div class="nota-alerta nota-alerta--info">
          Los archivos se guardan directamente en tu teléfono para leerlos sin conexión.
          <br><br>
          <strong>Nota sobre PDF escaneados:</strong> esta versión no incluye OCR. Si un PDF está escaneado como imagen, solo podrá verse en modo original (sin reorganizar texto, buscar ni resaltar).
        </div>

        <div>
          <label class="etiqueta" for="imp-estante">Estante / Materia (opcional)</label>
          <input id="imp-estante" class="campo" type="text" list="lista-estantes-sugeridos"
            placeholder="Ej. Termodinámica, Circuitos, Cálculo" value="Sin clasificar">
          <datalist id="lista-estantes-sugeridos">
            ${estantesExistentes.map((e) => `<option value="${escapar(e)}"></option>`).join('')}
          </datalist>
        </div>

        <input id="imp-archivos" type="file" accept="application/pdf,.pdf" multiple hidden>
      </div>
      <div class="panel__acciones">
        <button type="button" class="btn" data-accion="cerrar">Cancelar</button>
        <button type="button" class="btn btn--primario" data-accion="elegir">
          ${icono('mas', 'icono icono--sm')}
          <span>Elegir uno o varios PDF</span>
        </button>
      </div>
    </div>
  `;

  const cerrar = () => fondo.remove();
  fondo.addEventListener('click', (ev) => {
    if (ev.target === fondo) cerrar();
  });
  fondo.querySelectorAll('[data-accion="cerrar"]').forEach((b) => b.addEventListener('click', cerrar));

  const inputArchivo = fondo.querySelector('#imp-archivos');
  const inputEstante = fondo.querySelector('#imp-estante');

  fondo.querySelector('[data-accion="elegir"]').addEventListener('click', () => {
    inputArchivo.click();
  });

  inputArchivo.addEventListener('change', async () => {
    const lista = Array.from(inputArchivo.files || []);
    const estante = (inputEstante.value || '').trim() || 'Sin clasificar';
    cerrar();
    if (lista.length > 0) {
      await importarArchivos(lista, estante);
    }
  });

  capaPaneles.appendChild(fondo);
}

/**
 * Procesa uno o varios archivos PDF elegidos por el usuario.
 */
async function importarArchivos(archivos, estante) {
  const { bus, errores } = contexto;
  estadoUI.importando = true;
  let importados = 0;

  for (let i = 0; i < archivos.length; i++) {
    const archivo = archivos[i];
    estadoUI.progresoImportacion = `Analizando ${i + 1} de ${archivos.length}: ${archivo.name}`;
    renderizar();

    const esPdf =
      archivo.type === 'application/pdf' || archivo.name.toLowerCase().endsWith('.pdf');
    if (!esPdf) {
      errores.warn('biblioteca', 'BIB-002', `"${archivo.name}" no es un archivo PDF.`);
      continue;
    }

    let docManejador = null;
    try {
      const buffer = await archivo.arrayBuffer();
      docManejador = await abrirDocumentoPdf(buffer, errores);
      const { pdfDoc } = docManejador;

      // Comprobar si parece escaneado
      const esEscaneado = await detectarSiEsEscaneado(pdfDoc);
      if (esEscaneado) {
        const aceptar = await preguntarGuardarEscaneado(archivo.name);
        if (!aceptar) {
          await docManejador.cerrar();
          docManejador = null;
          continue;
        }
      }

      // Extraer metadatos básicos
      let titulo = archivo.name.replace(/\.pdf$/i, '');
      let autor = '';
      try {
        const metaPdf = await pdfDoc.getMetadata();
        const info = metaPdf?.info || {};
        if (info.Title && String(info.Title).trim().length > 1) {
          titulo = String(info.Title).trim();
        }
        if (info.Author && String(info.Author).trim().length > 0) {
          autor = String(info.Author).trim();
        }
      } catch {
        // Usar nombre de archivo si falla lectura de metadatos
      }

      const portadaBlob = await generarPortadaBlob(pdfDoc, errores);
      const totalPaginas = pdfDoc.numPages || 1;

      await docManejador.cerrar();
      docManejador = null;

      const ahora = Date.now();
      const meta = {
        id: generarId(),
        titulo,
        autor,
        estante,
        totalPaginas,
        paginaActual: 1,
        progreso: 0,
        portadaBlob,
        esEscaneado,
        tamanoBytes: archivo.size,
        fechaImportacion: ahora,
        ultimaApertura: 0
      };

      await bus.solicitar('almacenamiento:guardar-libro', { meta, archivoBuffer: buffer });
      importados += 1;
    } catch (err) {
      if (docManejador) await docManejador.cerrar();
      errores.error('biblioteca', 'BIB-001', `No se pudo importar "${archivo.name}".`, err);
    }
  }

  estadoUI.importando = false;
  estadoUI.progresoImportacion = '';
  if (importados > 0) {
    errores.info(
      'biblioteca',
      'BIB-OK',
      importados === 1 ? 'Libro importado correctamente.' : `${importados} libros importados.`,
      null,
      true
    );
  }
  await cargarLibros();
}

/**
 * Menú contextual (al mantener presionado o tocar ···) de un libro.
 */
function abrirMenuLibro(libro) {
  const fondo = document.createElement('div');
  fondo.className = 'panel-fondo';
  fondo.innerHTML = `
    <div class="panel" role="dialog" aria-modal="true" aria-label="Opciones del libro">
      <div class="panel__encabezado">
        <h2 class="panel__titulo">${escapar(libro.titulo)}</h2>
        <button type="button" class="btn--icono" data-accion="cerrar" aria-label="Cerrar">
          ${icono('cerrar')}
        </button>
      </div>
      <div class="panel__contenido">
        <div class="menu-lista">
          <button type="button" class="menu-lista__item" data-op="renombrar">
            ${icono('editar')}
            <span>Renombrar título y autor</span>
          </button>
          <button type="button" class="menu-lista__item" data-op="estante">
            ${icono('carpeta')}
            <span>Mover de estante (${escapar(libro.estante || 'Sin clasificar')})</span>
          </button>
          <button type="button" class="menu-lista__item" data-op="info">
            ${icono('info')}
            <span>Ver información</span>
          </button>
          <button type="button" class="menu-lista__item menu-lista__item--peligro" data-op="eliminar">
            ${icono('basura')}
            <span>Eliminar del dispositivo</span>
          </button>
        </div>
      </div>
    </div>
  `;

  const cerrar = () => fondo.remove();
  fondo.addEventListener('click', (ev) => {
    if (ev.target === fondo) cerrar();
  });
  fondo.querySelector('[data-accion="cerrar"]').addEventListener('click', cerrar);

  fondo.querySelector('[data-op="renombrar"]').addEventListener('click', () => {
    cerrar();
    abrirDialogoRenombrar(libro);
  });
  fondo.querySelector('[data-op="estante"]').addEventListener('click', () => {
    cerrar();
    abrirDialogoEstante(libro);
  });
  fondo.querySelector('[data-op="info"]').addEventListener('click', () => {
    cerrar();
    abrirDialogoInfo(libro);
  });
  fondo.querySelector('[data-op="eliminar"]').addEventListener('click', () => {
    cerrar();
    abrirDialogoEliminar(libro);
  });

  capaPaneles.appendChild(fondo);
}

function abrirDialogoRenombrar(libro) {
  const fondo = document.createElement('div');
  fondo.className = 'panel-fondo';
  fondo.innerHTML = `
    <div class="panel" role="dialog" aria-modal="true" aria-label="Renombrar libro">
      <div class="panel__encabezado">
        <h2 class="panel__titulo">Editar título y autor</h2>
        <button type="button" class="btn--icono" data-accion="cerrar" aria-label="Cerrar">${icono('cerrar')}</button>
      </div>
      <div class="panel__contenido">
        <div>
          <label class="etiqueta" for="ed-titulo">Título</label>
          <input id="ed-titulo" class="campo" type="text" value="${escapar(libro.titulo)}">
        </div>
        <div>
          <label class="etiqueta" for="ed-autor">Autor</label>
          <input id="ed-autor" class="campo" type="text" value="${escapar(libro.autor || '')}" placeholder="Opcional">
        </div>
      </div>
      <div class="panel__acciones">
        <button type="button" class="btn" data-accion="cerrar">Cancelar</button>
        <button type="button" class="btn btn--primario" data-accion="guardar">Guardar</button>
      </div>
    </div>
  `;
  const cerrar = () => fondo.remove();
  fondo.querySelectorAll('[data-accion="cerrar"]').forEach((b) => b.addEventListener('click', cerrar));
  fondo.querySelector('[data-accion="guardar"]').addEventListener('click', async () => {
    const titulo = fondo.querySelector('#ed-titulo').value.trim();
    const autor = fondo.querySelector('#ed-autor').value.trim();
    if (!titulo) return;
    await contexto.bus.solicitar('almacenamiento:actualizar-libro', { id: libro.id, titulo, autor });
    cerrar();
  });
  capaPaneles.appendChild(fondo);
}

function abrirDialogoEstante(libro) {
  const estantesExistentes = obtenerEstantesDisponibles().filter((e) => e !== 'Todos');
  const fondo = document.createElement('div');
  fondo.className = 'panel-fondo';
  fondo.innerHTML = `
    <div class="panel" role="dialog" aria-modal="true" aria-label="Mover de estante">
      <div class="panel__encabezado">
        <h2 class="panel__titulo">Mover de estante</h2>
        <button type="button" class="btn--icono" data-accion="cerrar" aria-label="Cerrar">${icono('cerrar')}</button>
      </div>
      <div class="panel__contenido">
        <div>
          <label class="etiqueta" for="ed-estante">Nombre del estante o materia</label>
          <input id="ed-estante" class="campo" type="text" list="estantes-mover"
            value="${escapar(libro.estante || 'Sin clasificar')}">
          <datalist id="estantes-mover">
            ${estantesExistentes.map((e) => `<option value="${escapar(e)}"></option>`).join('')}
          </datalist>
        </div>
      </div>
      <div class="panel__acciones">
        <button type="button" class="btn" data-accion="cerrar">Cancelar</button>
        <button type="button" class="btn btn--primario" data-accion="guardar">Mover</button>
      </div>
    </div>
  `;
  const cerrar = () => fondo.remove();
  fondo.querySelectorAll('[data-accion="cerrar"]').forEach((b) => b.addEventListener('click', cerrar));
  fondo.querySelector('[data-accion="guardar"]').addEventListener('click', async () => {
    const estante = fondo.querySelector('#ed-estante').value.trim() || 'Sin clasificar';
    await contexto.bus.solicitar('almacenamiento:actualizar-libro', { id: libro.id, estante });
    cerrar();
  });
  capaPaneles.appendChild(fondo);
}

function abrirDialogoInfo(libro) {
  const fondo = document.createElement('div');
  fondo.className = 'panel-fondo';
  fondo.innerHTML = `
    <div class="panel" role="dialog" aria-modal="true" aria-label="Información del libro">
      <div class="panel__encabezado">
        <h2 class="panel__titulo">Información</h2>
        <button type="button" class="btn--icono" data-accion="cerrar" aria-label="Cerrar">${icono('cerrar')}</button>
      </div>
      <div class="panel__contenido">
        <p><strong>Título:</strong> ${escapar(libro.titulo)}</p>
        <p><strong>Autor:</strong> ${escapar(libro.autor || 'No especificado')}</p>
        <p><strong>Estante:</strong> ${escapar(libro.estante || 'Sin clasificar')}</p>
        <p><strong>Páginas:</strong> ${libro.totalPaginas} (en página ${libro.paginaActual || 1})</p>
        <p><strong>Progreso:</strong> ${libro.progreso || 0}%</p>
        <p><strong>Tamaño:</strong> ${formatearTamano(libro.tamanoBytes)}</p>
        <p><strong>Texto seleccionable:</strong> ${libro.esEscaneado ? 'No (PDF escaneado · solo modo original)' : 'Sí'}</p>
        <p><strong>Importado:</strong> ${new Date(libro.fechaImportacion).toLocaleDateString('es-ES')}</p>
      </div>
      <div class="panel__acciones">
        <button type="button" class="btn btn--primario" data-accion="cerrar">Cerrar</button>
      </div>
    </div>
  `;
  const cerrar = () => fondo.remove();
  fondo.querySelectorAll('[data-accion="cerrar"]').forEach((b) => b.addEventListener('click', cerrar));
  capaPaneles.appendChild(fondo);
}

function abrirDialogoEliminar(libro) {
  const fondo = document.createElement('div');
  fondo.className = 'panel-fondo';
  fondo.innerHTML = `
    <div class="panel" role="dialog" aria-modal="true" aria-label="Confirmar eliminación">
      <div class="panel__encabezado">
        <h2 class="panel__titulo">Eliminar libro</h2>
        <button type="button" class="btn--icono" data-accion="cerrar" aria-label="Cerrar">${icono('cerrar')}</button>
      </div>
      <div class="panel__contenido">
        <p>¿Seguro que deseas eliminar <strong>${escapar(libro.titulo)}</strong> de este dispositivo? Esta acción no se puede deshacer.</p>
      </div>
      <div class="panel__acciones">
        <button type="button" class="btn" data-accion="cerrar">Cancelar</button>
        <button type="button" class="btn btn--peligro" data-accion="confirmar">Eliminar</button>
      </div>
    </div>
  `;
  const cerrar = () => fondo.remove();
  fondo.querySelectorAll('[data-accion="cerrar"]').forEach((b) => b.addEventListener('click', cerrar));
  fondo.querySelector('[data-accion="confirmar"]').addEventListener('click', async () => {
    await contexto.bus.solicitar('almacenamiento:eliminar-libro', libro.id);
    contexto.errores.info('biblioteca', 'BIB-DEL', 'Libro eliminado.', null, true);
    cerrar();
  });
  capaPaneles.appendChild(fondo);
}

function obtenerEstantesDisponibles() {
  const conjunto = new Set(['Todos']);
  for (const lib of libros) {
    conjunto.add(lib.estante || 'Sin clasificar');
  }
  return Array.from(conjunto);
}

function filtrarYOrdenarLibros() {
  const q = estadoUI.busqueda.trim().toLowerCase();
  const filtrados = libros.filter((lib) => {
    if (estadoUI.estante !== 'Todos' && (lib.estante || 'Sin clasificar') !== estadoUI.estante) {
      return false;
    }
    if (q) {
      const enTitulo = (lib.titulo || '').toLowerCase().includes(q);
      const enAutor = (lib.autor || '').toLowerCase().includes(q);
      return enTitulo || enAutor;
    }
    return true;
  });

  filtrados.sort((a, b) => {
    if (estadoUI.orden === 'nombre') {
      return (a.titulo || '').localeCompare(b.titulo || '', 'es');
    }
    if (estadoUI.orden === 'progreso') {
      return (b.progreso || 0) - (a.progreso || 0);
    }
    // reciente: primero los abiertos más recientemente, luego importados más recientemente
    const fa = a.ultimaApertura || a.fechaImportacion || 0;
    const fb = b.ultimaApertura || b.fechaImportacion || 0;
    return fb - fa;
  });

  return filtrados;
}

function obtenerUltimoLibro() {
  if (libros.length === 0) return null;
  const ordenados = [...libros].sort((a, b) => {
    const fa = a.ultimaApertura || a.fechaImportacion || 0;
    const fb = b.ultimaApertura || b.fechaImportacion || 0;
    return fb - fa;
  });
  return ordenados[0];
}

function conectarPulsacionLarga(elemento, alMantener) {
  let temporizador = null;
  let inicioX = 0;
  let inicioY = 0;

  const cancelar = () => {
    if (temporizador) {
      clearTimeout(temporizador);
      temporizador = null;
    }
  };

  elemento.addEventListener('pointerdown', (ev) => {
    if (ev.button && ev.button !== 0) return;
    inicioX = ev.clientX;
    inicioY = ev.clientY;
    temporizador = window.setTimeout(() => {
      temporizador = null;
      alMantener();
    }, 520);
  });

  elemento.addEventListener('pointermove', (ev) => {
    if (!temporizador) return;
    if (Math.hypot(ev.clientX - inicioX, ev.clientY - inicioY) > 10) {
      cancelar();
    }
  });

  elemento.addEventListener('pointerup', cancelar);
  elemento.addEventListener('pointercancel', cancelar);
  elemento.addEventListener('contextmenu', (ev) => {
    ev.preventDefault();
    cancelar();
    alMantener();
  });
}

function renderizar() {
  if (!contenedor) return;
  limpiarUrlsPortadas();

  const ultimo = obtenerUltimoLibro();
  const estantes = obtenerEstantesDisponibles();
  if (!estantes.includes(estadoUI.estante)) estadoUI.estante = 'Todos';
  const listaVisible = filtrarYOrdenarLibros();

  const htmlUltimo = ultimo
    ? (() => {
        const urlP = crearUrlPortada(ultimo.portadaBlob);
        return `
          <section aria-label="Seguir leyendo">
            <h2 class="bib__seccion-titulo">Seguir leyendo</h2>
            <button type="button" class="seguir-leyendo" data-abrir-libro="${escapar(ultimo.id)}">
              <div class="seguir-leyendo__portada">
                ${urlP ? `<img src="${urlP}" alt="">` : icono('libro')}
              </div>
              <div class="seguir-leyendo__info">
                <span class="seguir-leyendo__titulo">${escapar(ultimo.titulo)}</span>
                ${ultimo.autor ? `<span class="seguir-leyendo__meta">${escapar(ultimo.autor)}</span>` : ''}
                <span class="seguir-leyendo__meta">Página ${ultimo.paginaActual || 1} de ${ultimo.totalPaginas} · ${ultimo.progreso || 0}%</span>
                <div class="barra-progreso">
                  <div class="barra-progreso__relleno" style="width:${ultimo.progreso || 0}%"></div>
                </div>
              </div>
            </button>
          </section>
        `;
      })()
    : '';

  const htmlLibros =
    libros.length === 0
      ? `
        <div class="bib__vacio">
          <h2 class="bib__vacio-titulo">Tu biblioteca está vacía</h2>
          <p class="texto-secundario">
            Importa tus libros técnicos de ingeniería en PDF para guardarlos en el teléfono y leerlos sin conexión.
          </p>
          <button type="button" class="btn btn--primario" data-accion="importar">
            ${icono('mas', 'icono icono--sm')}
            <span>Importar primer PDF</span>
          </button>
        </div>
      `
      : listaVisible.length === 0
        ? `<p class="texto-secundario">No hay libros que coincidan con el filtro actual.</p>`
        : `
          <div class="${estadoUI.vista === 'cuadricula' ? 'libros-grid' : 'libros-lista'}">
            ${listaVisible
              .map((lib) => {
                const urlP = crearUrlPortada(lib.portadaBlob);
                return `
                  <article class="libro-item" data-libro-id="${escapar(lib.id)}">
                    <button type="button" class="libro-item__abrir" data-abrir-libro="${escapar(lib.id)}">
                      <div class="libro-item__portada">
                        ${urlP ? `<img src="${urlP}" alt="" loading="lazy">` : icono('libro')}
                        ${lib.esEscaneado ? '<span class="libro-item__sello">Solo original</span>' : ''}
                      </div>
                      <div class="libro-item__datos">
                        <div class="libro-item__cabecera-texto">
                          <span class="libro-item__titulo">${escapar(lib.titulo)}</span>
                        </div>
                        ${lib.autor ? `<span class="libro-item__autor">${escapar(lib.autor)}</span>` : ''}
                        <div class="libro-item__pie">
                          <span>${lib.progreso || 0}% leído</span>
                          <span>${formatearFecha(lib.ultimaApertura)}</span>
                        </div>
                      </div>
                    </button>
                    <button type="button" class="btn--icono" data-menu-libro="${escapar(lib.id)}"
                      aria-label="Opciones de ${escapar(lib.titulo)}"
                      style="position:${estadoUI.vista === 'cuadricula' ? 'absolute;top:2px;right:2px;background:var(--color-fondo);border:1px solid var(--color-linea);min-width:36px;min-height:36px;' : 'static;'}">
                      ${icono('puntos', 'icono icono--sm')}
                    </button>
                  </article>
                `;
              })
              .join('')}
          </div>
        `;

  contenedor.innerHTML = `
    <div class="bib">
      <header class="bib__cabecera">
        <h1 class="bib__marca">Folio Técnico</h1>
        <button type="button" class="btn--icono" data-accion="alternar-vista"
          aria-label="${estadoUI.vista === 'cuadricula' ? 'Cambiar a vista en lista' : 'Cambiar a vista en cuadrícula'}">
          ${icono(estadoUI.vista === 'cuadricula' ? 'lista' : 'cuadricula')}
        </button>
      </header>

      <main class="bib__cuerpo">
        ${estadoUI.importando ? `<div class="nota-alerta nota-alerta--info">${escapar(estadoUI.progresoImportacion)}</div>` : ''}

        ${htmlUltimo}

        ${
          libros.length > 0
            ? `
          <section class="bib__controles" aria-label="Buscar y ordenar">
            <div class="bib__fila-filtros">
              <input id="bib-busqueda" class="campo" type="search" placeholder="Buscar por título o autor…"
                value="${escapar(estadoUI.busqueda)}" aria-label="Buscar libros">
              <select id="bib-orden" class="bib__select" aria-label="Ordenar libros" style="max-width:140px;">
                <option value="reciente" ${estadoUI.orden === 'reciente' ? 'selected' : ''}>Recientes</option>
                <option value="nombre" ${estadoUI.orden === 'nombre' ? 'selected' : ''}>Nombre</option>
                <option value="progreso" ${estadoUI.orden === 'progreso' ? 'selected' : ''}>Progreso</option>
              </select>
            </div>
            <div class="estantes" role="group" aria-label="Estantes por materia">
              ${estantes
                .map(
                  (est) => `
                <button type="button" class="estante-chip" data-estante="${escapar(est)}"
                  aria-pressed="${estadoUI.estante === est ? 'true' : 'false'}">
                  ${escapar(est)}
                </button>`
                )
                .join('')}
            </div>
          </section>
        `
            : ''
        }

        <section aria-label="Todos los libros">
          ${htmlLibros}
        </section>
      </main>

      <nav class="bib__barra-inferior" aria-label="Acciones principales">
        <button type="button" class="btn btn--primario" data-accion="importar" ${estadoUI.importando ? 'disabled' : ''}>
          ${icono('mas', 'icono icono--sm')}
          <span>Importar PDF</span>
        </button>
        <button type="button" class="btn" data-accion="ajustes">
          ${icono('ajustes', 'icono icono--sm')}
          <span>Ajustes</span>
        </button>
      </nav>
    </div>
  `;

  // Eventos de barra y filtros
  contenedor.querySelectorAll('[data-accion="importar"]').forEach((b) =>
    b.addEventListener('click', abrirPanelImportar)
  );
  contenedor.querySelector('[data-accion="ajustes"]')?.addEventListener('click', () => {
    contexto.bus.emitir('ajustes:abrir');
  });
  contenedor.querySelector('[data-accion="alternar-vista"]')?.addEventListener('click', () => {
    estadoUI.vista = estadoUI.vista === 'cuadricula' ? 'lista' : 'cuadricula';
    renderizar();
  });

  const inputBusq = contenedor.querySelector('#bib-busqueda');
  if (inputBusq) {
    inputBusq.addEventListener('input', (ev) => {
      estadoUI.busqueda = ev.target.value;
      renderizar();
      // Mantener el foco en el campo tras re-renderizar
      const nuevoInput = contenedor.querySelector('#bib-busqueda');
      if (nuevoInput) {
        nuevoInput.focus();
        nuevoInput.setSelectionRange(nuevoInput.value.length, nuevoInput.value.length);
      }
    });
  }

  contenedor.querySelector('#bib-orden')?.addEventListener('change', (ev) => {
    estadoUI.orden = ev.target.value;
    renderizar();
  });

  contenedor.querySelectorAll('[data-estante]').forEach((chip) => {
    chip.addEventListener('click', () => {
      estadoUI.estante = chip.dataset.estante;
      renderizar();
    });
  });

  // Abrir libro
  contenedor.querySelectorAll('[data-abrir-libro]').forEach((btn) => {
    btn.addEventListener('click', () => {
      contexto.bus.emitir('lector:abrir-libro', { libroId: btn.dataset.abrirLibro });
    });
  });

  // Menú contextual por botón ··· y por pulsación larga
  contenedor.querySelectorAll('[data-menu-libro]').forEach((btn) => {
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const lib = libros.find((l) => l.id === btn.dataset.menuLibro);
      if (lib) abrirMenuLibro(lib);
    });
  });

  contenedor.querySelectorAll('.libro-item[data-libro-id]').forEach((item) => {
    const lib = libros.find((l) => l.id === item.dataset.libroId);
    if (lib) {
      conectarPulsacionLarga(item, () => abrirMenuLibro(lib));
    }
  });
}

async function cargarLibros() {
  if (!contexto.bus.tieneCanal('almacenamiento:listar-libros')) {
    libros = [];
    renderizar();
    return;
  }
  libros = await contexto.bus.solicitar('almacenamiento:listar-libros');
  renderizar();
}

export const moduloBiblioteca = {
  id: 'biblioteca',
  nombre: 'Biblioteca',
  descripcion: 'Catálogo de libros, estantes, importación y detección de PDF escaneados.',

  async iniciar(ctx) {
    contexto = ctx;
    contenedor = document.getElementById('vista-biblioteca');
    capaPaneles = document.getElementById('capa-paneles');

    desuscripciones = [
      ctx.bus.escuchar('almacenamiento:libros-cambiaron', () => cargarLibros()),
      ctx.bus.escuchar('navegacion:mostrar-biblioteca', () => {
        contenedor.hidden = false;
        cargarLibros();
      })
    ];

    await cargarLibros();
  },

  detener() {
    desuscripciones.forEach((fn) => fn());
    desuscripciones = [];
    limpiarUrlsPortadas();
    if (contenedor) {
      contenedor.innerHTML =
        '<div class="bib__cuerpo"><p class="texto-secundario">El módulo Biblioteca está desactivado.</p></div>';
    }
  }
};
