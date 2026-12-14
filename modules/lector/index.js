/**
 * modules/lector/index.js — Visor PDF completo (modo original y modo lectura).
 *
 * Interfaz del módulo:
 * - Recibe (eventos):
 *   - 'lector:abrir-libro'              -> { libroId }
 *   - 'lector:cerrar'
 *   - 'lector:ir-a-pagina'              -> { pagina, guardarRetorno? }
 *   - 'lector:fijar-figura'             -> { imagenBlob, etiqueta, pagina }
 *   - 'lector:iniciar-recorte'          -> { destino: 'formulario'|'fijar'|'ia' }
 *   - 'lector:resaltados-actualizados'  -> re-marca texto visible en modo lectura
 *   - 'estudio:pomodoro-estado'         -> { activo, texto }
 *   - 'depuracion:cambio'               -> { activo }
 * - Entrega (eventos):
 *   - 'navegacion:mostrar-biblioteca'
 *   - 'lector:memoria-actualizada'
 *   - 'lector:pagina-cambiada'          -> { libroId, pagina, totalPaginas }
 *   - 'notas:crear-resaltado'           -> { libroId, pagina, texto, contextoPrevio, contextoSiguiente, color, capitulo }
 *   - 'notas:abrir-cuaderno'            -> { libro, paginaActual, capituloActual }
 *   - 'notas:agregar-marcador'          -> { libroId, pagina, capitulo }
 *   - 'estudio:abrir-panel'             -> { libro, paginaActual }
 *   - 'estudio:nueva-tarjeta'           -> { libroId, pagina, texto }
 *   - 'estudio:guardar-formula-recorte' -> { libroId, pagina, imagenBlob }
 *   - 'ia:consultar'                    -> { libro, pagina, texto?, imagenBlob?, accion? }
 *   - 'ajustes:abrir'
 * - Errores posibles:
 *   - LECTOR-001: No se encontró el libro o su archivo PDF.
 *   - LECTOR-002: No se pudo abrir el documento PDF.
 *   - LECTOR-003: No se pudo dibujar una página.
 *   - LECTOR-004: Error al analizar la página en modo lectura.
 *   - LECTOR-005: Error durante la búsqueda en el libro.
 */

import { icono } from '../../core/iconos.js';
import { abrirDocumentoPdf } from '../../core/pdf-servicio.js';
import { analizarPaginaParaLectura } from './reflow.js';

const RADIO_VENTANA = 2; // Actual + 2 anteriores + 2 siguientes = máx. 5 páginas
const ZOOM_MIN = 0.6;
const ZOOM_MAX = 3.0;
const DPR_MAX = 2;

let contexto = null;
let vistaLector = null;
let vistaBiblioteca = null;
let capaPaneles = null;
let desuscripciones = [];

let estado = null;
let modoDepuracion = false;
let pomodoroTexto = '';

function escapar(texto) {
  const d = document.createElement('div');
  d.textContent = String(texto ?? '');
  return d.innerHTML;
}

function calcularVentana(actual, total) {
  const inicio = Math.max(1, actual - RADIO_VENTANA);
  const fin = Math.min(total, actual + RADIO_VENTANA);
  const lista = [];
  for (let p = inicio; p <= fin; p++) lista.push(p);
  return lista;
}

function ordenarPrioridad(ventana, actual) {
  return [...ventana].sort((a, b) => {
    const da = Math.abs(a - actual);
    const db = Math.abs(b - actual);
    if (da !== db) return da - db;
    return b - a;
  });
}

/**
 * Resuelve un destino de PDF.js (nombre o referencia) a un número de página (1..N).
 */
async function resolverDestinoAPagina(pdfDoc, dest) {
  try {
    let destino = dest;
    if (typeof destino === 'string') {
      destino = await pdfDoc.getDestination(destino);
    }
    if (Array.isArray(destino) && destino[0]) {
      const idx = await pdfDoc.getPageIndex(destino[0]);
      return idx + 1;
    }
  } catch {
    // Destino inválido o externo
  }
  return null;
}

/**
 * Aplana el índice (outline) de PDF.js con nivel de anidación y página resuelta bajo demanda.
 */
function aplanarIndice(items, nivel = 0, salida = []) {
  if (!Array.isArray(items)) return salida;
  for (const it of items) {
    salida.push({ titulo: it.title || 'Sección', dest: it.dest, url: it.url, nivel });
    if (it.items && it.items.length > 0) {
      aplanarIndice(it.items, nivel + 1, salida);
    }
  }
  return salida;
}

/**
 * Devuelve el nombre del capítulo aproximado para una página usando el índice ya resuelto.
 */
function obtenerCapituloActual(pagina) {
  if (!estado || !estado.indiceResuelto || estado.indiceResuelto.length === 0) return '';
  let actual = '';
  for (const item of estado.indiceResuelto) {
    if (item.pagina && item.pagina <= pagina) {
      actual = item.titulo;
    }
  }
  return actual;
}

/**
 * Libera canvas, ObjectURLs de recortes y recursos de una página fuera de la ventana de memoria.
 */
function desmontarPagina(numPag) {
  if (!estado) return;
  const montada = estado.montadas.get(numPag);
  if (!montada) return;

  if (montada.tareaRender) {
    try { montada.tareaRender.cancel(); } catch { /* ignorar */ }
  }
  if (montada.canvas) {
    montada.canvas.width = 0;
    montada.canvas.height = 0;
    montada.canvas.remove();
  }
  if (Array.isArray(montada.urls)) {
    for (const u of montada.urls) URL.revokeObjectURL(u);
  }
  if (montada.paginaProxy) {
    try { montada.paginaProxy.cleanup(); } catch { /* ignorar */ }
  }

  const cont = estado.contenedores.get(numPag);
  if (cont) {
    // Conservar la altura real que tenía la página para que el scroll no salte
    if (estado.modo === 'lectura' && cont.offsetHeight > 120) {
      estado.alturasReflow.set(numPag, cont.offsetHeight);
      cont.style.minHeight = `${cont.offsetHeight}px`;
    }
    cont.innerHTML = `<span class="lector__pagina-placeholder">Página ${numPag}</span>`;
  }

  estado.montadas.delete(numPag);
}

/**
 * Aplica marcas visuales <mark> a los textos resaltados guardados en esta página.
 */
function aplicarResaltadosEnHtml(textoPlano, resaltadosPagina) {
  let html = escapar(textoPlano);
  if (!resaltadosPagina || resaltadosPagina.length === 0) return html;

  for (const res of resaltadosPagina) {
    const objetivo = escapar(res.texto || '').trim();
    if (objetivo.length < 3) continue;
    const idx = html.indexOf(objetivo);
    if (idx !== -1) {
      const clase = `resaltado resaltado--${res.color || 'definicion'}`;
      html =
        html.slice(0, idx) +
        `<mark class="${clase}" data-resaltado-id="${escapar(res.id)}">${objetivo}</mark>` +
        html.slice(idx + objetivo.length);
    }
  }
  return html;
}

/**
 * Renderiza una página en modo ORIGINAL (canvas + capa de enlaces clicables).
 */
