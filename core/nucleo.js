/**
 * core/nucleo.js — Núcleo modular.
 *
 * Responsabilidades:
 * - Registrar módulos independientes con interfaz documentada.
 * - Permitir desactivar cualquier módulo (persistido en localStorage).
 * - Aislar fallos al iniciar un módulo para que la aplicación siga abriendo.
 * - Exponer el estado de todos los módulos para el panel de depuración.
 */

const CLAVE_MODULOS_DESACTIVADOS = 'folio_modulos_desactivados_v1';

export class Nucleo {
  /**
   * @param {{ bus: import('./bus.js').BusEventos, errores: import('./errores.js').GestorErrores }} deps
   */
  constructor({ bus, errores }) {
    this.bus = bus;
    this.errores = errores;
    /** @type {Map<string, { definicion: any, estado: string, instancia: any, ultimoError: string|null }>} */
    this._modulos = new Map();
    this._desactivados = this._leerDesactivados();
  }

  /**
   * Registra un módulo.
   * Interfaz esperada de cada módulo:
   * - id: string único
   * - nombre: string legible
   * - descripcion: string breve
   * - critico?: boolean (si es true, se avisa al intentar desactivarlo)
   * - iniciar(contexto): Promise<void>|void
   * - detener?(): Promise<void>|void
   * @param {Object} definicion
   */
  registrar(definicion) {
    if (!definicion || !definicion.id) {
      throw new Error('Todo módulo debe definir un "id" único.');
    }
    this._modulos.set(definicion.id, {
      definicion,
      estado: 'registrado',
      instancia: null,
      ultimoError: null
    });
  }

  /**
   * Inicia todos los módulos registrados que no estén desactivados.
   * Si un módulo falla, se marca como 'error' y continúa con los demás.
   */
  async iniciarTodos() {
    for (const [id] of this._modulos) {
      if (this._desactivados.has(id)) {
        const entrada = this._modulos.get(id);
        entrada.estado = 'desactivado';
        this.errores.info('nucleo', 'NUC-002', `Módulo "${id}" omitido (desactivado).`);
        continue;
      }
      await this.iniciarModulo(id);
    }
    this.bus.emitir('nucleo:listo', this.obtenerEstados());
  }

  async iniciarModulo(id) {
    const entrada = this._modulos.get(id);
    if (!entrada) return;

    try {
      const contexto = {
        bus: this.bus,
        errores: this.errores,
        nucleo: this
      };
      entrada.instancia = (await entrada.definicion.iniciar(contexto)) || null;
      entrada.estado = 'activo';
      entrada.ultimoError = null;
      this.errores.info('nucleo', 'NUC-001', `Módulo "${entrada.definicion.nombre}" iniciado.`);
    } catch (err) {
      entrada.estado = 'error';
      entrada.ultimoError = err?.message || String(err);
      this.errores.error(
        id,
        `${id.toUpperCase().slice(0, 6)}-INIT`,
        `No se pudo iniciar el módulo "${entrada.definicion.nombre}".`,
        err
      );
    }
    this.bus.emitir('nucleo:estados-actualizados', this.obtenerEstados());
  }

  async cambiarEstadoModulo(id, activar) {
    const entrada = this._modulos.get(id);
    if (!entrada) return;

    if (activar) {
      this._desactivados.delete(id);
      this._guardarDesactivados();
      await this.iniciarModulo(id);
    } else {
      this._desactivados.add(id);
      this._guardarDesactivados();
      try {
        if (typeof entrada.definicion.detener === 'function') {
          await entrada.definicion.detener();
        }
      } catch (err) {
        this.errores.warn(id, 'NUC-003', `Aviso al detener el módulo "${id}".`, err);
      }
      entrada.estado = 'desactivado';
      this.bus.emitir('nucleo:estados-actualizados', this.obtenerEstados());
    }
  }

  obtenerEstados() {
    return Array.from(this._modulos.values()).map(({ definicion, estado, ultimoError }) => ({
      id: definicion.id,
      nombre: definicion.nombre,
      descripcion: definicion.descripcion,
      critico: Boolean(definicion.critico),
      estado,
      ultimoError
    }));
  }

  _leerDesactivados() {
    try {
      const crudo = localStorage.getItem(CLAVE_MODULOS_DESACTIVADOS);
      return new Set(crudo ? JSON.parse(crudo) : []);
    } catch {
      return new Set();
    }
  }

  _guardarDesactivados() {
    try {
      localStorage.setItem(CLAVE_MODULOS_DESACTIVADOS, JSON.stringify(Array.from(this._desactivados)));
    } catch {
      // Ignorar si localStorage no está disponible
    }
  }
}
