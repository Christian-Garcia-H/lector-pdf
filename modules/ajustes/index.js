/**
 * modules/ajustes/index.js — Panel completo de ajustes:
 * Apariencia, Lectura, Estudio, IA, Datos (copia de seguridad) y Depuración.
 *
 * Todos los cambios se aplican al instante con vista previa y quedan guardados.
 */

import { icono } from '../../core/iconos.js';

const AJUSTES_POR_DEFECTO = {
  tema: 'claro',
  colorAcento: '',
  colorFondo: '',
  colorTexto: '',
  fuenteLectura: 'source-serif', // 'source-serif' | 'literata' | 'sans'
  tamanoLetra: 18,
  interlineado: 1.65,
  margenes: 18,
  modoInicio: 'original', // 'original' | 'lectura'
  nombresColores: {
    definicion: 'Definición',
    formula: 'Fórmula',
    importante: 'Importante',
    duda: 'Duda'
  },
  pomodoroMinutos: 25,
  modoDepuracion: false
};

const FUENTES_MAP = {
  'source-serif': "'Source Serif 4', Georgia, serif",
  literata: "'Literata', Georgia, serif",
  sans: "'IBM Plex Sans', -apple-system, BlinkMacSystemFont, sans-serif"
};

const COMBINACIONES_COLOR = [
  { nombre: 'Papel y botella', tema: 'claro', acento: '#2F5D50', fondo: '#F4EFE6', texto: '#22201C' },
  { nombre: 'Sepia clásico', tema: 'sepia', acento: '#2F5D50', fondo: '#EFE5D1', texto: '#2B2318' },
  { nombre: 'Tinta nocturna', tema: 'oscuro', acento: '#5FA08D', fondo: '#191816', texto: '#E8E2D5' },
  { nombre: 'Pizarra y terracota', tema: 'claro', acento: '#8A3B28', fondo: '#F3EFE9', texto: '#1F1D1A' }
];

let contexto = null;
let capaPaneles = null;
let desuscripciones = [];
let ajustes = structuredClone(AJUSTES_POR_DEFECTO);
let memoriaLector = { paginasMontadas: [], paginaActual: 0, totalPaginas: 0, zoom: 100 };
let mediaOscuro = null;

function escapar(texto) {
  const d = document.createElement('div');
  d.textContent = String(texto ?? '');
  return d.innerHTML;
}