async function renderizarOriginalEnContenedor(pagina, cont, numPag, entrada, gen) {
  const viewportBase = pagina.getViewport({ scale: 1 });
  const anchoCss = Math.floor(estado.anchoBase * estado.zoom);
  const escalaCss = anchoCss / viewportBase.width;
  const altoCss = Math.floor(viewportBase.height * escalaCss);

  estado.proporciones.set(numPag, viewportBase.height / viewportBase.width);
  cont.className = 'lector__pagina';
  cont.style.width = `${anchoCss}px`;
  cont.style.height = `${altoCss}px`;
  cont.style.minHeight = '';

  const dpr = Math.min(window.devicePixelRatio || 1, DPR_MAX);
  const maxPixeles = 4_500_000;
  let escalaCanvas = escalaCss * dpr;
  const area = viewportBase.width * escalaCanvas * viewportBase.height * escalaCanvas;
  if (area > maxPixeles) escalaCanvas *= Math.sqrt(maxPixeles / area);

  const viewportRender = pagina.getViewport({ scale: escalaCanvas });
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.floor(viewportRender.width));
  canvas.height = Math.max(1, Math.floor(viewportRender.height));

  const ctx = canvas.getContext('2d', { alpha: false });
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  const tareaRender = pagina.render({ canvasContext: ctx, viewport: viewportRender });
  entrada.canvas = canvas;
  entrada.tareaRender = tareaRender;

  await tareaRender.promise;
  entrada.tareaRender = null;

  if (!estado || estado.cerrado || estado.generacion !== gen || !estado.montadas.has(numPag)) {
    canvas.width = 0;
    canvas.height = 0;
    return;
  }

  cont.innerHTML = '';
  cont.appendChild(canvas);

  // Capa de enlaces internos y externos (anotaciones de PDF.js)
  try {
    const anotaciones = await pagina.getAnnotations();
    const enlaces = anotaciones.filter((a) => a.subtype === 'Link' && (a.url || a.dest));
    if (enlaces.length > 0 && estado && estado.generacion === gen) {
      const capa = document.createElement('div');
      capa.className = 'lector__capa-enlaces';
      const vpCss = pagina.getViewport({ scale: escalaCss });

      for (const enl of enlaces) {
        const rect = vpCss.convertToViewportRectangle(enl.rect);
        const left = Math.min(rect[0], rect[2]);
        const top = Math.min(rect[1], rect[3]);
        const width = Math.abs(rect[2] - rect[0]);
        const height = Math.abs(rect[3] - rect[1]);
        if (width < 4 || height < 4) continue;

        const zona = document.createElement('a');
        zona.className = 'lector__enlace-zona';
        zona.style.left = `${left}px`;
        zona.style.top = `${top}px`;
        zona.style.width = `${width}px`;
        zona.style.height = `${height}px`;

        if (enl.url) {
          zona.href = enl.url;
          zona.target = '_blank';
          zona.rel = 'noopener noreferrer';
          zona.title = enl.url;
        } else {
          zona.href = '#';
          zona.title = 'Ir al enlace interno';
          zona.addEventListener('click', async (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            const destinoPag = await resolverDestinoAPagina(estado.pdfDoc, enl.dest);
            if (destinoPag) irAPagina(destinoPag, { guardarRetorno: true });
          });
        }
        capa.appendChild(zona);
      }
      cont.appendChild(capa);
    }
  } catch {
    // Si una página tiene anotaciones corruptas, no interrumpir la lectura
  }
}

/**
 * Abre una imagen ampliable en modal.
 */
function abrirImagenAmpliada(blob, titulo) {
  const url = URL.createObjectURL(blob);
  const fondo = document.createElement('div');
  fondo.className = 'panel-fondo';
  fondo.innerHTML = `
    <div class="panel" role="dialog" aria-modal="true" aria-label="${escapar(titulo)}">
      <div class="panel__encabezado">
        <h2 class="panel__titulo">${escapar(titulo)}</h2>
        <button type="button" class="btn--icono" data-accion="cerrar" aria-label="Cerrar">${icono('cerrar')}</button>
      </div>
      <div class="panel__contenido">
        <img class="visor-imagen" src="${url}" alt="${escapar(titulo)}">
      </div>
    </div>
  `;
  const cerrar = () => {
    URL.revokeObjectURL(url);
    fondo.remove();
  };
  fondo.addEventListener('click', (ev) => { if (ev.target === fondo) cerrar(); });
  fondo.querySelector('[data-accion="cerrar"]').addEventListener('click', cerrar);
  capaPaneles.appendChild(fondo);
}

/**
 * Renderiza una página en MODO LECTURA (reflow) o cae a modo original con aviso corto.
 */
