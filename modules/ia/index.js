/**
 * modules/ia/index.js — Asistente de IA opcional.
 *
 * La aplicación funciona completa sin este módulo ni clave de IA.
 * - La clave se guarda únicamente en localStorage del dispositivo (nunca en código,
 *   nunca en registros, nunca en copias de seguridad JSON).
 * - Siempre muestra qué fragmento o recorte se va a enviar antes de enviarlo.
 * - Indica la página de origen y marca cada respuesta como generada por IA.
 * - Las tarjetas generadas se revisan con casillas antes de guardarse.
 *
 * Interfaz del módulo:
 * - Recibe (eventos y canales):
 *   - 'ia:abrir-configuracion' -> abre la pantalla "Conectar mi IA"
 *   - 'ia:consultar'           -> { libro, pagina, texto?, imagenBlob?, accion? }
 *   - canal 'ia:estado'        -> () => { conectada, modelo, modelos }
 *   - canal 'ia:borrar-clave'  -> () => void
 * - Entrega (eventos):
 *   - 'estudio:guardar-tarjetas-lote' -> { libroId, pagina, tarjetas }
 *   - 'ia:estado-cambio'
 * - Errores posibles:
 *   - IA-AUTH, IA-CUOTA, IA-OFFLINE, IA-RED, IA-MODELO
 */

import { icono } from '../../core/iconos.js';
import { proveedorGemini } from './proveedor-gemini.js';

// Claves privadas solo en este dispositivo (fuera de IndexedDB y fuera de respaldos)
const STORAGE_CLAVE = 'folio_ia_clave_privada_v1';
const STORAGE_MODELO = 'folio_ia_modelo_activo_v1';
const STORAGE_MODELOS = 'folio_ia_modelos_cache_v1';

const ACCIONES_TEXTO = [
  { id: 'sencillo', etiqueta: 'Explicar más sencillo', prompt: 'Explica este fragmento técnico de ingeniería en español de forma más clara y sencilla, paso a paso, sin perder rigor:' },
  { id: 'traducir', etiqueta: 'Traducir al español', prompt: 'Traduce este fragmento técnico al español conservando la terminología precisa de ingeniería y las variables matemáticas:' },
  { id: 'formula', etiqueta: 'Explicar fórmula variable por variable', prompt: 'Explica la fórmula o expresión presente en este fragmento variable por variable, indicando significado físico y unidades habituales en el SI:' },
  { id: 'resumir', etiqueta: 'Resumir sección', prompt: 'Resume los puntos clave de este fragmento técnico en una lista breve y estructurada en español:' },
  { id: 'tarjetas', etiqueta: 'Crear tarjetas de repaso', prompt: 'Genera exactamente 3 tarjetas de estudio (pregunta y respuesta breve) en español basadas solo en este fragmento. Devuelve únicamente líneas con el formato:\nP: <pregunta>\nR: <respuesta>\nFragmento:' },
  { id: 'preguntas', etiqueta: 'Hacerme 5 preguntas', prompt: 'Formula 5 preguntas de autoevaluación en español sobre este fragmento técnico (con sus respuestas breves al final para verificar):' }
];

let contexto = null;
let capaPaneles = null;
let desuscripciones = [];

function escapar(texto) {
  const d = document.createElement('div');
  d.textContent = String(texto ?? '');
  return d.innerHTML;
}

function leerClave() {
  try { return localStorage.getItem(STORAGE_CLAVE) || ''; } catch { return ''; }
}
function guardarClave(clave) {
  try { localStorage.setItem(STORAGE_CLAVE, clave); } catch { /* ignorar */ }
}
function borrarClaveLocal() {
  try {
    localStorage.removeItem(STORAGE_CLAVE);
    localStorage.removeItem(STORAGE_MODELO);
    localStorage.removeItem(STORAGE_MODELOS);
  } catch { /* ignorar */ }
  contexto?.bus.emitir('ia:estado-cambio');
}
function leerModeloActivo() {
  try { return localStorage.getItem(STORAGE_MODELO) || ''; } catch { return ''; }
}
function guardarModeloActivo(modelo) {
  try { localStorage.setItem(STORAGE_MODELO, modelo); } catch { /* ignorar */ }
}
function leerModelosCache() {
  try { return JSON.parse(localStorage.getItem(STORAGE_MODELOS) || '[]'); } catch { return []; }
}
function guardarModelosCache(lista) {
  try { localStorage.setItem(STORAGE_MODELOS, JSON.stringify(lista)); } catch { /* ignorar */ }
}

/**
 * Extrae pares P: / R: generados por la IA para revisarlos antes de guardar.
 */
