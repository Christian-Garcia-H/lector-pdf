/**
 * modules/notas/index.js — Resaltados en 4 colores, cuaderno del libro,
 * marcadores con nombre y exportación a Markdown.
 *
 * Interfaz del módulo:
 * - Recibe (eventos):
 *   - 'notas:crear-resaltado' -> { libroId, pagina, texto, contextoPrevio, contextoSiguiente, color, capitulo, pedirTexto? }
 *   - 'notas:abrir-cuaderno'  -> { libro, paginaActual, capituloActual }
 *   - 'notas:agregar-marcador'-> { libroId, pagina, capitulo }
 * - Entrega (eventos):
 *   - 'lector:ir-a-pagina'            -> { pagina, guardarRetorno: true }
 *   - 'lector:resaltados-actualizados'
 *   - 'estudio:nueva-tarjeta'         -> { libroId, pagina, texto, nota }
 * - Errores posibles:
 *   - NOTAS-001: Error al guardar resaltado o nota.
 *   - NOTAS-002: Error al guardar marcador.
 */

import { icono } from '../../core/iconos.js';

const NOMBRES_COLORES_DEFECTO = {
  definicion: 'Definición',
  formula: 'Fórmula',
  importante: 'Importante',
  duda: 'Duda'
};

let contexto = null;
let capaPaneles = null;
let desuscripciones = [];

function escapar(texto) {
  const d = document.createElement('div');
  d.textContent = String(texto ?? '');
  return d.innerHTML;
}