async function renderizarReflowEnContenedor(pagina, cont, numPag, entrada, gen) {
  if (estado.libro.esEscaneado) {
    await renderizarOriginalEnContenedor(pagina, cont, numPag, entrada, gen);
    return;
  }

  const analisis = await analizarPaginaParaLectura(pagina);
  if (!estado || estado.cerrado || estado.generacion !== gen || !estado.montadas.has(numPag)) return;

  if (analisis.usarOriginal) {
    // Caer a modo original con aviso corto
    const aviso = document.createElement('div');
    aviso.className = 'reflow__aviso-original';
    aviso.textContent = `Página ${numPag} en modo original · ${analisis.motivo || 'diseño complejo'}`;
    await renderizarOriginalEnContenedor(pagina, cont, numPag, entrada, gen);
    cont.prepend(aviso);
    return;
  }

  cont.className = 'lector__pagina lector__pagina--reflow';
  cont.style.width = '';
  cont.style.height = '';
  cont.style.minHeight = '';

  const resaltadosPagina = (estado.resaltados || []).filter((r) => r.pagina === numPag);
  const frag = document.createDocumentFragment();

  const cabecera = document.createElement('div');
  cabecera.className = 'reflow__num-pag';
  cabecera.innerHTML = `<span>Página ${numPag}${analisis.columnas === 2 ? ' · 2 columnas' : ''}</span>`;
  frag.appendChild(cabecera);

  for (const bloque of analisis.bloques) {
    if (bloque.tipo === 'h2') {
      const el = document.createElement('h2');
      el.className = 'reflow__h2';
      el.innerHTML = aplicarResaltadosEnHtml(bloque.texto, resaltadosPagina);
      frag.appendChild(el);
    } else if (bloque.tipo === 'h3') {
      const el = document.createElement('h3');
      el.className = 'reflow__h3';
      el.innerHTML = aplicarResaltadosEnHtml(bloque.texto, resaltadosPagina);
      frag.appendChild(el);
    } else if (bloque.tipo === 'parrafo') {
      const el = document.createElement('p');
      el.className = 'reflow__p';
      el.innerHTML = aplicarResaltadosEnHtml(bloque.texto, resaltadosPagina);
      frag.appendChild(el);
    } else if (bloque.tipo === 'recorte' && bloque.imagenBlob) {
      const url = URL.createObjectURL(bloque.imagenBlob);
      entrada.urls.push(url);

      const fig = document.createElement('figure');
      fig.className = 'reflow__recorte';
      fig.innerHTML = `
        <img src="${url}" alt="${escapar(bloque.etiqueta || 'Recorte')}" loading="lazy">
        <figcaption class="reflow__recorte-pie">
          <span>${escapar(bloque.etiqueta || 'Elemento visual')}</span>
          <div class="reflow__recorte-acciones">
            <button type="button" class="reflow__recorte-btn" data-acc="fijar">Fijar</button>
            <button type="button" class="reflow__recorte-btn" data-acc="formula">Formulario</button>
            <button type="button" class="reflow__recorte-btn" data-acc="ia">IA</button>
          </div>
        </figcaption>
      `;

      fig.querySelector('img').addEventListener('click', (ev) => {
        ev.stopPropagation();
        abrirImagenAmpliada(bloque.imagenBlob, `${bloque.etiqueta || 'Figura'} · Pág. ${numPag}`);
      });
      fig.querySelector('[data-acc="fijar"]').addEventListener('click', (ev) => {
        ev.stopPropagation();
        mostrarFiguraFijada(bloque.imagenBlob, `${bloque.etiqueta || 'Figura'} (pág. ${numPag})`);
      });
      fig.querySelector('[data-acc="formula"]').addEventListener('click', (ev) => {
        ev.stopPropagation();
        contexto.bus.emitir('estudio:guardar-formula-recorte', {
          libroId: estado.libro.id,
          pagina: numPag,
          imagenBlob: bloque.imagenBlob
        });
      });
      fig.querySelector('[data-acc="ia"]').addEventListener('click', (ev) => {
        ev.stopPropagation();
        contexto.bus.emitir('ia:consultar', {
          libro: estado.libro,
          pagina: numPag,
          imagenBlob: bloque.imagenBlob,
          accion: 'figura'
        });
      });

      frag.appendChild(fig);
    }
  }

  // Conservar enlaces internos y externos en modo lectura
  try {
    const anotaciones = await pagina.getAnnotations();
    const enlaces = anotaciones.filter((a) => a.subtype === 'Link' && (a.url || a.dest));
    if (enlaces.length > 0 && estado && estado.generacion === gen) {
      const lista = document.createElement('div');
      lista.className = 'reflow__enlaces-lista';
      let numInt = 0;
      for (const enl of enlaces.slice(0, 12)) {
        const a = document.createElement('a');
        a.className = 'reflow__enlace-pill';
        if (enl.url) {
          a.href = enl.url;
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          a.textContent = enl.url.replace(/^https?:\/\//, '').slice(0, 36);
        } else {
          numInt += 1;
          a.href = '#';
          a.textContent = `Enlace interno #${numInt}`;
          a.addEventListener('click', async (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            const destPag = await resolverDestinoAPagina(estado.pdfDoc, enl.dest);
            if (destPag) irAPagina(destPag, { guardarRetorno: true });
          });
        }
        lista.appendChild(a);
      }
      frag.appendChild(lista);
    }
  } catch {
    // Ignorar errores puntuales de anotaciones
  }

  cont.innerHTML = '';
  cont.appendChild(frag);
}

/**
 * Monta una página según el modo actual (original o lectura).
 */
async function montarPagina(numPag, gen) {
  if (!estado || estado.cerrado || estado.montadas.has(numPag)) return;
  const cont = estado.contenedores.get(numPag);
  if (!cont) return;

  const entrada = { canvas: null, tareaRender: null, paginaProxy: null, urls: [] };
  estado.montadas.set(numPag, entrada);

  try {
    const pagina = await estado.pdfDoc.getPage(numPag);
    if (!estado || estado.cerrado || estado.generacion !== gen || !estado.montadas.has(numPag)) {
      pagina.cleanup();
      return;
    }
    entrada.paginaProxy = pagina;

    if (estado.modo === 'lectura') {
      await renderizarReflowEnContenedor(pagina, cont, numPag, entrada, gen);
    } else {
      await renderizarOriginalEnContenedor(pagina, cont, numPag, entrada, gen);
    }
    notificarMemoria();
  } catch (err) {
    if (err && err.name === 'RenderingCancelledException') return;
    desmontarPagina(numPag);
    contexto.errores.error(
      'lector',
      estado.modo === 'lectura' ? 'LECTOR-004' : 'LECTOR-003',
      `No se pudo dibujar la página ${numPag}.`,
      err
    );
  }
}

function actualizarVentanaMemoria() {
  if (!estado || estado.cerrado) return;
  const ventana = calcularVentana(estado.paginaActual, estado.totalPaginas);
  const conjunto = new Set(ventana);

  for (const numPag of Array.from(estado.montadas.keys())) {
    if (!conjunto.has(numPag)) desmontarPagina(numPag);
  }

  const prioridad = ordenarPrioridad(ventana, estado.paginaActual);
  const gen = estado.generacion;
  for (const numPag of prioridad) {
    if (!estado.montadas.has(numPag)) montarPagina(numPag, gen);
  }
  notificarMemoria();
}

function notificarMemoria() {
  if (!estado) return;
  const paginasMontadas = Array.from(estado.montadas.keys()).sort((a, b) => a - b);
  contexto.bus.emitir('lector:memoria-actualizada', {
    libroId: estado.libro.id,
    paginaActual: estado.paginaActual,
    totalPaginas: estado.totalPaginas,
    paginasMontadas,
    zoom: Math.round(estado.zoom * 100)
  });

  const hud = vistaLector.querySelector('#lector-hud-depuracion');
  if (hud) {
    hud.hidden = !modoDepuracion;
    hud.textContent = `Mem: [${paginasMontadas.join(', ')}] (${paginasMontadas.length}/5) · ${estado.modo === 'lectura' ? 'Lectura' : `Zoom ${Math.round(estado.zoom * 100)}%`}`;
  }
}

function detectarPaginaVisible() {
  if (!estado || !estado.lienzo) return;
  const centro = estado.lienzo.scrollTop + estado.lienzo.clientHeight * 0.35;

  let izq = 1;
  let der = estado.totalPaginas;
  let mejor = estado.paginaActual;

  while (izq <= der) {
    const mid = (izq + der) >> 1;
    const el = estado.contenedores.get(mid);
    if (!el) break;
    const top = el.offsetTop;
    const bottom = top + el.offsetHeight;
    if (centro >= top && centro <= bottom) {
      mejor = mid;
      break;
    }
    if (centro < top) {
      mejor = mid;
      der = mid - 1;
    } else {
      mejor = mid;
      izq = mid + 1;
    }
  }

  if (mejor !== estado.paginaActual) {
    estado.paginaActual = mejor;
    actualizarIndicadoresPagina();
    actualizarVentanaMemoria();
    programarGuardadoProgreso();
    contexto.bus.emitir('lector:pagina-cambiada', {
      libroId: estado.libro.id,
      pagina: estado.paginaActual,
      totalPaginas: estado.totalPaginas
    });
  }
}

function actualizarIndicadoresPagina() {
  if (!estado) return;
  const pct = Math.round((estado.paginaActual / estado.totalPaginas) * 100);
  const textoPag = `${estado.paginaActual} / ${estado.totalPaginas}`;

  const pie = vistaLector.querySelector('#lector-pie-discreto');
  if (pie) pie.textContent = pomodoroTexto ? `${pomodoroTexto} · ${textoPag}` : textoPag;

  const btnIr = vistaLector.querySelector('#lector-btn-ir');
  if (btnIr) btnIr.textContent = `${textoPag} (${pct}%)`;

  const rango = vistaLector.querySelector('#lector-rango');
  if (rango) rango.value = String(estado.paginaActual);
}

function programarGuardadoProgreso() {
  if (!estado) return;
  if (estado.temporizadorProgreso) clearTimeout(estado.temporizadorProgreso);
  estado.temporizadorProgreso = window.setTimeout(() => guardarProgresoAhora(), 600);
}

async function guardarProgresoAhora() {
  if (!estado) return;
  const progreso = Math.round((estado.paginaActual / estado.totalPaginas) * 100);
  try {
    await contexto.bus.solicitar('almacenamiento:actualizar-libro', {
      id: estado.libro.id,
      paginaActual: estado.paginaActual,
      progreso,
      ultimaApertura: Date.now()
    });
  } catch { /* gestionado por almacenamiento */ }
}

function actualizarBotonVolverEnlace() {
  const btn = vistaLector?.querySelector('#lector-volver-enlace');
  if (!btn || !estado) return;
  if (estado.pilaRetorno.length > 0) {
    const anterior = estado.pilaRetorno[estado.pilaRetorno.length - 1];
    btn.hidden = false;
    btn.querySelector('span').textContent = `Volver a pág. ${anterior}`;
  } else {
    btn.hidden = true;
  }
}

function irAPagina(numPag, { guardarRetorno = false } = {}) {
  if (!estado) return;
  const destino = Math.min(Math.max(1, Math.round(numPag)), estado.totalPaginas);
  if (guardarRetorno && destino !== estado.paginaActual) {
    estado.pilaRetorno.push(estado.paginaActual);
    actualizarBotonVolverEnlace();
  }
  estado.paginaActual = destino;
  const el = estado.contenedores.get(destino);
  if (el && estado.lienzo) {
    estado.lienzo.scrollTop = Math.max(0, el.offsetTop - 68);
  }
  actualizarIndicadoresPagina();
  actualizarVentanaMemoria();
  programarGuardadoProgreso();
}

/**
 * Alterna entre Página original y Modo lectura sin perder la página actual.
 */
function cambiarModo(nuevoModo) {
  if (!estado || estado.modo === nuevoModo) return;
  if (nuevoModo === 'lectura' && estado.libro.esEscaneado) {
    contexto.errores.warn(
      'lector',
      'LECTOR-ESC',
      'Este PDF es escaneado y solo puede leerse en modo original.'
    );
    return;
  }

  const paginaAncla = estado.paginaActual;
  estado.modo = nuevoModo;
  estado.generacion += 1;

  for (const numPag of Array.from(estado.montadas.keys())) {
    desmontarPagina(numPag);
  }

  const raiz = vistaLector.querySelector('#lector-raiz');
  raiz.classList.toggle('lector--modo-lectura', nuevoModo === 'lectura');

  const anchoCss = Math.floor(estado.anchoBase * estado.zoom);
  for (let p = 1; p <= estado.totalPaginas; p++) {
    const el = estado.contenedores.get(p);
    if (!el) continue;
    if (nuevoModo === 'lectura') {
      el.className = 'lector__pagina lector__pagina--reflow';
      el.style.width = '';
      el.style.height = '';
      el.style.minHeight = `${estado.alturasReflow.get(p) || 320}px`;
    } else {
      const prop = estado.proporciones.get(p) || estado.proporcionDefecto;
      el.className = 'lector__pagina';
      el.style.minHeight = '';
      el.style.width = `${anchoCss}px`;
      el.style.height = `${Math.floor(anchoCss * prop)}px`;
    }
  }

  const btnModo = vistaLector.querySelector('#lector-btn-modo');
  if (btnModo) {
    btnModo.innerHTML = `${icono(nuevoModo === 'lectura' ? 'pagina' : 'lectura', 'icono icono--sm')}<span>${nuevoModo === 'lectura' ? 'Original' : 'Lectura'}</span>`;
  }
  const grupoZoom = vistaLector.querySelector('.lector__grupo-zoom');
  if (grupoZoom) grupoZoom.hidden = nuevoModo === 'lectura';

  irAPagina(paginaAncla);
}

function aplicarZoom(nuevoZoom) {
  if (!estado || estado.modo === 'lectura') return;
  const acotado = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Number(nuevoZoom.toFixed(2))));
  if (Math.abs(acotado - estado.zoom) < 0.01) return;

  const paginaAncla = estado.paginaActual;
  estado.zoom = acotado;
  estado.generacion += 1;

  for (const numPag of Array.from(estado.montadas.keys())) {
    desmontarPagina(numPag);
  }

  const anchoCss = Math.floor(estado.anchoBase * estado.zoom);
  for (let p = 1; p <= estado.totalPaginas; p++) {
    const el = estado.contenedores.get(p);
    if (!el) continue;
    const prop = estado.proporciones.get(p) || estado.proporcionDefecto;
    el.style.width = `${anchoCss}px`;
    el.style.height = `${Math.floor(anchoCss * prop)}px`;
  }

  const labelZoom = vistaLector.querySelector('#lector-zoom-valor');
  if (labelZoom) labelZoom.textContent = `${Math.round(estado.zoom * 100)}%`;

  const elAncla = estado.contenedores.get(paginaAncla);
  if (elAncla && estado.lienzo) {
    estado.lienzo.scrollTop = Math.max(0, elAncla.offsetTop - 68);
  }
  actualizarVentanaMemoria();
}