function parsearTarjetasSugeridas(texto) {
  const lineas = texto.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const tarjetas = [];
  let pregActual = '';
  for (const lin of lineas) {
    if (/^(P|Pregunta)\s*[:.-]/i.test(lin)) {
      pregActual = lin.replace(/^(P|Pregunta)\s*[:.-]\s*/i, '').trim();
    } else if (/^(R|Respuesta)\s*[:.-]/i.test(lin) && pregActual) {
      const resp = lin.replace(/^(R|Respuesta)\s*[:.-]\s*/i, '').trim();
      tarjetas.push({ pregunta: pregActual, respuesta: resp });
      pregActual = '';
    }
  }
  return tarjetas;
}

/**
 * Pantalla "Conectar mi IA" (accesible desde Ajustes o al intentar usar la IA sin clave).
 */
function abrirConfiguracionIA() {
  const fondo = document.createElement('div');
  fondo.className = 'panel-fondo';

  const renderizar = (mensajeEstado = '') => {
    const clave = leerClave();
    const modeloActivo = leerModeloActivo();
    const modelos = leerModelosCache();

    fondo.innerHTML = `
      <div class="panel" role="dialog" aria-modal="true" aria-label="Conectar mi IA">
        <div class="panel__encabezado">
          <h2 class="panel__titulo">Conectar mi IA</h2>
          <button type="button" class="btn--icono" data-accion="cerrar" aria-label="Cerrar">${icono('cerrar')}</button>
        </div>
        <div class="panel__contenido">
          <div class="nota-alerta nota-alerta--info">
            La app funciona completa sin IA. Si deseas activarla, conecta tu propia clave gratuita de Google Gemini.
            La clave se guarda solo en este teléfono y nunca se incluye en registros ni copias de seguridad.
          </div>

          <div class="nota-alerta">
            <strong>Aviso sobre el plan gratuito:</strong> en el nivel gratuito de Google AI Studio, Google puede usar los fragmentos que envíes para mejorar sus productos. Envía solo extractos puntuales, nunca documentos confidenciales.
          </div>

          <details>
            <summary style="cursor:pointer;font-weight:500;">Pasos para obtener tu clave en Google AI Studio</summary>
            <ol class="texto-secundario" style="padding-left:20px;margin-top:8px;display:flex;flex-direction:column;gap:6px;">
              <li>Abre <strong>aistudio.google.com</strong> en el navegador e inicia sesión con tu cuenta de Google.</li>
              <li>Entra en <strong>Get API key</strong> y toca <strong>Create API key</strong>.</li>
              <li>Copia la clave generada y pégala en el campo de abajo.</li>
              <li>Toca <strong>Probar conexión</strong> para consultar los modelos disponibles para tu clave.</li>
            </ol>
          </details>

          <div>
            <label class="etiqueta" for="ia-clave-input">Clave de API de Google Gemini</label>
            <input id="ia-clave-input" class="campo" type="password" autocomplete="off"
              placeholder="Pega aquí tu clave…" value="${escapar(clave)}">
          </div>

          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button type="button" class="btn btn--primario" id="ia-btn-probar">Probar conexión</button>
            ${clave ? '<button type="button" class="btn btn--peligro" id="ia-btn-borrar">Borrar clave</button>' : ''}
          </div>

          ${mensajeEstado ? `<p class="texto-mono">${escapar(mensajeEstado)}</p>` : ''}

          ${
            modelos.length > 0
              ? `
            <div>
              <label class="etiqueta" for="ia-modelo-select">Modelo activo (${modelos.length} disponibles)</label>
              <select id="ia-modelo-select" class="campo">
                ${modelos
                  .map(
                    (m) =>
                      `<option value="${escapar(m.id)}" ${m.id === modeloActivo ? 'selected' : ''}>${escapar(m.nombre)} (${escapar(m.id.replace(/^models\//, ''))})</option>`
                  )
                  .join('')}
              </select>
            </div>`
              : ''
          }
        </div>
      </div>
    `;

    const cerrar = () => fondo.remove();
    fondo.querySelector('[data-accion="cerrar"]').addEventListener('click', cerrar);

    fondo.querySelector('#ia-btn-probar').addEventListener('click', async () => {
      const nuevaClave = fondo.querySelector('#ia-clave-input').value.trim();
      if (!nuevaClave) return;
      renderizar('Consultando modelos disponibles en Google Gemini…');
      try {
        const { modelos: lista, recomendado } = await proveedorGemini.listarModelos(nuevaClave);
        guardarClave(nuevaClave);
        guardarModelosCache(lista);
        const actual = leerModeloActivo();
        const elegido = lista.some((m) => m.id === actual) ? actual : recomendado;
        guardarModeloActivo(elegido);
        contexto.bus.emitir('ia:estado-cambio');
        renderizar(`Conexión correcta. Modelo seleccionado: ${elegido.replace(/^models\//, '')}`);
      } catch (err) {
        contexto.errores.error('ia', err.codigo || 'IA-ERR', err.mensaje || 'No se pudo conectar con Gemini.');
        renderizar(err.mensaje || 'Error al probar conexión.');
      }
    });

    fondo.querySelector('#ia-btn-borrar')?.addEventListener('click', () => {
      borrarClaveLocal();
      renderizar('Clave eliminada de este dispositivo.');
    });

    fondo.querySelector('#ia-modelo-select')?.addEventListener('change', (ev) => {
      guardarModeloActivo(ev.target.value);
      contexto.bus.emitir('ia:estado-cambio');
    });
  };

  fondo.addEventListener('click', (ev) => { if (ev.target === fondo) fondo.remove(); });
  renderizar();
  capaPaneles.appendChild(fondo);
}