function calcularContraste(hex1, hex2) {
  const aRgb = (hex) => {
    const limpio = hex.replace('#', '');
    if (limpio.length !== 6) return null;
    const n = parseInt(limpio, 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  };
  const lum = ([r, g, b]) => {
    const [rs, gs, bs] = [r, g, b].map((c) => {
      const s = c / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * rs + 0.7152 * gs + 0.0722 * bs;
  };
  const c1 = aRgb(hex1);
  const c2 = aRgb(hex2);
  if (!c1 || !c2) return 21;
  const l1 = lum(c1);
  const l2 = lum(c2);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function aplicarAjustesVisuales() {
  const raiz = document.documentElement;
  let temaEfectivo = ajustes.tema;
  if (temaEfectivo === 'auto') {
    temaEfectivo = mediaOscuro && mediaOscuro.matches ? 'oscuro' : 'claro';
  }
  raiz.setAttribute('data-tema', temaEfectivo);

  raiz.style.removeProperty('--color-acento');
  raiz.style.removeProperty('--color-fondo');
  raiz.style.removeProperty('--color-tinta');
  if (ajustes.colorAcento) raiz.style.setProperty('--color-acento', ajustes.colorAcento);
  if (ajustes.colorFondo) raiz.style.setProperty('--color-fondo', ajustes.colorFondo);
  if (ajustes.colorTexto) raiz.style.setProperty('--color-tinta', ajustes.colorTexto);

  // Parámetros de modo lectura
  raiz.style.setProperty('--fuente-lectura', FUENTES_MAP[ajustes.fuenteLectura] || FUENTES_MAP['source-serif']);
  raiz.style.setProperty('--lectura-tamano', `${ajustes.tamanoLetra || 18}px`);
  raiz.style.setProperty('--lectura-interlineado', String(ajustes.interlineado || 1.65));
  raiz.style.setProperty('--lectura-margen', `${ajustes.margenes || 18}px`);

  const metaTema = document.querySelector('meta[name="theme-color"]');
  if (metaTema) {
    const fondoReal = getComputedStyle(raiz).getPropertyValue('--color-fondo').trim();
    if (fondoReal) metaTema.setAttribute('content', fondoReal);
  }
}

async function guardarAjustes() {
  if (contexto.bus.tieneCanal('almacenamiento:guardar-ajustes')) {
    await contexto.bus.solicitar('almacenamiento:guardar-ajustes', ajustes);
  }
}

function formatearMB(bytes) {
  if (!bytes) return '0 MB';
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function obtenerColorEfectivo(variable) {
  const val = getComputedStyle(document.documentElement).getPropertyValue(variable).trim();
  return /^#[0-9a-fA-F]{6}$/.test(val) ? val : '#22201C';
}

async function abrirPanelAjustes() {
  const existente = capaPaneles.querySelector('[data-panel="ajustes"]');
  if (existente) existente.remove();

  let espacio = { usado: 0, cuota: 0, porcentaje: 0, persistente: false };
  if (contexto.bus.tieneCanal('almacenamiento:estado-espacio')) {
    espacio = await contexto.bus.solicitar('almacenamiento:estado-espacio');
  }

  let estadoIA = { conectada: false, modelo: '' };
  if (contexto.bus.tieneCanal('ia:estado')) {
    estadoIA = await contexto.bus.solicitar('ia:estado');
  }

  const fondo = document.createElement('div');
  fondo.className = 'panel-fondo';
  fondo.dataset.panel = 'ajustes';

  const renderizar = () => {
    const colorFondoActual = ajustes.colorFondo || obtenerColorEfectivo('--color-fondo');
    const colorTextoActual = ajustes.colorTexto || obtenerColorEfectivo('--color-tinta');
    const colorAcentoActual = ajustes.colorAcento || obtenerColorEfectivo('--color-acento');
    const contraste = calcularContraste(colorFondoActual, colorTextoActual);
    const contrasteBajo = contraste < 4.5;

    const estadosModulos = contexto.nucleo.obtenerEstados();
    const filtroModulo = fondo.dataset.filtroModulo || 'todos';
    const filtroNivel = fondo.dataset.filtroNivel || 'todos';
    const eventos = contexto.errores
      .obtenerEventos({ modulo: filtroModulo, nivel: filtroNivel })
      .slice()
      .reverse();
    const modulosLog = contexto.errores.obtenerModulosRegistradosEnLog();

    fondo.innerHTML = `
      <div class="panel" role="dialog" aria-modal="true" aria-label="Ajustes">
        <div class="panel__encabezado">
          <h2 class="panel__titulo">Ajustes</h2>
          <button type="button" class="btn--icono" data-accion="cerrar" aria-label="Cerrar">${icono('cerrar')}</button>
        </div>

        <div class="panel__contenido">
          <!-- 1. APARIENCIA -->
          <section class="ajustes-seccion">
            <h3 class="ajustes-seccion__titulo">Apariencia</h3>
            <div class="selector-segmentado" role="group" aria-label="Tema visual">
              ${['claro', 'sepia', 'oscuro', 'auto']
                .map(
                  (t) => `
                <button type="button" class="selector-segmentado__op" data-tema-op="${t}"
                  aria-pressed="${ajustes.tema === t ? 'true' : 'false'}">
                  ${t.charAt(0).toUpperCase() + t.slice(1)}
                </button>`
                )
                .join('')}
            </div>

            <div style="display:flex;flex-wrap:wrap;gap:8px;">
              ${COMBINACIONES_COLOR.map(
                (c, idx) => `
                <button type="button" class="btn" data-combo="${idx}" style="min-height:40px;padding:0 10px;">
                  <span style="width:12px;height:12px;border-radius:50%;background:${c.fondo};border:2px solid ${c.acento};display:inline-block;"></span>
                  <span>${escapar(c.nombre)}</span>
                </button>`
              ).join('')}
            </div>

            <div class="fila-control">
              <label for="aj-color-acento">Color de acento</label>
              <input id="aj-color-acento" type="color" value="${colorAcentoActual}" style="width:48px;height:36px;border:1px solid var(--color-linea-fuerte);background:none;">
            </div>
            <div class="fila-control">
              <label for="aj-color-fondo">Color de fondo</label>
              <input id="aj-color-fondo" type="color" value="${colorFondoActual}" style="width:48px;height:36px;border:1px solid var(--color-linea-fuerte);background:none;">
            </div>
            <div class="fila-control">
              <label for="aj-color-texto">Color de texto</label>
              <input id="aj-color-texto" type="color" value="${colorTextoActual}" style="width:48px;height:36px;border:1px solid var(--color-linea-fuerte);background:none;">
            </div>

            ${
              contrasteBajo
                ? `<div class="nota-alerta">Contraste bajo (${contraste.toFixed(1)}:1). Se recomienda al menos 4.5:1 para leer cómodamente.</div>`
                : ''
            }

            <div>
              <button type="button" class="btn" data-accion="restablecer-apariencia">Restablecer apariencia</button>
            </div>
          </section>

          <!-- 2. LECTURA -->
          <section class="ajustes-seccion">
            <h3 class="ajustes-seccion__titulo">Lectura</h3>
            <div>
              <label class="etiqueta" for="aj-fuente">Tipo de letra (modo lectura)</label>
              <select id="aj-fuente" class="campo">
                <option value="source-serif" ${ajustes.fuenteLectura === 'source-serif' ? 'selected' : ''}>Source Serif 4 (serif)</option>
                <option value="literata" ${ajustes.fuenteLectura === 'literata' ? 'selected' : ''}>Literata (serif)</option>
                <option value="sans" ${ajustes.fuenteLectura === 'sans' ? 'selected' : ''}>IBM Plex Sans (sin remates)</option>
              </select>
            </div>

            <div>
              <label class="etiqueta" for="aj-tamano">Tamaño de letra: ${ajustes.tamanoLetra} px</label>
              <input id="aj-tamano" class="lector__rango" type="range" min="14" max="26" step="1" value="${ajustes.tamanoLetra}">
            </div>

            <div>
              <label class="etiqueta" for="aj-interlineado">Interlineado: ${ajustes.interlineado}</label>
              <input id="aj-interlineado" class="lector__rango" type="range" min="1.3" max="2.1" step="0.05" value="${ajustes.interlineado}">
            </div>

            <div>
              <label class="etiqueta" for="aj-margenes">Márgenes laterales: ${ajustes.margenes} px</label>
              <input id="aj-margenes" class="lector__rango" type="range" min="8" max="40" step="2" value="${ajustes.margenes}">
            </div>

            <div>
              <span class="etiqueta">Modo de inicio al abrir libros</span>
              <div class="selector-segmentado">
                <button type="button" class="selector-segmentado__op" data-modo-ini="original" aria-pressed="${ajustes.modoInicio === 'original'}">Página original</button>
                <button type="button" class="selector-segmentado__op" data-modo-ini="lectura" aria-pressed="${ajustes.modoInicio === 'lectura'}">Modo lectura</button>
              </div>
            </div>
          </section>

          <!-- 3. ESTUDIO -->
          <section class="ajustes-seccion">
            <h3 class="ajustes-seccion__titulo">Estudio</h3>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
              ${Object.entries(ajustes.nombresColores)
                .map(
                  ([clave, valor]) => `
                <div>
                  <label class="etiqueta" for="aj-col-${clave}">${clave}</label>
                  <input id="aj-col-${clave}" data-nombre-color="${clave}" class="campo" type="text" value="${escapar(valor)}">
                </div>`
                )
                .join('')}
            </div>

            <div class="fila-control">
              <label for="aj-pomodoro">Duración Pomodoro (min)</label>
              <input id="aj-pomodoro" class="campo" type="number" min="5" max="90" value="${ajustes.pomodoroMinutos}" style="max-width:96px;">
            </div>
          </section>

          <!-- 4. IA (OPCIONAL) -->
          <section class="ajustes-seccion">
            <h3 class="ajustes-seccion__titulo">Asistente de IA (opcional)</h3>
            <p class="texto-secundario">
              Estado: <strong>${estadoIA.conectada ? `Conectada (${estadoIA.modelo.replace(/^models\//, '')})` : 'Sin configurar'}</strong>
            </p>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <button type="button" class="btn btn--primario" data-accion="abrir-ia">Conectar mi IA</button>
              ${estadoIA.conectada ? '<button type="button" class="btn btn--peligro" data-accion="borrar-clave-ia">Borrar clave</button>' : ''}
            </div>
          </section>

          <!-- 5. DATOS Y COPIA DE SEGURIDAD -->
          <section class="ajustes-seccion">
            <h3 class="ajustes-seccion__titulo">Datos y copia de seguridad</h3>
            <p class="texto-secundario">
              Usado: <strong>${formatearMB(espacio.usado)}</strong>
              ${espacio.cuota > 0 ? `de ${formatearMB(espacio.cuota)} (${espacio.porcentaje}%)` : ''}
            </p>
            <div class="barra-progreso">
              <div class="barra-progreso__relleno" style="width:${Math.min(100, espacio.porcentaje)}%"></div>
            </div>
            <p class="texto-mono">Almacenamiento persistente: ${espacio.persistente ? 'Activado' : 'No confirmado'}</p>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <button type="button" class="btn" data-accion="exportar-respaldo">
                ${icono('descargar', 'icono icono--sm')}<span>Exportar copia (JSON)</span>
              </button>
              <button type="button" class="btn" data-accion="importar-respaldo">
                ${icono('subir', 'icono icono--sm')}<span>Restaurar copia</span>
              </button>
              <input id="aj-input-respaldo" type="file" accept="application/json,.json" hidden>
            </div>
          </section>

          <!-- 6. DEPURACIÓN -->
          <section class="ajustes-seccion">
            <h3 class="ajustes-seccion__titulo">Depuración y módulos</h3>
            <label class="fila-control" style="cursor:pointer;">
              <span>Modo depuración (avisos info y memoria)</span>
              <input id="aj-debug" type="checkbox" ${ajustes.modoDepuracion ? 'checked' : ''} style="width:22px;height:22px;accent-color:var(--color-acento);">
            </label>

            <div class="texto-mono" style="padding:8px;border:1px solid var(--color-linea);border-radius:4px;">
              Páginas en memoria:
              ${
                memoriaLector.paginasMontadas.length > 0
                  ? `[${memoriaLector.paginasMontadas.join(', ')}] (${memoriaLector.paginasMontadas.length}/5 · Pág ${memoriaLector.paginaActual}/${memoriaLector.totalPaginas})`
                  : 'Ningún libro abierto'
              }
            </div>

            <div class="lista-registro">
              ${estadosModulos
                .map(
                  (m) => `
                <div class="registro-item">
                  <div class="fila-control" style="min-height:36px;">
                    <div>
                      <strong>${escapar(m.nombre)}</strong>
                      <span class="etiqueta-estado">${escapar(m.estado)}</span>
                    </div>
                    <input type="checkbox" data-toggle-modulo="${escapar(m.id)}" ${m.estado === 'activo' ? 'checked' : ''} style="width:20px;height:20px;accent-color:var(--color-acento);">
                  </div>
                  ${m.ultimoError ? `<span style="color:var(--color-error);">${escapar(m.ultimoError)}</span>` : ''}
                </div>`
                )
                .join('')}
            </div>

            <div style="display:flex;gap:8px;">
              <select id="aj-filtro-modulo" class="bib__select" aria-label="Filtrar por módulo">
                <option value="todos">Todos los módulos</option>
                ${modulosLog.map((mod) => `<option value="${escapar(mod)}" ${filtroModulo === mod ? 'selected' : ''}>${escapar(mod)}</option>`).join('')}
              </select>
              <select id="aj-filtro-nivel" class="bib__select" aria-label="Filtrar por nivel">
                <option value="todos" ${filtroNivel === 'todos' ? 'selected' : ''}>Todos</option>
                <option value="error" ${filtroNivel === 'error' ? 'selected' : ''}>Errores</option>
                <option value="warn" ${filtroNivel === 'warn' ? 'selected' : ''}>Advertencias</option>
                <option value="info" ${filtroNivel === 'info' ? 'selected' : ''}>Información</option>
              </select>
            </div>

            <div class="lista-registro">
              ${
                eventos.length === 0
                  ? '<div class="registro-item texto-secundario">Sin eventos para este filtro.</div>'
                  : eventos
                      .slice(0, 60)
                      .map(
                        (ev) => `
                    <div class="registro-item">
                      <div class="registro-item__meta">
                        <span>${escapar(ev.codigo)} · ${escapar(ev.modulo)} · ${escapar(ev.nivel)}</span>
                        <span>${new Date(ev.hora).toLocaleTimeString('es-ES')}</span>
                      </div>
                      <span>${escapar(ev.mensaje)}</span>
                    </div>`
                      )
                      .join('')
              }
            </div>

            <div style="display:flex;gap:8px;">
              <button type="button" class="btn" data-accion="exportar-log">
                ${icono('descargar', 'icono icono--sm')}<span>Exportar registro</span>
              </button>
              <button type="button" class="btn btn--sutil" data-accion="limpiar-log">Limpiar</button>
            </div>
          </section>
        </div>
      </div>
    `;

    const cerrar = () => fondo.remove();
    fondo.querySelector('[data-accion="cerrar"]').addEventListener('click', cerrar);

    // Apariencia
    fondo.querySelectorAll('[data-tema-op]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        ajustes.tema = btn.dataset.temaOp;
        ajustes.colorFondo = '';
        ajustes.colorTexto = '';
        ajustes.colorAcento = '';
        aplicarAjustesVisuales();
        await guardarAjustes();
        renderizar();
      });
    });
    fondo.querySelectorAll('[data-combo]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const c = COMBINACIONES_COLOR[Number(btn.dataset.combo)];
        if (!c) return;
        ajustes.tema = c.tema;
        ajustes.colorAcento = c.acento;
        ajustes.colorFondo = c.fondo;
        ajustes.colorTexto = c.texto;
        aplicarAjustesVisuales();
        await guardarAjustes();
        renderizar();
      });
    });
    fondo.querySelector('#aj-color-acento').addEventListener('input', async (ev) => {
      ajustes.colorAcento = ev.target.value;
      aplicarAjustesVisuales();
      await guardarAjustes();
    });
    fondo.querySelector('#aj-color-fondo').addEventListener('input', async (ev) => {
      ajustes.colorFondo = ev.target.value;
      aplicarAjustesVisuales();
      await guardarAjustes();
      renderizar();
    });
    fondo.querySelector('#aj-color-texto').addEventListener('input', async (ev) => {
      ajustes.colorTexto = ev.target.value;
      aplicarAjustesVisuales();
      await guardarAjustes();
      renderizar();
    });
    fondo.querySelector('[data-accion="restablecer-apariencia"]').addEventListener('click', async () => {
      ajustes.tema = AJUSTES_POR_DEFECTO.tema;
      ajustes.colorAcento = '';
      ajustes.colorFondo = '';
      ajustes.colorTexto = '';
      ajustes.fuenteLectura = AJUSTES_POR_DEFECTO.fuenteLectura;
      ajustes.tamanoLetra = AJUSTES_POR_DEFECTO.tamanoLetra;
      ajustes.interlineado = AJUSTES_POR_DEFECTO.interlineado;
      ajustes.margenes = AJUSTES_POR_DEFECTO.margenes;
      aplicarAjustesVisuales();
      await guardarAjustes();
      renderizar();
    });

    // Lectura
    fondo.querySelector('#aj-fuente').addEventListener('change', async (ev) => {
      ajustes.fuenteLectura = ev.target.value;
      aplicarAjustesVisuales();
      await guardarAjustes();
    });
    fondo.querySelector('#aj-tamano').addEventListener('input', async (ev) => {
      ajustes.tamanoLetra = Number(ev.target.value);
      aplicarAjustesVisuales();
      await guardarAjustes();
      renderizar();
    });
    fondo.querySelector('#aj-interlineado').addEventListener('input', async (ev) => {
      ajustes.interlineado = Number(ev.target.value);
      aplicarAjustesVisuales();
      await guardarAjustes();
      renderizar();
    });
    fondo.querySelector('#aj-margenes').addEventListener('input', async (ev) => {
      ajustes.margenes = Number(ev.target.value);
      aplicarAjustesVisuales();
      await guardarAjustes();
      renderizar();
    });
    fondo.querySelectorAll('[data-modo-ini]').forEach((b) => {
      b.addEventListener('click', async () => {
        ajustes.modoInicio = b.dataset.modoIni;
        await guardarAjustes();
        renderizar();
      });
    });

    // Estudio
    fondo.querySelectorAll('[data-nombre-color]').forEach((inp) => {
      inp.addEventListener('change', async () => {
        const val = inp.value.trim();
        if (val) {
          ajustes.nombresColores[inp.dataset.nombreColor] = val;
          await guardarAjustes();
        }
      });
    });
    fondo.querySelector('#aj-pomodoro').addEventListener('change', async (ev) => {
      const n = Math.min(90, Math.max(5, parseInt(ev.target.value, 10) || 25));
      ajustes.pomodoroMinutos = n;
      await guardarAjustes();
    });

    // IA
    fondo.querySelector('[data-accion="abrir-ia"]').addEventListener('click', () => {
      cerrar();
      contexto.bus.emitir('ia:abrir-configuracion');
    });
    fondo.querySelector('[data-accion="borrar-clave-ia"]')?.addEventListener('click', async () => {
      if (contexto.bus.tieneCanal('ia:borrar-clave')) {
        await contexto.bus.solicitar('ia:borrar-clave');
        estadoIA = { conectada: false, modelo: '' };
        renderizar();
      }
    });

    // Copia de seguridad JSON
    fondo.querySelector('[data-accion="exportar-respaldo"]').addEventListener('click', async () => {
      const datos = await contexto.bus.solicitar('almacenamiento:exportar-respaldo');
      const blob = new Blob([JSON.stringify(datos, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `folio-tecnico-respaldo-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });

    const inputRespaldo = fondo.querySelector('#aj-input-respaldo');
    fondo.querySelector('[data-accion="importar-respaldo"]').addEventListener('click', () => inputRespaldo.click());
    inputRespaldo.addEventListener('change', async () => {
      const archivo = inputRespaldo.files?.[0];
      if (!archivo) return;
      try {
        const texto = await archivo.text();
        const datos = JSON.parse(texto);
        const res = await contexto.bus.solicitar('almacenamiento:importar-respaldo', datos);
        contexto.errores.info(
          'ajustes',
          'RESP-OK',
          `Copia restaurada: ${res.resaltados} notas, ${res.tarjetas} tarjetas, ${res.marcadores} marcadores.`,
          null,
          true
        );
      } catch (err) {
        contexto.errores.error('ajustes', 'RESP-ERR', 'No se pudo restaurar el archivo de copia de seguridad.', err);
      }
    });

    // Depuración
    fondo.querySelector('#aj-debug').addEventListener('change', async (ev) => {
      ajustes.modoDepuracion = ev.target.checked;
      contexto.errores.setModoDepuracion(ajustes.modoDepuracion);
      contexto.bus.emitir('depuracion:cambio', { activo: ajustes.modoDepuracion });
      await guardarAjustes();
    });
    fondo.querySelectorAll('[data-toggle-modulo]').forEach((chk) => {
      chk.addEventListener('change', async () => {
        await contexto.nucleo.cambiarEstadoModulo(chk.dataset.toggleModulo, chk.checked);
        renderizar();
      });
    });
    fondo.querySelector('#aj-filtro-modulo').addEventListener('change', (ev) => {
      fondo.dataset.filtroModulo = ev.target.value;
      renderizar();
    });
    fondo.querySelector('#aj-filtro-nivel').addEventListener('change', (ev) => {
      fondo.dataset.filtroNivel = ev.target.value;
      renderizar();
    });
    fondo.querySelector('[data-accion="exportar-log"]').addEventListener('click', () => contexto.errores.exportarArchivo());
    fondo.querySelector('[data-accion="limpiar-log"]').addEventListener('click', () => {
      contexto.errores.limpiar();
      renderizar();
    });
  };

  fondo.addEventListener('click', (ev) => { if (ev.target === fondo) fondo.remove(); });
  renderizar();
  capaPaneles.appendChild(fondo);
}

export const moduloAjustes = {
  id: 'ajustes',
  nombre: 'Ajustes y depuración',
  descripcion: 'Apariencia, tipografía, estudio, conexión de IA, copias de seguridad y depuración.',

  async iniciar(ctx) {
    contexto = ctx;
    capaPaneles = document.getElementById('capa-paneles');

    mediaOscuro = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
    if (mediaOscuro && mediaOscuro.addEventListener) {
      mediaOscuro.addEventListener('change', () => {
        if (ajustes.tema === 'auto') aplicarAjustesVisuales();
      });
    }

    if (ctx.bus.tieneCanal('almacenamiento:obtener-ajustes')) {
      const guardados = await ctx.bus.solicitar('almacenamiento:obtener-ajustes');
      ajustes = {
        ...structuredClone(AJUSTES_POR_DEFECTO),
        ...(guardados || {}),
        nombresColores: {
          ...AJUSTES_POR_DEFECTO.nombresColores,
          ...(guardados?.nombresColores || {})
        }
      };
    }

    ctx.errores.setModoDepuracion(ajustes.modoDepuracion);
    aplicarAjustesVisuales();

    desuscripciones = [
      ctx.bus.escuchar('ajustes:abrir', () => abrirPanelAjustes()),
      ctx.bus.escuchar('lector:memoria-actualizada', (info) => { memoriaLector = info; })
    ];
  },

  detener() {
    desuscripciones.forEach((fn) => fn());
    desuscripciones = [];
  }
};