function generarId(prefijo) {
  return `${prefijo}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

async function obtenerNombresColores() {
  if (!contexto.bus.tieneCanal('almacenamiento:obtener-ajustes')) {
    return { ...NOMBRES_COLORES_DEFECTO };
  }
  const aj = await contexto.bus.solicitar('almacenamiento:obtener-ajustes');
  return { ...NOMBRES_COLORES_DEFECTO, ...(aj?.nombresColores || {}) };
}

/**
 * Abre el diálogo para guardar (o editar) un resaltado con nota opcional y color.
 */
async function abrirDialogoResaltado(datos, existente = null) {
  const nombres = await obtenerNombresColores();
  const colorInicial = existente?.color || datos.color || 'definicion';

  const fondo = document.createElement('div');
  fondo.className = 'panel-fondo';
  fondo.innerHTML = `
    <div class="panel" role="dialog" aria-modal="true" aria-label="${existente ? 'Editar nota' : 'Nuevo resaltado'}">
      <div class="panel__encabezado">
        <h2 class="panel__titulo">${existente ? 'Editar resaltado' : 'Guardar resaltado'} · Pág. ${existente?.pagina || datos.pagina}</h2>
        <button type="button" class="btn--icono" data-accion="cerrar" aria-label="Cerrar">${icono('cerrar')}</button>
      </div>
      <div class="panel__contenido">
        <div>
          <span class="etiqueta">Color / Categoría</span>
          <div class="selector-segmentado" role="group" aria-label="Color de resaltado">
            ${Object.entries(nombres)
              .map(
                ([clave, nombre]) => `
              <button type="button" class="selector-segmentado__op" data-color="${clave}"
                aria-pressed="${colorInicial === clave ? 'true' : 'false'}">
                ${escapar(nombre)}
              </button>`
              )
              .join('')}
          </div>
        </div>

        <div>
          <label class="etiqueta" for="res-texto">Fragmento resaltado</label>
          <textarea id="res-texto" class="campo" rows="3" style="padding:10px;min-height:78px;"
            ${datos.pedirTexto || existente ? '' : 'readonly'}>${escapar(existente ? existente.texto : datos.texto)}</textarea>
        </div>

        <div>
          <label class="etiqueta" for="res-nota">Nota personal (opcional)</label>
          <textarea id="res-nota" class="campo" rows="3" style="padding:10px;min-height:78px;"
            placeholder="Añade una aclaración, paso intermedio o duda…">${escapar(existente?.nota || '')}</textarea>
        </div>
      </div>
      <div class="panel__acciones">
        <button type="button" class="btn" data-accion="cerrar">Cancelar</button>
        <button type="button" class="btn btn--primario" data-accion="guardar">Guardar</button>
      </div>
    </div>
  `;

  let colorSeleccionado = colorInicial;
  fondo.querySelectorAll('[data-color]').forEach((btn) => {
    btn.addEventListener('click', () => {
      colorSeleccionado = btn.dataset.color;
      fondo.querySelectorAll('[data-color]').forEach((b) =>
        b.setAttribute('aria-pressed', b.dataset.color === colorSeleccionado ? 'true' : 'false')
      );
    });
  });

  const cerrar = () => fondo.remove();
  fondo.addEventListener('click', (ev) => { if (ev.target === fondo) cerrar(); });
  fondo.querySelectorAll('[data-accion="cerrar"]').forEach((b) => b.addEventListener('click', cerrar));

  fondo.querySelector('[data-accion="guardar"]').addEventListener('click', async () => {
    const texto = fondo.querySelector('#res-texto').value.trim();
    const nota = fondo.querySelector('#res-nota').value.trim();
    if (!texto) return;

    const item = existente
      ? { ...existente, texto, nota, color: colorSeleccionado, actualizadoEn: Date.now() }
      : {
          id: generarId('res'),
          libroId: datos.libroId,
          pagina: datos.pagina,
          texto,
          contextoPrevio: datos.contextoPrevio || '',
          contextoSiguiente: datos.contextoSiguiente || '',
          color: colorSeleccionado,
          capitulo: datos.capitulo || 'Sin capítulo',
          nota,
          creadoEn: Date.now()
        };

    try {
      await contexto.bus.solicitar('almacenamiento:guardar-item', { tienda: 'resaltados', item });
      contexto.bus.emitir('lector:resaltados-actualizados');
      contexto.errores.info('notas', 'NOTAS-OK', 'Resaltado guardado.', null, true);
      cerrar();
    } catch (err) {
      contexto.errores.error('notas', 'NOTAS-001', 'No se pudo guardar el resaltado.', err);
    }
  });

  capaPaneles.appendChild(fondo);
}

/**
 * Diálogo para añadir un marcador con nombre en la página actual.
 */
function abrirDialogoMarcador({ libroId, pagina, capitulo }) {
  const fondo = document.createElement('div');
  fondo.className = 'panel-fondo';
  fondo.innerHTML = `
    <div class="panel" role="dialog" aria-modal="true" aria-label="Nuevo marcador">
      <div class="panel__encabezado">
        <h2 class="panel__titulo">Marcador · Pág. ${pagina}</h2>
        <button type="button" class="btn--icono" data-accion="cerrar" aria-label="Cerrar">${icono('cerrar')}</button>
      </div>
      <div class="panel__contenido">
        <label class="etiqueta" for="marc-nombre">Nombre del marcador</label>
        <input id="marc-nombre" class="campo" type="text"
          value="${escapar(capitulo ? `${capitulo} (pág. ${pagina})` : `Página ${pagina}`)}"
          placeholder="Ej. Demostración teorema de Nyquist">
      </div>
      <div class="panel__acciones">
        <button type="button" class="btn" data-accion="cerrar">Cancelar</button>
        <button type="button" class="btn btn--primario" data-accion="guardar">Guardar marcador</button>
      </div>
    </div>
  `;

  const cerrar = () => fondo.remove();
  fondo.addEventListener('click', (ev) => { if (ev.target === fondo) cerrar(); });
  fondo.querySelectorAll('[data-accion="cerrar"]').forEach((b) => b.addEventListener('click', cerrar));

  const guardar = async () => {
    const nombre = fondo.querySelector('#marc-nombre').value.trim();
    if (!nombre) return;
    try {
      await contexto.bus.solicitar('almacenamiento:guardar-item', {
        tienda: 'marcadores',
        item: {
          id: generarId('marc'),
          libroId,
          pagina,
          nombre,
          creadoEn: Date.now()
        }
      });
      contexto.errores.info('notas', 'MARC-OK', `Marcador guardado en página ${pagina}.`, null, true);
      cerrar();
    } catch (err) {
      contexto.errores.error('notas', 'NOTAS-002', 'No se pudo guardar el marcador.', err);
    }
  };

  fondo.querySelector('[data-accion="guardar"]').addEventListener('click', guardar);
  fondo.querySelector('#marc-nombre').addEventListener('keydown', (ev) => { if (ev.key === 'Enter') guardar(); });
  capaPaneles.appendChild(fondo);
  fondo.querySelector('#marc-nombre').select();
}

/**
 * Exporta todos los resaltados y notas de un libro a un archivo Markdown (.md).
 */
function exportarCuadernoMarkdown(libro, resaltados, nombresColores) {
  const ordenados = [...resaltados].sort((a, b) => a.pagina - b.pagina || a.creadoEn - b.creadoEn);
  const lineas = [
    `# Cuaderno de estudio — ${libro.titulo}`,
    libro.autor ? `*Autor:* ${libro.autor}` : '',
    `*Exportado:* ${new Date().toLocaleDateString('es-ES')}`,
    ''
  ].filter(Boolean);

  for (const r of ordenados) {
    const cat = nombresColores[r.color] || r.color;
    lineas.push(`## Página ${r.pagina} · ${cat}${r.capitulo && r.capitulo !== 'Sin capítulo' ? ` (${r.capitulo})` : ''}`);
    lineas.push(`> ${r.texto}`);
    if (r.nota) {
      lineas.push('');
      lineas.push(`**Nota:** ${r.nota}`);
    }
    lineas.push('');
  }

  const blob = new Blob([lineas.join('\n')], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `cuaderno-${(libro.titulo || 'libro').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40)}.md`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Abre el Cuaderno del libro (Resaltados y Notas + Marcadores) con filtros por color y capítulo.
 */
async function abrirCuaderno({ libro, paginaActual, capituloActual }) {
  const nombres = await obtenerNombresColores();
  let pestana = 'notas'; // 'notas' | 'marcadores'
  let filtroColor = 'todos';
  let filtroCapitulo = 'todos';

  const fondo = document.createElement('div');
  fondo.className = 'panel-fondo';

  const renderizar = async () => {
    const resaltados = await contexto.bus.solicitar('almacenamiento:listar-coleccion', {
      tienda: 'resaltados',
      libroId: libro.id
    });
    const marcadores = await contexto.bus.solicitar('almacenamiento:listar-coleccion', {
      tienda: 'marcadores',
      libroId: libro.id
    });

    resaltados.sort((a, b) => a.pagina - b.pagina || a.creadoEn - b.creadoEn);
    marcadores.sort((a, b) => a.pagina - b.pagina);

    const capitulos = Array.from(new Set(resaltados.map((r) => r.capitulo || 'Sin capítulo')));
    const filtrados = resaltados.filter((r) => {
      if (filtroColor !== 'todos' && r.color !== filtroColor) return false;
      if (filtroCapitulo !== 'todos' && (r.capitulo || 'Sin capítulo') !== filtroCapitulo) return false;
      return true;
    });

    fondo.innerHTML = `
      <div class="panel" role="dialog" aria-modal="true" aria-label="Cuaderno del libro">
        <div class="panel__encabezado">
          <h2 class="panel__titulo">Cuaderno</h2>
          <button type="button" class="btn--icono" data-accion="cerrar" aria-label="Cerrar">${icono('cerrar')}</button>
        </div>

        <div class="pestanas" role="tablist">
          <button type="button" class="pestana" role="tab" data-tab="notas" aria-selected="${pestana === 'notas'}">
            Resaltados (${resaltados.length})
          </button>
          <button type="button" class="pestana" role="tab" data-tab="marcadores" aria-selected="${pestana === 'marcadores'}">
            Marcadores (${marcadores.length})
          </button>
        </div>

        <div class="panel__contenido">
          ${
            pestana === 'notas'
              ? `
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <select id="cuad-filtro-color" class="bib__select" aria-label="Filtrar por color">
                <option value="todos">Todos los colores</option>
                ${Object.entries(nombres)
                  .map(([k, v]) => `<option value="${k}" ${filtroColor === k ? 'selected' : ''}>${escapar(v)}</option>`)
                  .join('')}
              </select>
              <select id="cuad-filtro-cap" class="bib__select" aria-label="Filtrar por capítulo">
                <option value="todos">Todos los capítulos</option>
                ${capitulos
                  .map((c) => `<option value="${escapar(c)}" ${filtroCapitulo === c ? 'selected' : ''}>${escapar(c)}</option>`)
                  .join('')}
              </select>
            </div>

            ${
              filtrados.length === 0
                ? '<p class="texto-secundario">Aún no hay resaltados ni notas para este filtro. Selecciona texto en modo lectura o añade una nota desde Herramientas.</p>'
                : `<div class="lista-editorial">
                    ${filtrados
                      .map(
                        (r) => `
                      <article class="item-editorial">
                        <div class="item-editorial__fila">
                          <button type="button" class="btn btn--sutil" data-ir-pag="${r.pagina}" style="min-height:36px;padding:0;">
                            <span class="texto-mono">Pág. ${r.pagina} · ${escapar(nombres[r.color] || r.color)}</span>
                          </button>
                          <div style="display:flex;gap:4px;">
                            <button type="button" class="btn btn--sutil" data-a-tarjeta="${r.id}" style="min-height:36px;padding:0 6px;font-size:12px;">Tarjeta</button>
                            <button type="button" class="btn--icono" data-editar-res="${r.id}" style="min-width:36px;min-height:36px;" aria-label="Editar">${icono('editar', 'icono icono--sm')}</button>
                            <button type="button" class="btn--icono" data-borrar-res="${r.id}" style="min-width:36px;min-height:36px;" aria-label="Eliminar">${icono('basura', 'icono icono--sm')}</button>
                          </div>
                        </div>
                        <p class="item-editorial__cita item-editorial__cita--${r.color}">${escapar(r.texto)}</p>
                        ${r.nota ? `<p class="item-editorial__nota">${escapar(r.nota)}</p>` : ''}
                      </article>`
                      )
                      .join('')}
                  </div>`
            }
          `
              : `
            <div>
              <button type="button" class="btn btn--primario" data-accion="nuevo-marcador">
                ${icono('marcador', 'icono icono--sm')}
                <span>Marcar página actual (${paginaActual})</span>
              </button>
            </div>
            ${
              marcadores.length === 0
                ? '<p class="texto-secundario">Sin marcadores en este libro.</p>'
                : `<div class="lista-editorial">
                    ${marcadores
                      .map(
                        (m) => `
                      <div class="item-editorial">
                        <div class="item-editorial__fila">
                          <button type="button" class="btn btn--sutil" data-ir-pag="${m.pagina}" style="min-height:40px;padding:0;text-align:left;flex:1;justify-content:flex-start;">
                            <span><strong>p. ${m.pagina}</strong> · ${escapar(m.nombre)}</span>
                          </button>
                          <button type="button" class="btn--icono" data-borrar-marc="${m.id}" style="min-width:40px;min-height:40px;" aria-label="Eliminar marcador">
                            ${icono('basura', 'icono icono--sm')}
                          </button>
                        </div>
                      </div>`
                      )
                      .join('')}
                  </div>`
            }
          `
          }
        </div>

        ${
          pestana === 'notas' && resaltados.length > 0
            ? `
          <div class="panel__acciones">
            <button type="button" class="btn" data-accion="exportar-md">
              ${icono('descargar', 'icono icono--sm')}
              <span>Exportar a Markdown</span>
            </button>
          </div>`
            : ''
        }
      </div>
    `;

    const cerrar = () => fondo.remove();
    fondo.querySelector('[data-accion="cerrar"]').addEventListener('click', cerrar);

    fondo.querySelectorAll('[data-tab]').forEach((t) => {
      t.addEventListener('click', () => {
        pestana = t.dataset.tab;
        renderizar();
      });
    });

    fondo.querySelector('#cuad-filtro-color')?.addEventListener('change', (ev) => {
      filtroColor = ev.target.value;
      renderizar();
    });
    fondo.querySelector('#cuad-filtro-cap')?.addEventListener('change', (ev) => {
      filtroCapitulo = ev.target.value;
      renderizar();
    });

    fondo.querySelectorAll('[data-ir-pag]').forEach((b) => {
      b.addEventListener('click', () => {
        cerrar();
        contexto.bus.emitir('lector:ir-a-pagina', { pagina: Number(b.dataset.irPag), guardarRetorno: true });
      });
    });

    fondo.querySelectorAll('[data-a-tarjeta]').forEach((b) => {
      b.addEventListener('click', () => {
        const res = resaltados.find((x) => x.id === b.dataset.aTarjeta);
        if (res) {
          contexto.bus.emitir('estudio:nueva-tarjeta', {
            libroId: libro.id,
            pagina: res.pagina,
            texto: res.texto,
            nota: res.nota || ''
          });
        }
      });
    });

    fondo.querySelectorAll('[data-editar-res]').forEach((b) => {
      b.addEventListener('click', () => {
        const res = resaltados.find((x) => x.id === b.dataset.editarRes);
        if (res) {
          cerrar();
          abrirDialogoResaltado(res, res);
        }
      });
    });

    fondo.querySelectorAll('[data-borrar-res]').forEach((b) => {
      b.addEventListener('click', async () => {
        await contexto.bus.solicitar('almacenamiento:eliminar-item', { tienda: 'resaltados', id: b.dataset.borrarRes });
        contexto.bus.emitir('lector:resaltados-actualizados');
        renderizar();
      });
    });

    fondo.querySelector('[data-accion="nuevo-marcador"]')?.addEventListener('click', () => {
      cerrar();
      abrirDialogoMarcador({ libroId: libro.id, pagina: paginaActual, capitulo: capituloActual });
    });

    fondo.querySelectorAll('[data-borrar-marc]').forEach((b) => {
      b.addEventListener('click', async () => {
        await contexto.bus.solicitar('almacenamiento:eliminar-item', { tienda: 'marcadores', id: b.dataset.borrarMarc });
        renderizar();
      });
    });

    fondo.querySelector('[data-accion="exportar-md"]')?.addEventListener('click', () => {
      exportarCuadernoMarkdown(libro, resaltados, nombres);
    });
  };

  fondo.addEventListener('click', (ev) => { if (ev.target === fondo) fondo.remove(); });
  await renderizar();
  capaPaneles.appendChild(fondo);
}

export const moduloNotas = {
  id: 'notas',
  nombre: 'Notas y cuaderno',
  descripcion: 'Resaltados en 4 colores, cuaderno del libro, marcadores y exportación a Markdown.',

  iniciar(ctx) {
    contexto = ctx;
    capaPaneles = document.getElementById('capa-paneles');

    desuscripciones = [
      ctx.bus.escuchar('notas:crear-resaltado', (datos) => abrirDialogoResaltado(datos)),
      ctx.bus.escuchar('notas:abrir-cuaderno', (datos) => abrirCuaderno(datos)),
      ctx.bus.escuchar('notas:agregar-marcador', (datos) => abrirDialogoMarcador(datos))
    ];
  },

  detener() {
    desuscripciones.forEach((fn) => fn());
    desuscripciones = [];
  }
};
