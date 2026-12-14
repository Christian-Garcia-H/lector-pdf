/**
 * modules/almacenamiento/index.js — Persistencia local en IndexedDB (v2).
 *
 * Interfaz del módulo:
 * - Recibe (canales bus.responder):
 *   - 'almacenamiento:listar-libros'       -> Promise<LibroMeta[]>
 *   - 'almacenamiento:obtener-libro'       -> (id) => Promise<LibroMeta|null>
 *   - 'almacenamiento:obtener-archivo'     -> (id) => Promise<ArrayBuffer|null>
 *   - 'almacenamiento:guardar-libro'       -> ({ meta, archivoBuffer }) => Promise<LibroMeta>
 *   - 'almacenamiento:actualizar-libro'    -> (metaParcialConId) => Promise<LibroMeta>
 *   - 'almacenamiento:eliminar-libro'      -> (id) => Promise<void>
 *   - 'almacenamiento:obtener-ajustes'     -> () => Promise<Object>
 *   - 'almacenamiento:guardar-ajustes'     -> (ajustes) => Promise<Object>
 *   - 'almacenamiento:estado-espacio'      -> () => Promise<{ usado, cuota, porcentaje, persistente }>
 *   - 'almacenamiento:listar-coleccion'    -> ({ tienda, libroId? }) => Promise<any[]>
 *   - 'almacenamiento:guardar-item'        -> ({ tienda, item }) => Promise<any>
 *   - 'almacenamiento:eliminar-item'       -> ({ tienda, id }) => Promise<void>
 *   - 'almacenamiento:exportar-respaldo'   -> () => Promise<Object>
 *   - 'almacenamiento:importar-respaldo'   -> (datosJson) => Promise<{ resumen }>
 * - Entrega (eventos):
 *   - 'almacenamiento:libros-cambiaron'
 *   - 'almacenamiento:coleccion-cambio'    -> { tienda }
 *   - 'almacenamiento:espacio-bajo'
 * - Errores posibles:
 *   - ALM-001: Error al abrir o migrar IndexedDB.
 *   - ALM-002: Poco espacio disponible en el dispositivo.
 *   - ALM-003: Fallo al guardar datos.
 *   - ALM-004: Fallo al leer o actualizar registros.
 */

const NOMBRE_BD = 'folio_tecnico_bd';
const VERSION_BD = 2;
export const VERSION_DATOS = 2;

const TIENDAS_ESTUDIO = new Set(['resaltados', 'marcadores', 'tarjetas', 'formulario', 'sesiones']);
const UMBRAL_PORCENTAJE = 85;
const UMBRAL_LIBRE_BYTES = 150 * 1024 * 1024;

let bd = null;
let desuscripciones = [];

/**
 * Abre IndexedDB y migra incrementalmente sin borrar nunca libros ni notas previos.
 */
