/**
 * modules/estudio/index.js — Tarjetas de repaso (Leitner + CSV Anki),
 * formulario de ecuaciones recortadas, figura fijada y sesiones Pomodoro.
 *
 * Interfaz del módulo:
 * - Recibe (eventos):
 *   - 'estudio:abrir-panel'             -> { libro, paginaActual }
 *   - 'estudio:nueva-tarjeta'           -> { libroId, pagina, texto?, nota?, pregunta?, respuesta? }
 *   - 'estudio:guardar-tarjetas-lote'   -> { libroId, pagina, tarjetas: [{ pregunta, respuesta }] }
 *   - 'estudio:guardar-formula-recorte' -> { libroId, pagina, imagenBlob }
 *   - 'lector:pagina-cambiada'          -> registra páginas recorridas en el día
 * - Entrega (eventos):
 *   - 'estudio:pomodoro-estado'         -> { activo, texto }
 *   - 'lector:iniciar-recorte'          -> { destino: 'formulario'|'fijar' }
 *   - 'lector:ir-a-pagina'              -> { pagina, guardarRetorno: true }
 * - Errores posibles:
 *   - EST-001: Error al guardar tarjeta o ecuación.
 */

import { icono } from '../../core/iconos.js';

/** Intervalos Leitner en días para las cajas 1..5 */
const INTERVALOS_LEITNER_DIAS = [1, 2, 4, 8, 16];

let contexto = null;
let capaPaneles = null;
let desuscripciones = [];

// Estado del temporizador Pomodoro (discreto, en segundo plano)
const pomodoro = {
  activo: false,
  enDescanso: false,
  segundosRestantes: 25 * 60,
  minutosTrabajo: 25,
  minutosDescanso: 5,
  intervalo: null,
  segundosAcumulados: 0
};

let paginasContadasHoy = new Set();

function escapar(texto) {
  const d = document.createElement('div');
  d.textContent = String(texto ?? '');
  return d.innerHTML;
}