/**
 * Muestra la figura fijada arriba mientras se sigue leyendo la explicación debajo.
 */
function mostrarFiguraFijada(imagenBlob, etiqueta) {
  if (!estado) return;
  if (estado.urlFiguraFijada) URL.revokeObjectURL(estado.urlFiguraFijada);
  estado.urlFiguraFijada = URL.createObjectURL(imagenBlob);

  const caja = vistaLector.querySelector('#lector-figura-fijada');
  if (!caja) return;
  caja.hidden = false;
  caja.innerHTML = `
    <div class="lector__figura-cabecera">
      <span>Fijada · ${escapar(etiqueta || 'Figura')}</span>
      <button type="button" class="btn--icono" id="lector-desfijar" style="min-width:36px;min-height:36px;" aria-label="Quitar figura fijada">
        ${icono('cerrar', 'icono icono--sm')}
      </button>
    </div>
    <div class="lector__figura-visor">
      <img src="${estado.urlFiguraFijada}" alt="${escapar(etiqueta || 'Figura fijada')}">
    </div>
  `;
  caja.querySelector('#lector-desfijar').addEventListener('click', () => {
    if (estado?.urlFiguraFijada) {
      URL.revokeObjectURL(estado.urlFiguraFijada);
      estado.urlFiguraFijada = null;
    }
    caja.hidden = true;
    caja.innerHTML = '';
  });
}

/**
 * Abre la herramienta de recorte interactivo sobre la página actual
 * (sirve para Formulario, Fijar figura o Preguntar a la IA sobre un diagrama).
 */
async function abrirRecorteInteractivo(destino = 'formulario') {
  if (!estado) return;
  const numPag = estado.paginaActual;
  const pagina = await estado.pdfDoc.getPage(numPag);
  const vpBase = pagina.getViewport({ scale: 1 });
  const escala = Math.min(1.8, 960 / vpBase.width);
  const vp = pagina.getViewport({ scale: escala });

  const canvas = document.createElement('canvas');
  canvas.width = Math.floor(vp.width);
  canvas.height = Math.floor(vp.height);
  const ctx = canvas.getContext('2d', { alpha: false });
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await pagina.render({ canvasContext: ctx, viewport: vp }).promise;
  pagina.cleanup();

  const titulos = {
    formulario: 'Recortar ecuación para el formulario',
    fijar: 'Recortar figura para fijar arriba',
    ia: 'Recortar figura para consultar a la IA'
  };

  const fondo = document.createElement('div');
  fondo.className = 'panel-fondo';
  fondo.innerHTML = `
    <div class="panel" role="dialog" aria-modal="true" aria-label="${titulos[destino] || 'Recortar'}">
      <div class="panel__encabezado">
        <h2 class="panel__titulo">${titulos[destino] || 'Recortar zona'}</h2>
        <button type="button" class="btn--icono" data-accion="cerrar" aria-label="Cerrar">${icono('cerrar')}</button>
      </div>
      <div class="panel__contenido" style="align-items:center;">
        <p class="texto-secundario">Arrastra el dedo sobre la página ${numPag} para marcar el rectángulo.</p>
        <div class="recorte-visor" id="recorte-visor">
          <div class="recorte-caja" id="recorte-caja" hidden></div>
        </div>
      </div>
      <div class="panel__acciones">
        <button type="button" class="btn" data-accion="cerrar">Cancelar</button>
        <button type="button" class="btn btn--primario" data-accion="confirmar" disabled>Usar recorte</button>
      </div>
    </div>
  `;

  const visor = fondo.querySelector('#recorte-visor');
  const caja = fondo.querySelector('#recorte-caja');
  const btnOk = fondo.querySelector('[data-accion="confirmar"]');
  visor.prepend(canvas);

  let iniX = 0, iniY = 0, sel = null, arrastrando = false;

  const puntoRel = (ev) => {
    const r = canvas.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(r.width, ev.clientX - r.left)),
      y: Math.max(0, Math.min(r.height, ev.clientY - r.top)),
      wVis: r.width,
      hVis: r.height
    };
  };

  visor.addEventListener('pointerdown', (ev) => {
    const p = puntoRel(ev);
    iniX = p.x;
    iniY = p.y;
    arrastrando = true;
    visor.setPointerCapture(ev.pointerId);
  });

  visor.addEventListener('pointermove', (ev) => {
    if (!arrastrando) return;
    const p = puntoRel(ev);
    const x = Math.min(iniX, p.x);
    const y = Math.min(iniY, p.y);
    const w = Math.abs(p.x - iniX);
    const h = Math.abs(p.y - iniY);
    caja.hidden = false;
    caja.style.left = `${x}px`;
    caja.style.top = `${y}px`;
    caja.style.width = `${w}px`;
    caja.style.height = `${h}px`;
    sel = { x, y, w, h, wVis: p.wVis, hVis: p.hVis };
    btnOk.disabled = w < 16 || h < 16;
  });

  visor.addEventListener('pointerup', () => { arrastrando = false; });

  const cerrar = () => {
    canvas.width = 0;
    canvas.height = 0;
    fondo.remove();
  };
  fondo.querySelectorAll('[data-accion="cerrar"]').forEach((b) => b.addEventListener('click', cerrar));

  btnOk.addEventListener('click', async () => {
    if (!sel) return;
    const rx = canvas.width / sel.wVis;
    const ry = canvas.height / sel.hVis;
    const sx = Math.floor(sel.x * rx);
    const sy = Math.floor(sel.y * ry);
    const sw = Math.max(10, Math.floor(sel.w * rx));
    const sh = Math.max(10, Math.floor(sel.h * ry));

    const cOut = document.createElement('canvas');
    cOut.width = sw;
    cOut.height = sh;
    cOut.getContext('2d', { alpha: false }).drawImage(canvas, sx, sy, sw, sh, 0, 0, sw, sh);
    const blob = await new Promise((res) => cOut.toBlob(res, 'image/jpeg', 0.9));
    cOut.width = 0;
    cOut.height = 0;
    cerrar();

    if (destino === 'fijar') {
      mostrarFiguraFijada(blob, `Recorte pág. ${numPag}`);
    } else if (destino === 'ia') {
      contexto.bus.emitir('ia:consultar', { libro: estado.libro, pagina: numPag, imagenBlob: blob, accion: 'figura' });
    } else {
      contexto.bus.emitir('estudio:guardar-formula-recorte', { libroId: estado.libro.id, pagina: numPag, imagenBlob: blob });
    }
  });

  capaPaneles.appendChild(fondo);
}