/**
 * Panel de consulta a la IA desde texto seleccionado o recorte de figura.
 * Muestra siempre qué se va a enviar antes de enviarlo.
 */
function abrirPanelConsulta({ libro, pagina, texto = '', imagenBlob = null, accion = '' }) {
  const clave = leerClave();
  const modelo = leerModeloActivo();

  if (!clave || !modelo) {
    contexto.errores.warn('ia', 'IA-NO-CFG', 'Configura primero tu clave de Gemini en Ajustes → Conectar mi IA.');
    abrirConfiguracionIA();
    return;
  }

  let accionActiva = accion || (imagenBlob ? 'figura' : 'sencillo');
  let respuesta = '';
  let tarjetasSugeridas = [];
  let cargando = false;
  let preguntaLibre = imagenBlob ? 'Explica esta figura, diagrama o ecuación en español, detallando ejes, componentes o variables.' : '';
  const urlImg = imagenBlob ? URL.createObjectURL(imagenBlob) : null;

  const fondo = document.createElement('div');
  fondo.className = 'panel-fondo';

  const cerrar = () => {
    if (urlImg) URL.revokeObjectURL(urlImg);
    fondo.remove();
  };

  const renderizar = () => {
    fondo.innerHTML = `
      <div class="panel" role="dialog" aria-modal="true" aria-label="Asistente de IA">
        <div class="panel__encabezado">
          <h2 class="panel__titulo">Asistente de IA · Pág. ${pagina}</h2>
          <button type="button" class="btn--icono" data-accion="cerrar" aria-label="Cerrar">${icono('cerrar')}</button>
        </div>

        <div class="panel__contenido">
          <div class="nota-alerta nota-alerta--info" style="font-size:12px;">
            <strong>Se enviará únicamente este contenido</strong> (nunca el libro completo) al modelo
            <code>${escapar(modelo.replace(/^models\//, ''))}</code>. En el plan gratuito Google puede usar lo enviado para mejorar sus productos.
          </div>

          ${
            urlImg
              ? `<div class="formula-item__img" style="border:1px solid var(--color-linea);"><img src="${urlImg}" alt="Recorte a consultar"></div>`
              : `<blockquote class="item-editorial__cita">${escapar(texto.slice(0, 1200))}</blockquote>`
          }

          ${
            !imagenBlob
              ? `
            <div style="display:flex;flex-wrap:wrap;gap:6px;">
              ${ACCIONES_TEXTO.map(
                (a) => `
                <button type="button" class="estante-chip" data-ia-acc="${a.id}"
                  aria-pressed="${accionActiva === a.id ? 'true' : 'false'}">
                  ${escapar(a.etiqueta)}
                </button>`
              ).join('')}
            </div>`
              : `
            <div>
              <label class="etiqueta" for="ia-preg-fig">Pregunta sobre la figura</label>
              <textarea id="ia-preg-fig" class="campo" rows="2" style="padding:10px;min-height:60px;">${escapar(preguntaLibre)}</textarea>
            </div>`
          }

          <div>
            <button type="button" class="btn btn--primario" id="ia-enviar" ${cargando ? 'disabled' : ''}>
              ${cargando ? 'Consultando a Gemini…' : 'Enviar fragmento'}
            </button>
          </div>

          ${
            respuesta
              ? `
            <div class="ia-respuesta">
              <div class="ia-respuesta__marca">
                <span>Generado por IA · Verificar con el libro</span>
                <span>Origen: ${escapar(libro.titulo)} · Pág. ${pagina}</span>
              </div>
              <div class="ia-respuesta__texto">${escapar(respuesta)}</div>
            </div>`
              : ''
          }

          ${
            tarjetasSugeridas.length > 0
              ? `
            <div class="ajustes-seccion">
              <h3 class="ajustes-seccion__titulo">Revisar tarjetas antes de guardar</h3>
              ${tarjetasSugeridas
                .map(
                  (t, i) => `
                <label class="registro-item" style="cursor:pointer;border:1px solid var(--color-linea);border-radius:4px;">
                  <div style="display:flex;gap:8px;align-items:flex-start;">
                    <input type="checkbox" data-tarj-idx="${i}" checked style="width:20px;height:20px;margin-top:2px;accent-color:var(--color-acento);">
                    <div>
                      <div><strong>P:</strong> ${escapar(t.pregunta)}</div>
                      <div class="texto-secundario"><strong>R:</strong> ${escapar(t.respuesta)}</div>
                    </div>
                  </div>
                </label>`
                )
                .join('')}
              <button type="button" class="btn btn--primario" id="ia-guardar-tarjetas">
                Guardar tarjetas seleccionadas
              </button>
            </div>`
              : ''
          }
        </div>
      </div>
    `;

    fondo.querySelector('[data-accion="cerrar"]').addEventListener('click', cerrar);

    fondo.querySelectorAll('[data-ia-acc]').forEach((b) => {
      b.addEventListener('click', () => {
        accionActiva = b.dataset.iaAcc;
        renderizar();
      });
    });

    const inputFig = fondo.querySelector('#ia-preg-fig');
    if (inputFig) {
      inputFig.addEventListener('input', (ev) => { preguntaLibre = ev.target.value; });
    }

    fondo.querySelector('#ia-enviar').addEventListener('click', async () => {
      cargando = true;
      respuesta = '';
      tarjetasSugeridas = [];
      renderizar();

      let instruccion = '';
      if (imagenBlob) {
        instruccion = `${preguntaLibre || 'Explica esta figura técnica en español.'}\nContexto: libro "${libro.titulo}", página ${pagina}.`;
      } else {
        const def = ACCIONES_TEXTO.find((a) => a.id === accionActiva) || ACCIONES_TEXTO[0];
        instruccion = `${def.prompt}\n\n[Origen: "${libro.titulo}", página ${pagina}]\n${texto.slice(0, 3500)}`;
      }

      try {
        respuesta = await proveedorGemini.generar({ clave, modelo, instruccion, imagenBlob });
        if (accionActiva === 'tarjetas') {
          tarjetasSugeridas = parsearTarjetasSugeridas(respuesta);
        }
      } catch (err) {
        contexto.errores.error('ia', err.codigo || 'IA-ERR', err.mensaje || 'Error al consultar la IA.');
      } finally {
        cargando = false;
        renderizar();
      }
    });

    fondo.querySelector('#ia-guardar-tarjetas')?.addEventListener('click', () => {
      const seleccionadas = [];
      fondo.querySelectorAll('[data-tarj-idx]').forEach((chk) => {
        if (chk.checked) seleccionadas.push(tarjetasSugeridas[Number(chk.dataset.tarjIdx)]);
      });
      if (seleccionadas.length > 0) {
        contexto.bus.emitir('estudio:guardar-tarjetas-lote', {
          libroId: libro.id,
          pagina,
          tarjetas: seleccionadas
        });
        tarjetasSugeridas = [];
        renderizar();
      }
    });
  };

  fondo.addEventListener('click', (ev) => { if (ev.target === fondo) cerrar(); });
  renderizar();
  capaPaneles.appendChild(fondo);
}

export const moduloIA = {
  id: 'ia',
  nombre: 'Asistente de IA (opcional)',
  descripcion: 'Conecta tu clave de Google Gemini para explicar, traducir, resumir o consultar figuras.',

  iniciar(ctx) {
    contexto = ctx;
    capaPaneles = document.getElementById('capa-paneles');

    desuscripciones = [
      ctx.bus.escuchar('ia:abrir-configuracion', () => abrirConfiguracionIA()),
      ctx.bus.escuchar('ia:consultar', (datos) => abrirPanelConsulta(datos)),
      ctx.bus.responder('ia:estado', () => ({
        conectada: Boolean(leerClave() && leerModeloActivo()),
        modelo: leerModeloActivo(),
        modelos: leerModelosCache()
      })),
      ctx.bus.responder('ia:borrar-clave', () => {
        borrarClaveLocal();
        return true;
      })
    ];
  },

  detener() {
    desuscripciones.forEach((fn) => fn());
    desuscripciones = [];
  }
};
