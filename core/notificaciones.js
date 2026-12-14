/**
 * core/notificaciones.js — Notificaciones cortas no bloqueantes con agrupación
 * de repetidos y detalle técnico copiable.
 */

import { icono } from './iconos.js';

export class GestorNotificaciones {
  /**
   * @param {HTMLElement} contenedor
   * @param {HTMLElement} capaPaneles
   * @param {import('./bus.js').BusEventos} bus
   * @param {import('./errores.js').GestorErrores} gestorErrores
   */
  constructor(contenedor, capaPaneles, bus, gestorErrores) {
    this._contenedor = contenedor;
    this._capaPaneles = capaPaneles;
    this._bus = bus;
    this._errores = gestorErrores;

    /** @type {Map<string, { registro: any, contador: number, el: HTMLElement, temporizador: number|null }>} */
    this._activas = new Map();

    this._bus.escuchar('registro:nuevo', (registro) => this._manejarRegistro(registro));
  }

  _manejarRegistro(registro) {
    // Los mensajes informativos solo se muestran si el modo depuración está activo o si se fuerza visibilidad
    if (registro.nivel === 'info' && !this._errores.esModoDepuracion() && !registro.forzarVisible) {
      return;
    }

    const clave = `${registro.nivel}|${registro.codigo}|${registro.mensaje}`;
    const existente = this._activas.get(clave);

    if (existente) {
      existente.contador += 1;
      existente.registro = registro;
      const badge = existente.el.querySelector('.aviso__contador');
      if (badge) {
        badge.textContent = `×${existente.contador}`;
        badge.hidden = false;
      }
      this._programarCierre(clave, existente);
      return;
    }

    const el = document.createElement('div');
    el.className = `aviso aviso--${registro.nivel}`;
    el.setAttribute('role', registro.nivel === 'error' ? 'alert' : 'status');

    el.innerHTML = `
      <button type="button" class="aviso__cuerpo" aria-label="Ver detalle técnico">
        <span class="aviso__cabecera">
          <span>${this._escapar(registro.codigo)}</span>
          <span>·</span>
          <span>${this._escapar(registro.modulo)}</span>
          <span class="aviso__contador" hidden>×1</span>
        </span>
        <span class="aviso__mensaje">${this._escapar(registro.mensaje)}</span>
      </button>
      <button type="button" class="aviso__cerrar" aria-label="Cerrar notificación">
        ${icono('cerrar', 'icono icono--sm')}
      </button>
    `;

    el.querySelector('.aviso__cuerpo').addEventListener('click', () => {
      const actual = this._activas.get(clave);
      this._abrirDetalle(actual ? actual.registro : registro, actual ? actual.contador : 1);
    });

    el.querySelector('.aviso__cerrar').addEventListener('click', () => {
      this._cerrar(clave);
    });

    this._contenedor.appendChild(el);
    const entrada = { registro, contador: 1, el, temporizador: null };
    this._activas.set(clave, entrada);
    this._programarCierre(clave, entrada);
  }

  _programarCierre(clave, entrada) {
    // Los errores permanecen en pantalla hasta que el usuario los cierre
    if (entrada.registro.nivel === 'error') return;

    if (entrada.temporizador) clearTimeout(entrada.temporizador);
    const duracion = entrada.registro.nivel === 'warn' ? 6000 : 3500;
    entrada.temporizador = window.setTimeout(() => this._cerrar(clave), duracion);
  }

  _cerrar(clave) {
    const entrada = this._activas.get(clave);
    if (!entrada) return;
    if (entrada.temporizador) clearTimeout(entrada.temporizador);
    entrada.el.remove();
    this._activas.delete(clave);
  }

  _abrirDetalle(registro, contador) {
    const horaLocal = new Date(registro.hora).toLocaleString('es-ES');
    const textoTecnico = [
      `Código: ${registro.codigo}`,
      `Módulo: ${registro.modulo}`,
      `Nivel: ${registro.nivel}`,
      `Hora: ${horaLocal} (${registro.hora})`,
      `Repeticiones: ${contador}`,
      `Mensaje: ${registro.mensaje}`,
      `Detalle: ${registro.detalle ? JSON.stringify(registro.detalle, null, 2) : 'Sin detalle adicional'}`
    ].join('\n');

    const fondo = document.createElement('div');
    fondo.className = 'panel-fondo';
    fondo.innerHTML = `
      <div class="panel" role="dialog" aria-modal="true" aria-label="Detalle del evento">
        <div class="panel__encabezado">
          <h2 class="panel__titulo">${this._escapar(registro.codigo)} · ${this._escapar(registro.modulo)}</h2>
          <button type="button" class="btn--icono" data-accion="cerrar" aria-label="Cerrar">
            ${icono('cerrar')}
          </button>
        </div>
        <div class="panel__contenido">
          <p class="texto-secundario">${this._escapar(registro.mensaje)}</p>
          <p class="texto-mono">Hora: ${this._escapar(horaLocal)}</p>
          <pre class="bloque-codigo">${this._escapar(textoTecnico)}</pre>
        </div>
        <div class="panel__acciones">
          <button type="button" class="btn" data-accion="cerrar">Cerrar</button>
          <button type="button" class="btn btn--primario" data-accion="copiar">
            ${icono('copiar', 'icono icono--sm')}
            <span>Copiar</span>
          </button>
        </div>
      </div>
    `;

    const cerrar = () => fondo.remove();
    fondo.addEventListener('click', (ev) => {
      if (ev.target === fondo) cerrar();
    });
    fondo.querySelectorAll('[data-accion="cerrar"]').forEach((b) => b.addEventListener('click', cerrar));

    const btnCopiar = fondo.querySelector('[data-accion="copiar"]');
    btnCopiar.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(textoTecnico);
        btnCopiar.querySelector('span').textContent = 'Copiado';
      } catch {
        // Respaldo si el portapapeles no está disponible
        const area = document.createElement('textarea');
        area.value = textoTecnico;
        document.body.appendChild(area);
        area.select();
        document.execCommand('copy');
        area.remove();
        btnCopiar.querySelector('span').textContent = 'Copiado';
      }
    });

    this._capaPaneles.appendChild(fondo);
  }

  _escapar(texto) {
    const div = document.createElement('div');
    div.textContent = String(texto ?? '');
    return div.innerHTML;
  }
}