/**
 * Panel del índice del libro (getOutline), mostrado al lado en tabletas >= 900px o abajo en móvil.
 */
async function abrirPanelIndice() {
  if (!estado) return;

  if (!estado.indiceCargado) {
    try {
      const crudo = await estado.pdfDoc.getOutline();
      const plano = aplanarIndice(crudo || []);
      for (const it of plano) {
        if (it.dest) it.pagina = await resolverDestinoAPagina(estado.pdfDoc, it.dest);
      }
      estado.indiceResuelto = plano;
    } catch {
      estado.indiceResuelto = [];
    }
    estado.indiceCargado = true;
  }

  const htmlLista =
    estado.indiceResuelto.length === 0
      ? '<p class="texto-secundario">Este PDF no contiene un índice de capítulos integrado.</p>'
      : `<div class="lista-editorial">
          ${estado.indiceResuelto
            .map(
              (it, idx) => `
            <button type="button" class="indice-item" data-idx="${idx}" style="padding-left:${Math.min(it.nivel, 4) * 14}px;">
              <span>${escapar(it.titulo)}</span>
              <span class="texto-mono">${it.pagina ? `p. ${it.pagina}` : ''}</span>
            </button>`
            )
            .join('')}
        </div>`;

  // En tableta (>= 900px), mostrar en panel lateral junto a la lectura
  const lateral = vistaLector.querySelector('#lector-panel-lateral');
  if (window.innerWidth >= 900 && lateral) {
    lateral.hidden = false;
    lateral.innerHTML = `
      <div class="panel__encabezado">
        <h2 class="panel__titulo">Índice</h2>
        <button type="button" class="btn--icono" id="lat-cerrar" aria-label="Cerrar panel">${icono('cerrar')}</button>
      </div>
      <div class="panel__contenido">${htmlLista}</div>
    `;
    lateral.querySelector('#lat-cerrar').addEventListener('click', () => { lateral.hidden = true; });
    lateral.querySelectorAll('[data-idx]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const it = estado.indiceResuelto[Number(btn.dataset.idx)];
        if (it?.pagina) irAPagina(it.pagina, { guardarRetorno: true });
      });
    });
    return;
  }

  const fondo = document.createElement('div');
  fondo.className = 'panel-fondo';
  fondo.innerHTML = `
    <div class="panel" role="dialog" aria-modal="true" aria-label="Índice del libro">
      <div class="panel__encabezado">
        <h2 class="panel__titulo">Índice</h2>
        <button type="button" class="btn--icono" data-accion="cerrar" aria-label="Cerrar">${icono('cerrar')}</button>
      </div>
      <div class="panel__contenido">${htmlLista}</div>
    </div>
  `;
  const cerrar = () => fondo.remove();
  fondo.addEventListener('click', (ev) => { if (ev.target === fondo) cerrar(); });
  fondo.querySelector('[data-accion="cerrar"]').addEventListener('click', cerrar);
  fondo.querySelectorAll('[data-idx]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const it = estado.indiceResuelto[Number(btn.dataset.idx)];
      cerrar();
      if (it?.pagina) irAPagina(it.pagina, { guardarRetorno: true });
    });
  });
  capaPaneles.appendChild(fondo);
}

/**
 * Búsqueda de palabras en todo el libro por lotes, cancelable en cualquier momento.
 */
function abrirPanelBusqueda() {
  if (!estado) return;
  let cancelada = false;

  const fondo = document.createElement('div');
  fondo.className = 'panel-fondo';
  fondo.innerHTML = `
    <div class="panel" role="dialog" aria-modal="true" aria-label="Buscar en el libro">
      <div class="panel__encabezado">
        <h2 class="panel__titulo">Buscar en el libro</h2>
        <button type="button" class="btn--icono" data-accion="cerrar" aria-label="Cerrar">${icono('cerrar')}</button>
      </div>
      <div class="panel__contenido">
        ${
          estado.libro.esEscaneado
            ? '<div class="nota-alerta">Este PDF parece escaneado. No es posible buscar texto en sus páginas.</div>'
            : `
          <div style="display:flex;gap:8px;">
            <input id="busq-texto" class="campo" type="search" placeholder="Palabra o expresión…">
            <button type="button" class="btn btn--primario" id="busq-iniciar">Buscar</button>
          </div>
          <div id="busq-estado" class="texto-mono"></div>
          <button type="button" class="btn" id="busq-cancelar" hidden>Cancelar búsqueda</button>
          <div id="busq-resultados" class="lista-editorial"></div>
        `
        }
      </div>
    </div>
  `;

  const cerrar = () => {
    cancelada = true;
    fondo.remove();
  };
  fondo.addEventListener('click', (ev) => { if (ev.target === fondo) cerrar(); });
  fondo.querySelector('[data-accion="cerrar"]').addEventListener('click', cerrar);

  if (!estado.libro.esEscaneado) {
    const input = fondo.querySelector('#busq-texto');
    const btnBuscar = fondo.querySelector('#busq-iniciar');
    const btnCancelar = fondo.querySelector('#busq-cancelar');
    const elEstado = fondo.querySelector('#busq-estado');
    const elRes = fondo.querySelector('#busq-resultados');

    btnCancelar.addEventListener('click', () => { cancelada = true; });

    const ejecutar = async () => {
      const q = input.value.trim().toLowerCase();
      if (q.length < 2) return;
      cancelada = false;
      elRes.innerHTML = '';
      btnBuscar.disabled = true;
      btnCancelar.hidden = false;

      let encontrados = 0;
      const total = estado.totalPaginas;
      const LOTE = 8;

      try {
        for (let p = 1; p <= total; p++) {
          if (cancelada || !estado || estado.cerrado) break;
          elEstado.textContent = `Buscando página ${p} de ${total} · ${encontrados} coincidencia(s)…`;

          const pag = await estado.pdfDoc.getPage(p);
          const tc = await pag.getTextContent();
          const texto = tc.items.map((it) => it.str || '').join(' ').replace(/\s+/g, ' ');
          pag.cleanup();

          const idx = texto.toLowerCase().indexOf(q);
          if (idx !== -1) {
            encontrados += 1;
            const ini = Math.max(0, idx - 45);
            const fin = Math.min(texto.length, idx + q.length + 65);
            const fragmento = `${ini > 0 ? '…' : ''}${texto.slice(ini, fin)}${fin < texto.length ? '…' : ''}`;

            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'indice-item';
            btn.style.flexDirection = 'column';
            btn.style.alignItems = 'flex-start';
            btn.innerHTML = `
              <span class="texto-mono">Página ${p}</span>
              <span class="texto-secundario">${escapar(fragmento)}</span>
            `;
            btn.addEventListener('click', () => {
              cerrar();
              irAPagina(p, { guardarRetorno: true });
            });
            elRes.appendChild(btn);
          }

          // Ceder el hilo principal cada lote para mantener la interfaz fluida y cancelable
          if (p % LOTE === 0) {
            await new Promise((r) => setTimeout(r, 0));
          }
        }
        elEstado.textContent = cancelada
          ? `Búsqueda cancelada (${encontrados} coincidencia(s)).`
          : `Finalizado: ${encontrados} página(s) con coincidencias.`;
      } catch (err) {
        contexto.errores.error('lector', 'LECTOR-005', 'Error durante la búsqueda en el libro.', err);
      } finally {
        btnBuscar.disabled = false;
        btnCancelar.hidden = true;
      }
    };

    btnBuscar.addEventListener('click', ejecutar);
    input.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') ejecutar(); });
    setTimeout(() => input.focus(), 50);
  }

  capaPaneles.appendChild(fondo);
}