function generarId(prefijo) {
  return `${prefijo}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function fechaHoyIso() {
  return new Date().toISOString().slice(0, 10);
}

function formatearReloj(seg) {
  const m = Math.floor(seg / 60);
  const s = seg % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

async function registrarActividadDiaria({ minutos = 0, paginaClave = null }) {
  if (!contexto.bus.tieneCanal('almacenamiento:listar-coleccion')) return;
  const hoy = fechaHoyIso();
  const todas = await contexto.bus.solicitar('almacenamiento:listar-coleccion', { tienda: 'sesiones' });
  const actual = todas.find((s) => s.fecha === hoy) || { fecha: hoy, minutos: 0, paginas: 0 };

  let cambio = false;
  if (minutos > 0) {
    actual.minutos = (actual.minutos || 0) + minutos;
    cambio = true;
  }
  if (paginaClave && !paginasContadasHoy.has(paginaClave)) {
    paginasContadasHoy.add(paginaClave);
    actual.paginas = (actual.paginas || 0) + 1;
    cambio = true;
  }

  if (cambio) {
    await contexto.bus.solicitar('almacenamiento:guardar-item', { tienda: 'sesiones', item: actual });
  }
}

function emitirEstadoPomodoro() {
  if (!contexto) return;
  const texto = pomodoro.activo
    ? `${pomodoro.enDescanso ? 'Descanso' : 'Estudio'} ${formatearReloj(pomodoro.segundosRestantes)}`
    : '';
  contexto.bus.emitir('estudio:pomodoro-estado', { activo: pomodoro.activo, texto });
}

async function iniciarPomodoro() {
  if (pomodoro.activo) return;
  if (contexto.bus.tieneCanal('almacenamiento:obtener-ajustes')) {
    const aj = await contexto.bus.solicitar('almacenamiento:obtener-ajustes');
    pomodoro.minutosTrabajo = Number(aj?.pomodoroMinutos) || 25;
  }
  if (pomodoro.segundosRestantes <= 0) {
    pomodoro.segundosRestantes = (pomodoro.enDescanso ? pomodoro.minutosDescanso : pomodoro.minutosTrabajo) * 60;
  }
  pomodoro.activo = true;
  emitirEstadoPomodoro();

  pomodoro.intervalo = window.setInterval(async () => {
    pomodoro.segundosRestantes -= 1;
    if (!pomodoro.enDescanso) {
      pomodoro.segundosAcumulados += 1;
      if (pomodoro.segundosAcumulados >= 60) {
        pomodoro.segundosAcumulados = 0;
        await registrarActividadDiaria({ minutos: 1 });
      }
    }

    if (pomodoro.segundosRestantes <= 0) {
      pomodoro.enDescanso = !pomodoro.enDescanso;
      pomodoro.segundosRestantes =
        (pomodoro.enDescanso ? pomodoro.minutosDescanso : pomodoro.minutosTrabajo) * 60;
      contexto.errores.info(
        'estudio',
        'POM-FIN',
        pomodoro.enDescanso ? 'Bloque de estudio completado. Tiempo de descanso.' : 'Fin del descanso. Listo para continuar.',
        null,
        true
      );
    }
    emitirEstadoPomodoro();
  }, 1000);
}

function pausarPomodoro() {
  if (pomodoro.intervalo) {
    clearInterval(pomodoro.intervalo);
    pomodoro.intervalo = null;
  }
  pomodoro.activo = false;
  emitirEstadoPomodoro();
}

function reiniciarPomodoro() {
  pausarPomodoro();
  pomodoro.enDescanso = false;
  pomodoro.segundosRestantes = pomodoro.minutosTrabajo * 60;
  pomodoro.segundosAcumulados = 0;
  emitirEstadoPomodoro();
}

/**
 * Diálogo para crear una tarjeta de repaso (desde un resaltado o manualmente).
 */
function abrirDialogoNuevaTarjeta({ libroId, pagina, texto = '', nota = '', pregunta = '', respuesta = '' }) {
  const fondo = document.createElement('div');
  fondo.className = 'panel-fondo';
  fondo.innerHTML = `
    <div class="panel" role="dialog" aria-modal="true" aria-label="Nueva tarjeta de repaso">
      <div class="panel__encabezado">
        <h2 class="panel__titulo">Nueva tarjeta · Pág. ${pagina || 1}</h2>
        <button type="button" class="btn--icono" data-accion="cerrar" aria-label="Cerrar">${icono('cerrar')}</button>
      </div>
      <div class="panel__contenido">
        <div>
          <label class="etiqueta" for="tarj-preg">Pregunta (anverso)</label>
          <textarea id="tarj-preg" class="campo" rows="3" style="padding:10px;min-height:76px;"
            placeholder="¿Qué expresa esta ley o definición?">${escapar(pregunta || (nota ? nota : ''))}</textarea>
        </div>
        <div>
          <label class="etiqueta" for="tarj-resp">Respuesta (reverso)</label>
          <textarea id="tarj-resp" class="campo" rows="4" style="padding:10px;min-height:92px;"
            placeholder="Respuesta precisa y concisa…">${escapar(respuesta || texto)}</textarea>
        </div>
      </div>
      <div class="panel__acciones">
        <button type="button" class="btn" data-accion="cerrar">Cancelar</button>
        <button type="button" class="btn btn--primario" data-accion="guardar">Guardar tarjeta</button>
      </div>
    </div>
  `;

  const cerrar = () => fondo.remove();
  fondo.addEventListener('click', (ev) => { if (ev.target === fondo) cerrar(); });
  fondo.querySelectorAll('[data-accion="cerrar"]').forEach((b) => b.addEventListener('click', cerrar));

  fondo.querySelector('[data-accion="guardar"]').addEventListener('click', async () => {
    const p = fondo.querySelector('#tarj-preg').value.trim();
    const r = fondo.querySelector('#tarj-resp').value.trim();
    if (!p || !r) return;
    try {
      await contexto.bus.solicitar('almacenamiento:guardar-item', {
        tienda: 'tarjetas',
        item: {
          id: generarId('tarj'),
          libroId,
          pagina: pagina || 1,
          pregunta: p,
          respuesta: r,
          caja: 1,
          proximoRepaso: Date.now(),
          creadoEn: Date.now()
        }
      });
      contexto.errores.info('estudio', 'TARJ-OK', 'Tarjeta guardada en la caja 1.', null, true);
      cerrar();
    } catch (err) {
      contexto.errores.error('estudio', 'EST-001', 'No se pudo guardar la tarjeta.', err);
    }
  });

  capaPaneles.appendChild(fondo);
}

/**
 * Diálogo para guardar una ecuación recortada en el Formulario del libro.
 */
function abrirDialogoGuardarFormula({ libroId, pagina, imagenBlob }) {
  const urlImg = URL.createObjectURL(imagenBlob);
  const fondo = document.createElement('div');
  fondo.className = 'panel-fondo';
  fondo.innerHTML = `
    <div class="panel" role="dialog" aria-modal="true" aria-label="Guardar en formulario">
      <div class="panel__encabezado">
        <h2 class="panel__titulo">Guardar en formulario · Pág. ${pagina}</h2>
        <button type="button" class="btn--icono" data-accion="cerrar" aria-label="Cerrar">${icono('cerrar')}</button>
      </div>
      <div class="panel__contenido">
        <div class="formula-item__img" style="border:1px solid var(--color-linea);">
          <img src="${urlImg}" alt="Ecuación recortada">
        </div>
        <div>
          <label class="etiqueta" for="form-nombre">Nombre de la ecuación</label>
          <input id="form-nombre" class="campo" type="text" placeholder="Ej. Ecuación de Bernoulli">
        </div>
        <div>
          <label class="etiqueta" for="form-vars">Explicación de sus variables y unidades</label>
          <textarea id="form-vars" class="campo" rows="4" style="padding:10px;min-height:92px;"
            placeholder="P: presión (Pa)&#10;ρ: densidad (kg/m³)&#10;v: velocidad (m/s)"></textarea>
        </div>
      </div>
      <div class="panel__acciones">
        <button type="button" class="btn" data-accion="cerrar">Cancelar</button>
        <button type="button" class="btn btn--primario" data-accion="guardar">Guardar en formulario</button>
      </div>
    </div>
  `;

  const cerrar = () => {
    URL.revokeObjectURL(urlImg);
    fondo.remove();
  };
  fondo.addEventListener('click', (ev) => { if (ev.target === fondo) cerrar(); });
  fondo.querySelectorAll('[data-accion="cerrar"]').forEach((b) => b.addEventListener('click', cerrar));

  fondo.querySelector('[data-accion="guardar"]').addEventListener('click', async () => {
    const nombre = fondo.querySelector('#form-nombre').value.trim();
    const variables = fondo.querySelector('#form-vars').value.trim();
    if (!nombre) return;
    try {
      await contexto.bus.solicitar('almacenamiento:guardar-item', {
        tienda: 'formulario',
        item: {
          id: generarId('form'),
          libroId,
          pagina,
          nombre,
          variables,
          imagenBlob,
          creadoEn: Date.now()
        }
      });
      contexto.errores.info('estudio', 'FORM-OK', 'Ecuación añadida al formulario.', null, true);
      cerrar();
    } catch (err) {
      contexto.errores.error('estudio', 'EST-001', 'No se pudo guardar la ecuación en el formulario.', err);
    }
  });

  capaPaneles.appendChild(fondo);
}

/**
 * Exporta las tarjetas del libro a CSV compatible con Anki.
 */
function exportarTarjetasAnkiCsv(libro, tarjetas) {
  const escaparCsv = (v) => `"${String(v ?? '').replace(/"/g, '""').replace(/\r?\n/g, '<br>')}"`;
  const etiquetaLibro = (libro.titulo || 'libro').replace(/[^a-zA-Z0-9áéíóúñÁÉÍÓÚÑ]+/g, '_').slice(0, 30);
  const filas = tarjetas.map(
    (t) => `${escaparCsv(t.pregunta)},${escaparCsv(t.respuesta)},${escaparCsv(`${etiquetaLibro} pag_${t.pagina}`)}`
  );
  const csv = '\uFEFF' + filas.join('\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `tarjetas-anki-${etiquetaLibro.toLowerCase()}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Abre el panel principal de Estudio: pestañas de Tarjetas (Leitner), Formulario y Sesión Pomodoro.
 */
async function abrirPanelEstudio({ libro, paginaActual }) {
  let pestana = 'tarjetas'; // 'tarjetas' | 'formulario' | 'sesion'
  let mostrandoRespuesta = false;
  let urlsFormulas = [];

  const limpiarUrls = () => {
    for (const u of urlsFormulas) URL.revokeObjectURL(u);
    urlsFormulas = [];
  };

  const fondo = document.createElement('div');
  fondo.className = 'panel-fondo';

  const renderizar = async () => {
    limpiarUrls();

    const tarjetas = await contexto.bus.solicitar('almacenamiento:listar-coleccion', {
      tienda: 'tarjetas',
      libroId: libro.id
    });
    const formulas = await contexto.bus.solicitar('almacenamiento:listar-coleccion', {
      tienda: 'formulario',
      libroId: libro.id
    });
    const sesiones = await contexto.bus.solicitar('almacenamiento:listar-coleccion', {
      tienda: 'sesiones'
    });

    const ahora = Date.now();
    const pendientes = tarjetas
      .filter((t) => (t.proximoRepaso || 0) <= ahora)
      .sort((a, b) => (a.caja || 1) - (b.caja || 1));
    const tarjetaActual = pendientes[0] || null;

    formulas.sort((a, b) => a.pagina - b.pagina);
    sesiones.sort((a, b) => b.fecha.localeCompare(a.fecha));
    const hoy = sesiones.find((s) => s.fecha === fechaHoyIso()) || { minutos: 0, paginas: 0 };

    let cuerpoHtml = '';

    if (pestana === 'tarjetas') {
      cuerpoHtml = `
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
          <span class="texto-secundario">${pendientes.length} por repasar hoy · ${tarjetas.length} en total</span>
          <button type="button" class="btn" data-acc="crear-tarjeta" style="min-height:40px;">
            ${icono('mas', 'icono icono--sm')}<span>Nueva</span>
          </button>
        </div>

        ${
          tarjetaActual
            ? `
          <div class="tarjeta-repaso">
            <span class="tarjeta-repaso__etiqueta">Caja Leitner ${tarjetaActual.caja || 1}/5 · Pág. ${tarjetaActual.pagina}</span>
            <div class="tarjeta-repaso__texto">${escapar(tarjetaActual.pregunta)}</div>
            ${
              mostrandoRespuesta
                ? `
              <hr class="linea">
              <span class="tarjeta-repaso__etiqueta">Respuesta</span>
              <div class="tarjeta-repaso__texto">${escapar(tarjetaActual.respuesta)}</div>
              <div style="display:flex;gap:8px;margin-top:8px;">
                <button type="button" class="btn btn--peligro" style="flex:1;" data-leitner="repasar">Repasar (Caja 1)</button>
                <button type="button" class="btn btn--primario" style="flex:1;" data-leitner="recorde">Recordé (Subir caja)</button>
              </div>`
                : `<button type="button" class="btn btn--primario" data-acc="mostrar-resp">Mostrar respuesta</button>`
            }
          </div>`
            : `<div class="nota-alerta nota-alerta--info">
                ${tarjetas.length === 0 ? 'Aún no tienes tarjetas en este libro. Crea una desde cualquier resaltado o con el botón "Nueva".' : 'Has completado todos los repasos pendientes de hoy.'}
              </div>`
        }

        ${
          tarjetas.length > 0
            ? `
          <div style="display:flex;justify-content:flex-end;">
            <button type="button" class="btn" data-acc="exportar-anki">
              ${icono('descargar', 'icono icono--sm')}<span>Exportar CSV para Anki</span>
            </button>
          </div>`
            : ''
        }
      `;
    } else if (pestana === 'formulario') {
      cuerpoHtml = `
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
          <span class="texto-secundario">${formulas.length} ecuación(es) reunidas</span>
          <button type="button" class="btn btn--primario" data-acc="recortar-ecuacion" style="min-height:40px;">
            ${icono('recortar', 'icono icono--sm')}<span>Recortar ecuación</span>
          </button>
        </div>

        ${
          formulas.length === 0
            ? '<p class="texto-secundario">Recorta ecuaciones desde las páginas del libro para reunir tu formulario técnico en una sola pantalla.</p>'
            : formulas
                .map((f) => {
                  const u = f.imagenBlob ? URL.createObjectURL(f.imagenBlob) : '';
                  if (u) urlsFormulas.push(u);
                  return `
                    <article class="formula-item">
                      ${u ? `<div class="formula-item__img"><img src="${u}" alt="${escapar(f.nombre)}"></div>` : ''}
                      <div class="formula-item__cuerpo">
                        <div class="item-editorial__fila">
                          <strong>${escapar(f.nombre)}</strong>
                          <div style="display:flex;gap:4px;">
                            <button type="button" class="btn btn--sutil" data-ir-pag="${f.pagina}" style="min-height:36px;padding:0 6px;font-size:12px;">p. ${f.pagina}</button>
                            <button type="button" class="btn--icono" data-borrar-form="${f.id}" style="min-width:36px;min-height:36px;" aria-label="Eliminar ecuación">${icono('basura', 'icono icono--sm')}</button>
                          </div>
                        </div>
                        ${f.variables ? `<pre class="texto-secundario" style="margin:0;white-space:pre-wrap;font-family:var(--fuente-ui);">${escapar(f.variables)}</pre>` : ''}
                      </div>
                    </article>`;
                })
                .join('')
        }
      `;
    } else {
      cuerpoHtml = `
        <div class="tarjeta-repaso" style="align-items:center;text-align:center;">
          <span class="tarjeta-repaso__etiqueta">${pomodoro.enDescanso ? 'Descanso' : 'Sesión Pomodoro'}</span>
          <div style="font-family:var(--fuente-mono);font-size:2.4rem;font-weight:600;">
            ${formatearReloj(pomodoro.segundosRestantes)}
          </div>
          <div style="display:flex;gap:8px;">
            ${
              pomodoro.activo
                ? '<button type="button" class="btn" data-pom="pausar">Pausar</button>'
                : '<button type="button" class="btn btn--primario" data-pom="iniciar">Iniciar</button>'
            }
            <button type="button" class="btn" data-pom="reiniciar">Reiniciar</button>
          </div>
        </div>

        <div class="ajustes-seccion">
          <h3 class="ajustes-seccion__titulo">Actividad de hoy (${fechaHoyIso()})</h3>
          <p><strong>${hoy.minutos || 0} min</strong> de estudio · <strong>${hoy.paginas || 0} páginas</strong> recorridas</p>
        </div>

        ${
          sesiones.length > 0
            ? `
          <div>
            <span class="etiqueta">Últimos días</span>
            <div class="lista-registro">
              ${sesiones
                .slice(0, 14)
                .map(
                  (s) => `
                <div class="registro-item">
                  <div class="registro-item__meta">
                    <span>${escapar(s.fecha)}</span>
                    <span>${s.minutos || 0} min · ${s.paginas || 0} págs.</span>
                  </div>
                </div>`
                )
                .join('')}
            </div>
          </div>`
            : ''
        }
      `;
    }

    fondo.innerHTML = `
      <div class="panel" role="dialog" aria-modal="true" aria-label="Herramientas de estudio">
        <div class="panel__encabezado">
          <h2 class="panel__titulo">Estudio</h2>
          <button type="button" class="btn--icono" data-accion="cerrar" aria-label="Cerrar">${icono('cerrar')}</button>
        </div>

        <div class="pestanas" role="tablist">
          <button type="button" class="pestana" role="tab" data-tab="tarjetas" aria-selected="${pestana === 'tarjetas'}">Tarjetas</button>
          <button type="button" class="pestana" role="tab" data-tab="formulario" aria-selected="${pestana === 'formulario'}">Formulario</button>
          <button type="button" class="pestana" role="tab" data-tab="sesion" aria-selected="${pestana === 'sesion'}">Sesión</button>
        </div>

        <div class="panel__contenido">${cuerpoHtml}</div>
      </div>
    `;

    const cerrar = () => {
      limpiarUrls();
      fondo.remove();
    };
    fondo.querySelector('[data-accion="cerrar"]').addEventListener('click', cerrar);

    fondo.querySelectorAll('[data-tab]').forEach((t) => {
      t.addEventListener('click', () => {
        pestana = t.dataset.tab;
        mostrandoRespuesta = false;
        renderizar();
      });
    });

    fondo.querySelector('[data-acc="crear-tarjeta"]')?.addEventListener('click', () => {
      cerrar();
      abrirDialogoNuevaTarjeta({ libroId: libro.id, pagina: paginaActual });
    });

    fondo.querySelector('[data-acc="mostrar-resp"]')?.addEventListener('click', () => {
      mostrandoRespuesta = true;
      renderizar();
    });

    fondo.querySelectorAll('[data-leitner]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!tarjetaActual) return;
        const recordo = btn.dataset.leitner === 'recorde';
        const nuevaCaja = recordo ? Math.min(5, (tarjetaActual.caja || 1) + 1) : 1;
        const dias = INTERVALOS_LEITNER_DIAS[nuevaCaja - 1] || 1;
        await contexto.bus.solicitar('almacenamiento:guardar-item', {
          tienda: 'tarjetas',
          item: {
            ...tarjetaActual,
            caja: nuevaCaja,
            proximoRepaso: Date.now() + dias * 86400000
          }
        });
        mostrandoRespuesta = false;
        renderizar();
      });
    });

    fondo.querySelector('[data-acc="exportar-anki"]')?.addEventListener('click', () => {
      exportarTarjetasAnkiCsv(libro, tarjetas);
    });

    fondo.querySelector('[data-acc="recortar-ecuacion"]')?.addEventListener('click', () => {
      cerrar();
      contexto.bus.emitir('lector:iniciar-recorte', { destino: 'formulario' });
    });

    fondo.querySelectorAll('[data-ir-pag]').forEach((b) => {
      b.addEventListener('click', () => {
        cerrar();
        contexto.bus.emitir('lector:ir-a-pagina', { pagina: Number(b.dataset.irPag), guardarRetorno: true });
      });
    });

    fondo.querySelectorAll('[data-borrar-form]').forEach((b) => {
      b.addEventListener('click', async () => {
        await contexto.bus.solicitar('almacenamiento:eliminar-item', { tienda: 'formulario', id: b.dataset.borrarForm });
        renderizar();
      });
    });

    fondo.querySelector('[data-pom="iniciar"]')?.addEventListener('click', async () => {
      await iniciarPomodoro();
      renderizar();
    });
    fondo.querySelector('[data-pom="pausar"]')?.addEventListener('click', () => {
      pausarPomodoro();
      renderizar();
    });
    fondo.querySelector('[data-pom="reiniciar"]')?.addEventListener('click', () => {
      reiniciarPomodoro();
      renderizar();
    });
  };

  fondo.addEventListener('click', (ev) => {
    if (ev.target === fondo) {
      limpiarUrls();
      fondo.remove();
    }
  });
  await renderizar();
  capaPaneles.appendChild(fondo);
}

