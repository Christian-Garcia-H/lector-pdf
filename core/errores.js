/**
 * core/errores.js — Registro central de eventos y captura global de errores.
 *
 * Responsabilidades:
 * - Guardar los últimos 200 eventos (info, warn, error).
 * - Sanitizar cualquier dato sensible (claves de API, contenido de notas) antes de guardar.
 * - Capturar window.error y unhandledrejection.
 * - Exportar el registro filtrado o completo a un archivo descargable.
 */

const LIMITE_EVENTOS = 200;

/** Claves prohibidas en cualquier registro técnico */
const CLAVES_SENSIBLES = /api[_-]?key|clave|secret|token|password|nota|contenidoNota|textoNota|resaltadoTexto/i;

/** Patrón para redactar claves tipo Google AI Studio (AIza...) si aparecieran en texto */
const PATRON_CLAVE_GOOGLE = /AIza[0-9A-Za-z\-_]{20,}/g;

/**
 * Limpia recursivamente cadenas y objetos para garantizar que nunca se registren
 * claves de IA ni contenido de notas del usuario.
 * @param {any} valor
 * @param {number} [profundidad=0]
 * @returns {any}
 */
export function sanitizarDetalle(valor, profundidad = 0) {
  if (valor === null || valor === undefined) return '';
  if (profundidad > 4) return '[profundidad máxima]';

  if (typeof valor === 'string') {
    return valor.replace(PATRON_CLAVE_GOOGLE, '[CLAVE_REDACTADA]').slice(0, 1200);
  }

  if (valor instanceof Error) {
    return {
      nombre: valor.name,
      mensaje: sanitizarDetalle(valor.message, profundidad + 1),
      pila: sanitizarDetalle(valor.stack || '', profundidad + 1)
    };
  }

  if (Array.isArray(valor)) {
    return valor.slice(0, 20).map((item) => sanitizarDetalle(item, profundidad + 1));
  }

  if (typeof valor === 'object') {
    const limpio = {};
    for (const [k, v] of Object.entries(valor)) {
      if (CLAVES_SENSIBLES.test(k)) {
        limpio[k] = '[REDACTADO]';
      } else {
        limpio[k] = sanitizarDetalle(v, profundidad + 1);
      }
    }
    return limpio;
  }

  return valor;
}

export class GestorErrores {
  /**
   * @param {import('./bus.js').BusEventos} bus
   */
  constructor(bus) {
    this._bus = bus;
    /** @type {Array<Object>} */
    this._eventos = [];
    this._modoDepuracion = false;
    this._contadorId = 0;

    this._instalarCapturaGlobal();
  }

  setModoDepuracion(activo) {
    this._modoDepuracion = Boolean(activo);
  }

  esModoDepuracion() {
    return this._modoDepuracion;
  }

  /**
   * Registra un evento en el historial y lo emite para notificaciones.
   * @param {{
   *   nivel: 'info'|'warn'|'error',
   *   modulo: string,
   *   codigo: string,
   *   mensaje: string,
   *   detalle?: any,
   *   forzarVisible?: boolean
   * }} entrada
   */
  registrar({ nivel = 'info', modulo = 'nucleo', codigo = 'SYS-000', mensaje = '', detalle = null, forzarVisible = false }) {
    const registro = {
      id: ++this._contadorId,
      hora: new Date().toISOString(),
      nivel,
      modulo,
      codigo,
      mensaje: sanitizarDetalle(String(mensaje)),
      detalle: detalle ? sanitizarDetalle(detalle) : null,
      forzarVisible
    };

    this._eventos.push(registro);
    if (this._eventos.length > LIMITE_EVENTOS) {
      this._eventos.shift();
    }

    this._bus.emitir('registro:nuevo', registro);
    return registro;
  }

  info(modulo, codigo, mensaje, detalle = null, forzarVisible = false) {
    return this.registrar({ nivel: 'info', modulo, codigo, mensaje, detalle, forzarVisible });
  }

  warn(modulo, codigo, mensaje, detalle = null) {
    return this.registrar({ nivel: 'warn', modulo, codigo, mensaje, detalle });
  }

  error(modulo, codigo, mensaje, detalle = null) {
    return this.registrar({ nivel: 'error', modulo, codigo, mensaje, detalle });
  }

  /**
   * Devuelve el historial filtrado por módulo y/o nivel.
   * @param {{ modulo?: string, nivel?: string }} [filtro]
   */
  obtenerEventos({ modulo = 'todos', nivel = 'todos' } = {}) {
    return this._eventos.filter((ev) => {
      if (modulo !== 'todos' && ev.modulo !== modulo) return false;
      if (nivel !== 'todos' && ev.nivel !== nivel) return false;
      return true;
    });
  }

  obtenerModulosRegistradosEnLog() {
    return Array.from(new Set(this._eventos.map((e) => e.modulo))).sort();
  }

  limpiar() {
    this._eventos = [];
    this._bus.emitir('registro:limpiado');
  }

  /**
   * Genera un archivo JSON con los eventos actuales y dispara la descarga.
   */
  exportarArchivo() {
    const carga = {
      exportadoEn: new Date().toISOString(),
      agente: navigator.userAgent,
      totalEventos: this._eventos.length,
      eventos: this._eventos
    };
    const blob = new Blob([JSON.stringify(carga, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const enlace = document.createElement('a');
    enlace.href = url;
    enlace.download = `folio-tecnico-registro-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(enlace);
    enlace.click();
    enlace.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  _instalarCapturaGlobal() {
    window.addEventListener('error', (ev) => {
      this.error(
        'sistema',
        'SYS-001',
        'Error inesperado en la aplicación.',
        {
          mensaje: ev.message,
          archivo: ev.filename,
          linea: ev.lineno,
          columna: ev.colno,
          error: ev.error
        }
      );
    });

    window.addEventListener('unhandledrejection', (ev) => {
      this.error(
        'sistema',
        'SYS-002',
        'Operación interrumpida por una promesa rechazada.',
        ev.reason
      );
    });

    this._bus.escuchar('sistema:error-oyente', ({ evento, error }) => {
      this.error(
        'nucleo',
        'BUS-001',
        `Fallo al procesar el evento "${evento}".`,
        error
      );
    });
  }
}