/**
 * Barra flotante de selección de texto en modo lectura: 4 resaltados, tarjeta e IA.
 */
function configurarBarraSeleccion() {
  const barra = vistaLector.querySelector('#lector-barra-seleccion');
  if (!barra) return;

  const evaluarSeleccion = () => {
    if (!estado || estado.modo !== 'lectura') {
      barra.hidden = true;
      return;
    }
    const sel = window.getSelection();
    const texto = sel ? sel.toString().trim() : '';
    if (texto.length < 3 || !estado.lienzo.contains(sel.anchorNode)) {
      barra.hidden = true;
      return;
    }

    // Obtener contexto cercano del párrafo padre
    const nodo = sel.anchorNode.parentElement;
    const textoPadre = nodo ? nodo.textContent || '' : texto;
    const idx = textoPadre.indexOf(texto);
    const contextoPrevio = idx > 0 ? textoPadre.slice(Math.max(0, idx - 40), idx) : '';
    const contextoSiguiente = idx >= 0 ? textoPadre.slice(idx + texto.length, idx + texto.length + 40) : '';

    const contPag = nodo?.closest?.('.lector__pagina');
    const pagina = contPag ? parseInt(contPag.dataset.pagina, 10) : estado.paginaActual;

    estado.seleccionActual = {
      texto,
      contextoPrevio,
      contextoSiguiente,
      pagina,
      capitulo: obtenerCapituloActual(pagina)
    };
    barra.hidden = false;
  };

  document.addEventListener('selectionchange', evaluarSeleccion);
  estado.limpiarSel = () => document.removeEventListener('selectionchange', evaluarSeleccion);

  barra.querySelectorAll('[data-resaltar]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!estado?.seleccionActual) return;
      contexto.bus.emitir('notas:crear-resaltado', {
        libroId: estado.libro.id,
        ...estado.seleccionActual,
        color: btn.dataset.resaltar
      });
      window.getSelection()?.removeAllRanges();
      barra.hidden = true;
    });
  });

  barra.querySelector('[data-sel-acc="tarjeta"]').addEventListener('click', () => {
    if (!estado?.seleccionActual) return;
    contexto.bus.emitir('estudio:nueva-tarjeta', {
      libroId: estado.libro.id,
      pagina: estado.seleccionActual.pagina,
      texto: estado.seleccionActual.texto
    });
    window.getSelection()?.removeAllRanges();
    barra.hidden = true;
  });

  barra.querySelector('[data-sel-acc="ia"]').addEventListener('click', () => {
    if (!estado?.seleccionActual) return;
    contexto.bus.emitir('ia:consultar', {
      libro: estado.libro,
      pagina: estado.seleccionActual.pagina,
      texto: estado.seleccionActual.texto
    });
    window.getSelection()?.removeAllRanges();
    barra.hidden = true;
  });
}

function abrirDialogoIrAPagina() {
  if (!estado) return;
  const fondo = document.createElement('div');
  fondo.className = 'panel-fondo';
  fondo.innerHTML = `
    <div class="panel" role="dialog" aria-modal="true" aria-label="Ir a página">
      <div class="panel__encabezado">
        <h2 class="panel__titulo">Ir a página</h2>
        <button type="button" class="btn--icono" data-accion="cerrar" aria-label="Cerrar">${icono('cerrar')}</button>
      </div>
      <div class="panel__contenido">
        <label class="etiqueta" for="ir-num-pag">Número de página (1 a ${estado.totalPaginas})</label>
        <input id="ir-num-pag" class="campo" type="number" inputmode="numeric"
          min="1" max="${estado.totalPaginas}" value="${estado.paginaActual}">
      </div>
      <div class="panel__acciones">
        <button type="button" class="btn" data-accion="cerrar">Cancelar</button>
        <button type="button" class="btn btn--primario" data-accion="ir">Ir</button>
      </div>
    </div>
  `;
  const cerrar = () => fondo.remove();
  const input = fondo.querySelector('#ir-num-pag');
  const ejecutar = () => {
    const n = parseInt(input.value, 10);
    if (!Number.isNaN(n)) irAPagina(n, { guardarRetorno: true });
    cerrar();
  };
  fondo.addEventListener('click', (ev) => { if (ev.target === fondo) cerrar(); });
  fondo.querySelectorAll('[data-accion="cerrar"]').forEach((b) => b.addEventListener('click', cerrar));
  fondo.querySelector('[data-accion="ir"]').addEventListener('click', ejecutar);
  input.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') ejecutar(); });
  capaPaneles.appendChild(fondo);
  input.focus();
  input.select();
}

function abrirMenuMasHerramientas() {
  if (!estado) return;
  const fondo = document.createElement('div');
  fondo.className = 'panel-fondo';
  fondo.innerHTML = `
    <div class="panel" role="dialog" aria-modal="true" aria-label="Herramientas de estudio">
      <div class="panel__encabezado">
        <h2 class="panel__titulo">Herramientas (pág. ${estado.paginaActual})</h2>
        <button type="button" class="btn--icono" data-accion="cerrar" aria-label="Cerrar">${icono('cerrar')}</button>
      </div>
      <div class="panel__contenido">
        <div class="menu-lista">
          <button type="button" class="menu-lista__item" data-op="marcador">
            ${icono('marcador')}<span>Añadir marcador en página ${estado.paginaActual}</span>
          </button>
          <button type="button" class="menu-lista__item" data-op="nota-manual">
            ${icono('editar')}<span>Añadir nota o resaltado en esta página</span>
          </button>
          <button type="button" class="menu-lista__item" data-op="recorte-formula">
            ${icono('formula')}<span>Recortar ecuación para el formulario</span>
          </button>
          <button type="button" class="menu-lista__item" data-op="recorte-fijar">
            ${icono('fijar')}<span>Fijar figura o diagrama arriba</span>
          </button>
          <button type="button" class="menu-lista__item" data-op="recorte-ia">
            ${icono('consulta')}<span>Preguntar a la IA sobre una figura (recorte)</span>
          </button>
          <button type="button" class="menu-lista__item" data-op="estudio">
            ${icono('tarjetas')}<span>Tarjetas, formulario y sesión Pomodoro</span>
          </button>
        </div>
      </div>
    </div>
  `;
  const cerrar = () => fondo.remove();
  fondo.addEventListener('click', (ev) => { if (ev.target === fondo) cerrar(); });
  fondo.querySelector('[data-accion="cerrar"]').addEventListener('click', cerrar);

  fondo.querySelector('[data-op="marcador"]').addEventListener('click', () => {
    cerrar();
    contexto.bus.emitir('notas:agregar-marcador', {
      libroId: estado.libro.id,
      pagina: estado.paginaActual,
      capitulo: obtenerCapituloActual(estado.paginaActual)
    });
  });
  fondo.querySelector('[data-op="nota-manual"]').addEventListener('click', () => {
    cerrar();
    contexto.bus.emitir('notas:crear-resaltado', {
      libroId: estado.libro.id,
      pagina: estado.paginaActual,
      texto: `Página ${estado.paginaActual}`,
      contextoPrevio: '',
      contextoSiguiente: '',
      color: 'importante',
      capitulo: obtenerCapituloActual(estado.paginaActual),
      pedirTexto: true
    });
  });
  fondo.querySelector('[data-op="recorte-formula"]').addEventListener('click', () => {
    cerrar();
    abrirRecorteInteractivo('formulario');
  });
  fondo.querySelector('[data-op="recorte-fijar"]').addEventListener('click', () => {
    cerrar();
    abrirRecorteInteractivo('fijar');
  });
  fondo.querySelector('[data-op="recorte-ia"]').addEventListener('click', () => {
    cerrar();
    abrirRecorteInteractivo('ia');
  });
  fondo.querySelector('[data-op="estudio"]').addEventListener('click', () => {
    cerrar();
    contexto.bus.emitir('estudio:abrir-panel', { libro: estado.libro, paginaActual: estado.paginaActual });
  });

  capaPaneles.appendChild(fondo);
}

