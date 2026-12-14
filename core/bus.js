/**
 * core/bus.js — Bus de eventos y solicitudes desacopladas entre módulos.
 *
 * Los módulos nunca se importan ni se llaman directamente entre sí:
 * - Publicar/escuchar eventos: bus.emitir(evento, datos), bus.escuchar(evento, fn)
 * - Solicitud/respuesta (1 proveedor): bus.responder(canal, fn), await bus.solicitar(canal, datos)
 */

export class BusEventos {
  constructor() {
    /** @type {Map<string, Set<Function>>} */
    this._oyentes = new Map();
    /** @type {Map<string, Function>} */
    this._respondedores = new Map();
  }

  /**
   * Suscribe una función a un evento. Devuelve una función para cancelar la suscripción.
   * @param {string} evento
   * @param {(datos: any) => void} manejador
   * @returns {() => void}
   */
  escuchar(evento, manejador) {
    if (!this._oyentes.has(evento)) {
      this._oyentes.set(evento, new Set());
    }
    this._oyentes.get(evento).add(manejador);
    return () => {
      const conjunto = this._oyentes.get(evento);
      if (conjunto) conjunto.delete(manejador);
    };
  }

  /**
   * Emite un evento a todos los oyentes suscritos.
   * El fallo de un oyente se aísla y se notifica por 'sistema:error-oyente' sin detener a los demás.
   * @param {string} evento
   * @param {any} [datos]
   */
  emitir(evento, datos) {
    const conjunto = this._oyentes.get(evento);
    if (!conjunto || conjunto.size === 0) return;

    for (const manejador of Array.from(conjunto)) {
      try {
        manejador(datos);
      } catch (err) {
        if (evento !== 'sistema:error-oyente') {
          this.emitir('sistema:error-oyente', { evento, error: err });
        }
      }
    }
  }

  /**
   * Registra un único proveedor para un canal de solicitud/respuesta.
   * @param {string} canal
   * @param {(datos: any) => Promise<any>|any} manejador
   * @returns {() => void}
   */
  responder(canal, manejador) {
    this._respondedores.set(canal, manejador);
    return () => {
      if (this._respondedores.get(canal) === manejador) {
        this._respondedores.delete(canal);
      }
    };
  }

  /**
   * Envía una solicitud a un canal registrado por otro módulo.
   * @param {string} canal
   * @param {any} [datos]
   * @returns {Promise<any>}
   */
  async solicitar(canal, datos) {
    const manejador = this._respondedores.get(canal);
    if (!manejador) {
      throw new Error(`No hay ningún módulo activo respondiendo al canal "${canal}".`);
    }
    return await manejador(datos);
  }

  /**
   * Comprueba si existe un proveedor activo para un canal.
   * @param {string} canal
   * @returns {boolean}
   */
  tieneCanal(canal) {
    return this._respondedores.has(canal);
  }
}