function abrirBD() {
  return new Promise((resolver, rechazar) => {
    const req = indexedDB.open(NOMBRE_BD, VERSION_BD);

    req.onupgradeneeded = (ev) => {
      const db = ev.target.result;
      const versionAnterior = ev.oldVersion;

      // Versión 1: libros, archivos binarios y ajustes
      if (versionAnterior < 1) {
        if (!db.objectStoreNames.contains('libros')) {
          const storeLibros = db.createObjectStore('libros', { keyPath: 'id' });
          storeLibros.createIndex('ultimaApertura', 'ultimaApertura', { unique: false });
          storeLibros.createIndex('estante', 'estante', { unique: false });
        }
        if (!db.objectStoreNames.contains('archivos')) {
          db.createObjectStore('archivos', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('ajustes')) {
          db.createObjectStore('ajustes', { keyPath: 'clave' });
        }
      }

      // Versión 2: herramientas de estudio (resaltados, marcadores, tarjetas, formulario y sesiones)
      if (versionAnterior < 2) {
        if (!db.objectStoreNames.contains('resaltados')) {
          const st = db.createObjectStore('resaltados', { keyPath: 'id' });
          st.createIndex('libroId', 'libroId', { unique: false });
        }
        if (!db.objectStoreNames.contains('marcadores')) {
          const st = db.createObjectStore('marcadores', { keyPath: 'id' });
          st.createIndex('libroId', 'libroId', { unique: false });
        }
        if (!db.objectStoreNames.contains('tarjetas')) {
          const st = db.createObjectStore('tarjetas', { keyPath: 'id' });
          st.createIndex('libroId', 'libroId', { unique: false });
        }
        if (!db.objectStoreNames.contains('formulario')) {
          const st = db.createObjectStore('formulario', { keyPath: 'id' });
          st.createIndex('libroId', 'libroId', { unique: false });
        }
        if (!db.objectStoreNames.contains('sesiones')) {
          db.createObjectStore('sesiones', { keyPath: 'fecha' }); // 'YYYY-MM-DD'
        }
      }
    };

    req.onsuccess = () => resolver(req.result);
    req.onerror = () => rechazar(req.error || new Error('Error desconocido al abrir IndexedDB'));
  });
}

function ejecutarTx(tiendas, modo, operacion) {
  return new Promise((resolver, rechazar) => {
    if (!bd) {
      rechazar(new Error('La base de datos local no está inicializada.'));
      return;
    }
    const tx = bd.transaction(tiendas, modo);
    let resultado;
    tx.oncomplete = () => resolver(resultado);
    tx.onerror = () => rechazar(tx.error || new Error('Error en transacción de IndexedDB'));
    tx.onabort = () => rechazar(tx.error || new Error('Transacción abortada (posible falta de espacio)'));

    Promise.resolve(operacion(tx))
      .then((res) => { resultado = res; })
      .catch((err) => {
        try { tx.abort(); } catch { /* ignorar */ }
        rechazar(err);
      });
  });
}

function pedirPeticion(peticion) {
  return new Promise((resolver, rechazar) => {
    peticion.onsuccess = () => resolver(peticion.result);
    peticion.onerror = () => rechazar(peticion.error);
  });
}

async function verificarEspacio(errores, bus) {
  let persistente = false;
  let usado = 0;
  let cuota = 0;
  let porcentaje = 0;

  try {
    if (navigator.storage && typeof navigator.storage.persist === 'function') {
      const yaPersistente = await navigator.storage.persisted();
      persistente = yaPersistente || (await navigator.storage.persist());
    }
  } catch (err) {
    errores.warn('almacenamiento', 'ALM-005', 'No se pudo solicitar almacenamiento persistente.', err);
  }

  try {
    if (navigator.storage && typeof navigator.storage.estimate === 'function') {
      const est = await navigator.storage.estimate();
      usado = est.usage || 0;
      cuota = est.quota || 0;
      porcentaje = cuota > 0 ? Math.round((usado / cuota) * 100) : 0;
      const libre = cuota - usado;

      if (cuota > 0 && (porcentaje >= UMBRAL_PORCENTAJE || libre < UMBRAL_LIBRE_BYTES)) {
        const libreMB = Math.max(0, Math.round(libre / (1024 * 1024)));
        errores.warn(
          'almacenamiento',
          'ALM-002',
          `Queda poco espacio en el dispositivo (${libreMB} MB libres).`
        );
        bus.emitir('almacenamiento:espacio-bajo', { usado, cuota, porcentaje, libreMB });
      }
    }
  } catch (err) {
    errores.warn('almacenamiento', 'ALM-006', 'No se pudo consultar el espacio disponible.', err);
  }

  return { usado, cuota, porcentaje, persistente };
}

export const moduloAlmacenamiento = {
  id: 'almacenamiento',
  nombre: 'Almacenamiento local',
  descripcion: 'Guarda libros PDF, progreso, notas, tarjetas, formulario y ajustes en IndexedDB.',
  critico: true,

  async iniciar({ bus, errores }) {
    try {
      bd = await abrirBD();
    } catch (err) {
      errores.error('almacenamiento', 'ALM-001', 'No se pudo abrir el almacenamiento local del navegador.', err);
      throw err;
    }

    await ejecutarTx(['ajustes'], 'readwrite', async (tx) => {
      const store = tx.objectStore('ajustes');
      const actual = await pedirPeticion(store.get('__meta__'));
      if (!actual) {
        store.put({ clave: '__meta__', versionDatos: VERSION_DATOS, creadoEn: Date.now() });
      } else if ((actual.versionDatos || 0) < VERSION_DATOS) {
        store.put({ ...actual, versionDatos: VERSION_DATOS, migradoEn: Date.now() });
      }
    });

    verificarEspacio(errores, bus);

    desuscripciones = [
      bus.responder('almacenamiento:listar-libros', async () => {
        try {
          return await ejecutarTx(['libros'], 'readonly', (tx) =>
            pedirPeticion(tx.objectStore('libros').getAll())
          );
        } catch (err) {
          errores.error('almacenamiento', 'ALM-004', 'No se pudo leer la lista de libros.', err);
          return [];
        }
      }),

      bus.responder('almacenamiento:obtener-libro', async (id) => {
        try {
          return await ejecutarTx(['libros'], 'readonly', (tx) =>
            pedirPeticion(tx.objectStore('libros').get(id))
          );
        } catch (err) {
          errores.error('almacenamiento', 'ALM-004', 'No se pudieron leer los datos del libro.', err);
          return null;
        }
      }),

      bus.responder('almacenamiento:obtener-archivo', async (id) => {
        try {
          const reg = await ejecutarTx(['archivos'], 'readonly', (tx) =>
            pedirPeticion(tx.objectStore('archivos').get(id))
          );
          return reg ? reg.datos : null;
        } catch (err) {
          errores.error('almacenamiento', 'ALM-004', 'No se pudo recuperar el archivo PDF.', err);
          return null;
        }
      }),

      bus.responder('almacenamiento:guardar-libro', async ({ meta, archivoBuffer }) => {
        try {
          const registroMeta = { ...meta, versionDatos: VERSION_DATOS };
          await ejecutarTx(['libros', 'archivos'], 'readwrite', (tx) => {
            tx.objectStore('libros').put(registroMeta);
            tx.objectStore('archivos').put({ id: meta.id, datos: archivoBuffer });
          });
          bus.emitir('almacenamiento:libros-cambiaron');
          verificarEspacio(errores, bus);
          return registroMeta;
        } catch (err) {
          errores.error('almacenamiento', 'ALM-003', 'No se pudo guardar el libro. Verifica el espacio libre.', err);
          throw err;
        }
      }),

      bus.responder('almacenamiento:actualizar-libro', async (cambios) => {
        try {
          const actualizado = await ejecutarTx(['libros'], 'readwrite', async (tx) => {
            const store = tx.objectStore('libros');
            const previo = await pedirPeticion(store.get(cambios.id));
            if (!previo) throw new Error('Libro no encontrado');
            const nuevo = { ...previo, ...cambios };
            store.put(nuevo);
            return nuevo;
          });
          bus.emitir('almacenamiento:libros-cambiaron');
          return actualizado;
        } catch (err) {
          errores.error('almacenamiento', 'ALM-004', 'No se pudo actualizar la información del libro.', err);
          throw err;
        }
      }),

      bus.responder('almacenamiento:eliminar-libro', async (id) => {
        try {
          await ejecutarTx(['libros', 'archivos'], 'readwrite', (tx) => {
            tx.objectStore('libros').delete(id);
            tx.objectStore('archivos').delete(id);
          });
          bus.emitir('almacenamiento:libros-cambiaron');
        } catch (err) {
          errores.error('almacenamiento', 'ALM-004', 'No se pudo eliminar el libro.', err);
          throw err;
        }
      }),

      bus.responder('almacenamiento:obtener-ajustes', async () => {
        try {
          const reg = await ejecutarTx(['ajustes'], 'readonly', (tx) =>
            pedirPeticion(tx.objectStore('ajustes').get('usuario'))
          );
          return reg ? reg.valor : {};
        } catch (err) {
          errores.warn('almacenamiento', 'ALM-004', 'No se pudieron leer los ajustes guardados.', err);
          return {};
        }
      }),

      bus.responder('almacenamiento:guardar-ajustes', async (valor) => {
        try {
          // Garantizar que ninguna clave de IA se guarde jamás dentro de ajustes generales
          const limpio = { ...valor };
          delete limpio.claveIA;
          delete limpio.apiKey;
          await ejecutarTx(['ajustes'], 'readwrite', (tx) => {
            tx.objectStore('ajustes').put({ clave: 'usuario', valor: limpio, versionDatos: VERSION_DATOS });
          });
          return limpio;
        } catch (err) {
          errores.error('almacenamiento', 'ALM-003', 'No se pudieron guardar los ajustes.', err);
          throw err;
        }
      }),

      bus.responder('almacenamiento:estado-espacio', async () => {
        return await verificarEspacio(errores, bus);
      }),

      // --- Colecciones de estudio (resaltados, marcadores, tarjetas, formulario, sesiones) ---
      bus.responder('almacenamiento:listar-coleccion', async ({ tienda, libroId } = {}) => {
        if (!TIENDAS_ESTUDIO.has(tienda)) throw new Error(`Colección desconocida: ${tienda}`);
        try {
          return await ejecutarTx([tienda], 'readonly', (tx) => {
            const store = tx.objectStore(tienda);
            if (libroId && store.indexNames.contains('libroId')) {
              return pedirPeticion(store.index('libroId').getAll(libroId));
            }
            return pedirPeticion(store.getAll());
          });
        } catch (err) {
          errores.error('almacenamiento', 'ALM-004', `No se pudo leer la colección "${tienda}".`, err);
          return [];
        }
      }),

      bus.responder('almacenamiento:guardar-item', async ({ tienda, item }) => {
        if (!TIENDAS_ESTUDIO.has(tienda)) throw new Error(`Colección desconocida: ${tienda}`);
        try {
          const conVersion = { ...item, versionDatos: VERSION_DATOS };
          await ejecutarTx([tienda], 'readwrite', (tx) => {
            tx.objectStore(tienda).put(conVersion);
          });
          bus.emitir('almacenamiento:coleccion-cambio', { tienda, item: conVersion });
          return conVersion;
        } catch (err) {
          errores.error('almacenamiento', 'ALM-003', `No se pudo guardar en "${tienda}".`, err);
          throw err;
        }
      }),

      bus.responder('almacenamiento:eliminar-item', async ({ tienda, id }) => {
        if (!TIENDAS_ESTUDIO.has(tienda)) throw new Error(`Colección desconocida: ${tienda}`);
        try {
          await ejecutarTx([tienda], 'readwrite', (tx) => {
            tx.objectStore(tienda).delete(id);
          });
          bus.emitir('almacenamiento:coleccion-cambio', { tienda, idEliminado: id });
        } catch (err) {
          errores.error('almacenamiento', 'ALM-004', `No se pudo eliminar de "${tienda}".`, err);
          throw err;
        }
      }),

      // --- Copia de seguridad JSON (nunca incluye la clave de IA ni binarios PDF) ---
      bus.responder('almacenamiento:exportar-respaldo', async () => {
        const tiendas = ['libros', 'resaltados', 'marcadores', 'tarjetas', 'sesiones', 'ajustes'];
        return await ejecutarTx(tiendas, 'readonly', async (tx) => {
          const libros = await pedirPeticion(tx.objectStore('libros').getAll());
          const resaltados = await pedirPeticion(tx.objectStore('resaltados').getAll());
          const marcadores = await pedirPeticion(tx.objectStore('marcadores').getAll());
          const tarjetas = await pedirPeticion(tx.objectStore('tarjetas').getAll());
          const sesiones = await pedirPeticion(tx.objectStore('sesiones').getAll());
          const regAjustes = await pedirPeticion(tx.objectStore('ajustes').get('usuario'));

          return {
            aplicacion: 'Folio Técnico',
            versionDatos: VERSION_DATOS,
            exportadoEn: new Date().toISOString(),
            progresoLibros: libros.map((l) => ({
              id: l.id,
              titulo: l.titulo,
              estante: l.estante,
              paginaActual: l.paginaActual,
              progreso: l.progreso,
              ultimaApertura: l.ultimaApertura
            })),
            resaltados,
            marcadores,
            tarjetas,
            sesiones,
            ajustes: regAjustes ? regAjustes.valor : {}
          };
        });
      }),

      bus.responder('almacenamiento:importar-respaldo', async (datos) => {
        if (!datos || typeof datos !== 'object' || !datos.versionDatos) {
          throw new Error('El archivo no tiene un formato de copia de seguridad válido.');
        }

        const tiendas = ['libros', 'resaltados', 'marcadores', 'tarjetas', 'sesiones'];
        const resumen = { resaltados: 0, marcadores: 0, tarjetas: 0, sesiones: 0, progreso: 0 };

        await ejecutarTx(tiendas, 'readwrite', async (tx) => {
          // Restaurar progreso solo de libros que ya existan en el dispositivo
          if (Array.isArray(datos.progresoLibros)) {
            const stLibros = tx.objectStore('libros');
            for (const p of datos.progresoLibros) {
              const existente = await pedirPeticion(stLibros.get(p.id));
              if (existente) {
                stLibros.put({
                  ...existente,
                  paginaActual: p.paginaActual ?? existente.paginaActual,
                  progreso: p.progreso ?? existente.progreso,
                  estante: p.estante ?? existente.estante,
                  ultimaApertura: Math.max(existente.ultimaApertura || 0, p.ultimaApertura || 0)
                });
                resumen.progreso += 1;
              }
            }
          }

          for (const nombre of ['resaltados', 'marcadores', 'tarjetas', 'sesiones']) {
            if (Array.isArray(datos[nombre])) {
              const st = tx.objectStore(nombre);
              for (const item of datos[nombre]) {
                st.put(item);
                resumen[nombre] += 1;
              }
            }
          }
        });

        bus.emitir('almacenamiento:libros-cambiaron');
        bus.emitir('almacenamiento:coleccion-cambio', { tienda: 'todas' });
        return resumen;
      })
    ];
  },

  detener() {
    desuscripciones.forEach((fn) => fn());
    desuscripciones = [];
    if (bd) {
      bd.close();
      bd = null;
    }
  }
};