function conectarGestosTactiles(lienzo, raiz) {
  let pellizcando = false;
  let distInicial = 0;
  let zoomInicial = 1;
  let escalaVisual = 1;
  let toqueInicioX = 0, toqueInicioY = 0, toqueTiempo = 0, huboMovimiento = false;

  const dist = (t1, t2) => Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);

  lienzo.addEventListener('touchstart', (ev) => {
    if (ev.touches.length === 2 && estado && estado.modo === 'original') {
      pellizcando = true;
      huboMovimiento = true;
      distInicial = dist(ev.touches[0], ev.touches[1]);
      zoomInicial = estado.zoom;
      escalaVisual = 1;
    } else if (ev.touches.length === 1) {
      toqueInicioX = ev.touches[0].clientX;
      toqueInicioY = ev.touches[0].clientY;
      toqueTiempo = Date.now();
      huboMovimiento = false;
    }
  }, { passive: true });

  lienzo.addEventListener('touchmove', (ev) => {
    if (pellizcando && ev.touches.length === 2 && distInicial > 10) {
      ev.preventDefault();
      const factor = dist(ev.touches[0], ev.touches[1]) / distInicial;
      const proy = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, zoomInicial * factor));
      escalaVisual = proy / zoomInicial;
      lienzo.style.transformOrigin = 'center top';
      lienzo.style.transform = `scale(${escalaVisual})`;
    } else if (ev.touches.length === 1) {
      if (Math.abs(ev.touches[0].clientX - toqueInicioX) > 10 || Math.abs(ev.touches[0].clientY - toqueInicioY) > 10) {
        huboMovimiento = true;
      }
    }
  }, { passive: false });

  lienzo.addEventListener('touchend', (ev) => {
    if (pellizcando && ev.touches.length < 2) {
      pellizcando = false;
      lienzo.style.transform = '';
      if (Math.abs(escalaVisual - 1) > 0.04) aplicarZoom(zoomInicial * escalaVisual);
      escalaVisual = 1;
      return;
    }
    const sel = window.getSelection()?.toString().trim();
    if (!huboMovimiento && !sel && ev.changedTouches.length === 1 && Date.now() - toqueTiempo < 260) {
      const y = ev.changedTouches[0].clientY;
      if (y > window.innerHeight * 0.22 && y < window.innerHeight * 0.78) {
        raiz.classList.toggle('lector--barras-ocultas');
      }
    }
  });

  lienzo.addEventListener('click', (ev) => {
    if (ev.pointerType === 'touch') return;
    if (ev.target.closest('a, button, figure')) return;
    if (window.getSelection()?.toString().trim()) return;
    if (ev.clientY > window.innerHeight * 0.22 && ev.clientY < window.innerHeight * 0.78) {
      raiz.classList.toggle('lector--barras-ocultas');
    }
  });
}

async function recargarResaltadosLibro() {
  if (!estado || !contexto.bus.tieneCanal('almacenamiento:listar-coleccion')) return;
  estado.resaltados = await contexto.bus.solicitar('almacenamiento:listar-coleccion', {
    tienda: 'resaltados',
    libroId: estado.libro.id
  });
  if (estado.modo === 'lectura') {
    estado.generacion += 1;
    for (const numPag of Array.from(estado.montadas.keys())) desmontarPagina(numPag);
    actualizarVentanaMemoria();
  }
}