export const moduloEstudio = {
  id: 'estudio',
  nombre: 'Estudio (Tarjetas, Formulario y Pomodoro)',
  descripcion: 'Repaso espaciado Leitner con exportación a Anki, formulario de ecuaciones y sesiones diarias.',

  iniciar(ctx) {
    contexto = ctx;
    capaPaneles = document.getElementById('capa-paneles');

    desuscripciones = [
      ctx.bus.escuchar('estudio:abrir-panel', (datos) => abrirPanelEstudio(datos)),
      ctx.bus.escuchar('estudio:nueva-tarjeta', (datos) => abrirDialogoNuevaTarjeta(datos)),
      ctx.bus.escuchar('estudio:guardar-formula-recorte', (datos) => abrirDialogoGuardarFormula(datos)),
      ctx.bus.escuchar('estudio:guardar-tarjetas-lote', async ({ libroId, pagina, tarjetas }) => {
        for (const t of tarjetas) {
          await ctx.bus.solicitar('almacenamiento:guardar-item', {
            tienda: 'tarjetas',
            item: {
              id: generarId('tarj'),
              libroId,
              pagina: pagina || 1,
              pregunta: t.pregunta,
              respuesta: t.respuesta,
              caja: 1,
              proximoRepaso: Date.now(),
              creadoEn: Date.now()
            }
          });
        }
        ctx.errores.info('estudio', 'TARJ-LOTE', `${tarjetas.length} tarjeta(s) guardadas.`, null, true);
      }),
      ctx.bus.escuchar('lector:pagina-cambiada', ({ libroId, pagina }) => {
        registrarActividadDiaria({ paginaClave: `${libroId}:${pagina}` });
      })
    ];
  },

  detener() {
    pausarPomodoro();
    desuscripciones.forEach((fn) => fn());
    desuscripciones = [];
  }
};