async function abrirLibro(libroId) {
  await cerrarLibro({ volverABiblioteca: false });

  const { bus, errores } = contexto;
  const libro = await bus.solicitar('almacenamiento:obtener-libro', libroId);
  const archivoBuffer = await bus.solicitar('almacenamiento:obtener-archivo', libroId);

  if (!libro || !archivoBuffer) {
    errores.error('lector', 'LECTOR-001', 'No se encontró el archivo PDF de este libro.');
    return;
  }

  let ajustesUsuario = {};
  if (bus.tieneCanal('almacenamiento:obtener-ajustes')) {
    ajustesUsuario = await bus.solicitar('almacenamiento:obtener-ajustes');
  }
  const modoInicial =
    !libro.esEscaneado && ajustesUsuario.modoInicio === 'lectura' ? 'lectura' : 'original';

  vistaBiblioteca.hidden = true;
  vistaLector.hidden = false;
  vistaLector.innerHTML = `
    <div class="lector ${modoInicial === 'lectura' ? 'lector--modo-lectura' : ''}" id="lector-raiz">
      <header class="lector__barra-sup">
        <button type="button" class="btn--icono" id="lector-volver" aria-label="Volver a la biblioteca">
          ${icono('volver')}
        </button>
        <h1 class="lector__titulo">${escapar(libro.titulo)}</h1>
        <button type="button" class="btn btn--sutil" id="lector-btn-modo" style="min-height:44px;padding:0 10px;" aria-label="Alternar modo lectura y página original">
          ${icono(modoInicial === 'lectura' ? 'pagina' : 'lectura', 'icono icono--sm')}
          <span>${modoInicial === 'lectura' ? 'Original' : 'Lectura'}</span>
        </button>
        <button type="button" class="btn--icono" id="lector-ajustes" aria-label="Ajustes">
          ${icono('ajustes')}
        </button>
      </header>

      <div id="lector-figura-fijada" class="lector__figura-fijada" hidden></div>

      <button type="button" id="lector-volver-enlace" class="lector__volver-enlace" hidden>
        ${icono('volver', 'icono icono--sm')}
        <span>Volver</span>
      </button>

      <div id="lector-hud-depuracion" class="lector__depuracion" ${modoDepuracion ? '' : 'hidden'}>
        Cargando documento…
      </div>

      <div class="lector__cuerpo">
        <main class="lector__lienzo" id="lector-lienzo" tabindex="0">
          <p class="texto-secundario" style="margin-top:24px;">Abriendo libro…</p>
        </main>
        <aside id="lector-panel-lateral" class="lector__panel-lateral" hidden aria-label="Panel lateral"></aside>
      </div>

      <div id="lector-barra-seleccion" class="lector__barra-seleccion" hidden>
        <button type="button" class="color-punto color-punto--definicion" data-resaltar="definicion" aria-label="Resaltar definición"></button>
        <button type="button" class="color-punto color-punto--formula" data-resaltar="formula" aria-label="Resaltar fórmula"></button>
        <button type="button" class="color-punto color-punto--importante" data-resaltar="importante" aria-label="Resaltar importante"></button>
        <button type="button" class="color-punto color-punto--duda" data-resaltar="duda" aria-label="Resaltar duda"></button>
        <button type="button" class="btn" data-sel-acc="tarjeta" style="min-height:40px;padding:0 10px;">Tarjeta</button>
        <button type="button" class="btn btn--primario" data-sel-acc="ia" style="min-height:40px;padding:0 10px;">IA</button>
      </div>

      <div class="lector__pie-discreto" id="lector-pie-discreto"></div>

      <footer class="lector__barra-inf">
        <div class="lector__deslizador-fila">
          <input id="lector-rango" class="lector__rango" type="range" min="1" max="${libro.totalPaginas || 1}"
            value="${libro.paginaActual || 1}" aria-label="Progreso de páginas">
          <button type="button" class="btn btn--sutil" id="lector-btn-ir" style="min-height:36px;padding:0 8px;font-size:12px;">
            ${libro.paginaActual || 1}/${libro.totalPaginas || 1}
          </button>
        </div>
        <div class="lector__controles-fila">
          <button type="button" class="btn--icono" id="lector-btn-indice" aria-label="Índice del libro">
            ${icono('indice')}
          </button>
          <button type="button" class="btn--icono" id="lector-btn-buscar" aria-label="Buscar en el libro">
            ${icono('buscar')}
          </button>
          <button type="button" class="btn--icono" id="lector-btn-cuaderno" aria-label="Cuaderno y marcadores">
            ${icono('cuaderno')}
          </button>
          <button type="button" class="btn--icono" id="lector-btn-herramientas" aria-label="Más herramientas de estudio">
            ${icono('recortar')}
          </button>
          <div class="lector__grupo-zoom" ${modoInicial === 'lectura' ? 'hidden' : ''}>
            <button type="button" class="btn--icono" id="lector-zoom-menos" aria-label="Alejar">${icono('zoomMenos')}</button>
            <span class="lector__zoom-valor" id="lector-zoom-valor">100%</span>
            <button type="button" class="btn--icono" id="lector-zoom-mas" aria-label="Acercar">${icono('zoomMas')}</button>
          </div>
        </div>
      </footer>
    </div>
  `;

  try { history.pushState({ vista: 'lector', libroId }, ''); } catch { /* ignorar */ }

  let docManejador;
  try {
    docManejador = await abrirDocumentoPdf(archivoBuffer, errores);
  } catch (err) {
    errores.error('lector', 'LECTOR-002', 'No se pudo abrir el documento PDF.', err);
    await cerrarLibro({ volverABiblioteca: true });
    return;
  }

  const { pdfDoc, cerrar: cerrarDoc } = docManejador;
  const totalPaginas = pdfDoc.numPages;

  let proporcionDefecto = 1.414;
  try {
    const pag1 = await pdfDoc.getPage(1);
    const vp1 = pag1.getViewport({ scale: 1 });
    if (vp1.width > 0) proporcionDefecto = vp1.height / vp1.width;
    pag1.cleanup();
  } catch { /* usar A4 */ }

  const lienzo = vistaLector.querySelector('#lector-lienzo');
  const raiz = vistaLector.querySelector('#lector-raiz');
  const anchoBase = Math.max(280, Math.min(lienzo.clientWidth - 16, 920));
  const altoDefecto = Math.floor(anchoBase * proporcionDefecto);

  let resaltados = [];
  if (bus.tieneCanal('almacenamiento:listar-coleccion')) {
    resaltados = await bus.solicitar('almacenamiento:listar-coleccion', { tienda: 'resaltados', libroId });
  }

  estado = {
    libro,
    pdfDoc,
    cerrarDoc,
    totalPaginas,
    paginaActual: Math.min(Math.max(1, libro.paginaActual || 1), totalPaginas),
    modo: modoInicial,
    zoom: 1,
    generacion: 1,
    anchoBase,
    proporcionDefecto,
    proporciones: new Map(),
    alturasReflow: new Map(),
    contenedores: new Map(),
    montadas: new Map(),
    pilaRetorno: [],
    indiceCargado: false,
    indiceResuelto: [],
    resaltados,
    urlFiguraFijada: null,
    lienzo,
    temporizadorProgreso: null,
    cerrado: false
  };

  const frag = document.createDocumentFragment();
  for (let p = 1; p <= totalPaginas; p++) {
    const div = document.createElement('div');
    div.dataset.pagina = String(p);
    if (modoInicial === 'lectura') {
      div.className = 'lector__pagina lector__pagina--reflow';
      div.style.minHeight = '320px';
    } else {
      div.className = 'lector__pagina';
      div.style.width = `${anchoBase}px`;
      div.style.height = `${altoDefecto}px`;
    }
    div.innerHTML = `<span class="lector__pagina-placeholder">Página ${p}</span>`;
    estado.contenedores.set(p, div);
    frag.appendChild(div);
  }
  lienzo.innerHTML = '';
  lienzo.appendChild(frag);

  // Conectar botones
  vistaLector.querySelector('#lector-volver').addEventListener('click', () => cerrarLibro({ volverABiblioteca: true }));
  vistaLector.querySelector('#lector-ajustes').addEventListener('click', () => bus.emitir('ajustes:abrir'));
  vistaLector.querySelector('#lector-btn-modo').addEventListener('click', () => {
    cambiarModo(estado.modo === 'lectura' ? 'original' : 'lectura');
  });
  vistaLector.querySelector('#lector-volver-enlace').addEventListener('click', () => {
    if (estado.pilaRetorno.length > 0) {
      const ant = estado.pilaRetorno.pop();
      actualizarBotonVolverEnlace();
      irAPagina(ant, { guardarRetorno: false });
    }
  });
  vistaLector.querySelector('#lector-btn-ir').addEventListener('click', abrirDialogoIrAPagina);
  vistaLector.querySelector('#lector-btn-indice').addEventListener('click', abrirPanelIndice);
  vistaLector.querySelector('#lector-btn-buscar').addEventListener('click', abrirPanelBusqueda);
  vistaLector.querySelector('#lector-btn-cuaderno').addEventListener('click', () => {
    bus.emitir('notas:abrir-cuaderno', {
      libro: estado.libro,
      paginaActual: estado.paginaActual,
      capituloActual: obtenerCapituloActual(estado.paginaActual)
    });
  });
  vistaLector.querySelector('#lector-btn-herramientas').addEventListener('click', abrirMenuMasHerramientas);
  vistaLector.querySelector('#lector-zoom-menos').addEventListener('click', () => aplicarZoom(estado.zoom - 0.25));
  vistaLector.querySelector('#lector-zoom-mas').addEventListener('click', () => aplicarZoom(estado.zoom + 0.25));

  const rango = vistaLector.querySelector('#lector-rango');
  rango.max = String(totalPaginas);
  rango.addEventListener('input', (ev) => {
    vistaLector.querySelector('#lector-btn-ir').textContent = `${ev.target.value} / ${totalPaginas}`;
  });
  rango.addEventListener('change', (ev) => irAPagina(parseInt(ev.target.value, 10)));

  let rafScroll = 0;
  lienzo.addEventListener('scroll', () => {
    if (rafScroll) return;
    rafScroll = requestAnimationFrame(() => {
      rafScroll = 0;
      detectarPaginaVisible();
    });
  }, { passive: true });

  conectarGestosTactiles(lienzo, raiz);
  configurarBarraSeleccion();

  irAPagina(estado.paginaActual);
  guardarProgresoAhora();
}

async function cerrarLibro({ volverABiblioteca = true } = {}) {
  if (estado) {
    estado.cerrado = true;
    if (estado.temporizadorProgreso) clearTimeout(estado.temporizadorProgreso);
    if (estado.limpiarSel) estado.limpiarSel();
    if (estado.urlFiguraFijada) URL.revokeObjectURL(estado.urlFiguraFijada);
    await guardarProgresoAhora();

    for (const numPag of Array.from(estado.montadas.keys())) desmontarPagina(numPag);
    await estado.cerrarDoc();
    estado = null;

    contexto.bus.emitir('lector:memoria-actualizada', {
      libroId: null,
      paginaActual: 0,
      totalPaginas: 0,
      paginasMontadas: [],
      zoom: 100
    });
  }

  if (vistaLector) {
    vistaLector.innerHTML = '';
    vistaLector.hidden = true;
  }

  if (volverABiblioteca && contexto) {
    contexto.bus.emitir('navegacion:mostrar-biblioteca');
  }
}

export const moduloLector = {
  id: 'lector',
  nombre: 'Lector PDF',
  descripcion: 'Modo original y lectura (reflow), índice, enlaces, búsqueda, recorte y memoria limitada.',

  iniciar(ctx) {
    contexto = ctx;
    vistaLector = document.getElementById('vista-lector');
    vistaBiblioteca = document.getElementById('vista-biblioteca');
    capaPaneles = document.getElementById('capa-paneles');
    modoDepuracion = ctx.errores.esModoDepuracion();

    desuscripciones = [
      ctx.bus.escuchar('lector:abrir-libro', ({ libroId }) => abrirLibro(libroId)),
      ctx.bus.escuchar('lector:cerrar', () => cerrarLibro({ volverABiblioteca: true })),
      ctx.bus.escuchar('lector:ir-a-pagina', ({ pagina, guardarRetorno }) => irAPagina(pagina, { guardarRetorno })),
      ctx.bus.escuchar('lector:fijar-figura', ({ imagenBlob, etiqueta }) => mostrarFiguraFijada(imagenBlob, etiqueta)),
      ctx.bus.escuchar('lector:iniciar-recorte', ({ destino }) => abrirRecorteInteractivo(destino)),
      ctx.bus.escuchar('lector:resaltados-actualizados', () => recargarResaltadosLibro()),
      ctx.bus.escuchar('estudio:pomodoro-estado', ({ texto }) => {
        pomodoroTexto = texto || '';
        actualizarIndicadoresPagina();
      }),
      ctx.bus.escuchar('depuracion:cambio', ({ activo }) => {
        modoDepuracion = Boolean(activo);
        notificarMemoria();
      })
    ];
  },

  async detener() {
    await cerrarLibro({ volverABiblioteca: true });
    desuscripciones.forEach((fn) => fn());
    desuscripciones = [];
  }
};
