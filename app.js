/**
 * app.js — Punto de arranque completo de Folio Técnico.
 *
 * Registra todos los módulos independientes, activa el Service Worker
 * para uso sin conexión y coordina el botón Atrás de Android.
 */

import { BusEventos } from './core/bus.js';
import { GestorErrores } from './core/errores.js';
import { GestorNotificaciones } from './core/notificaciones.js';
import { Nucleo } from './core/nucleo.js';

import { moduloAlmacenamiento } from './modules/almacenamiento/index.js';
import { moduloAjustes } from './modules/ajustes/index.js';
import { moduloBiblioteca } from './modules/biblioteca/index.js';
import { moduloLector } from './modules/lector/index.js';
import { moduloNotas } from './modules/notas/index.js';
import { moduloEstudio } from './modules/estudio/index.js';
import { moduloIA } from './modules/ia/index.js';

async function registrarServiceWorker(errores) {
  if (!('serviceWorker' in navigator)) return;
  try {
    await navigator.serviceWorker.register('./sw.js', { scope: './' });
    errores.info('pwa', 'SW-OK', 'Service Worker registrado para uso sin conexión.');
  } catch (err) {
    errores.warn(
      'pwa',
      'SW-001',
      'No se pudo registrar el modo sin conexión (requiere HTTPS o localhost).',
      err
    );
  }
}

async function iniciarAplicacion() {
  const bus = new BusEventos();
  const errores = new GestorErrores(bus);

  const capaNotificaciones = document.getElementById('capa-notificaciones');
  const capaPaneles = document.getElementById('capa-paneles');
  new GestorNotificaciones(capaNotificaciones, capaPaneles, bus, errores);

  const nucleo = new Nucleo({ bus, errores });

  // Registro de bloques independientes (el fallo o desactivación de uno no tumba los demás)
  nucleo.registrar(moduloAlmacenamiento);
  nucleo.registrar(moduloAjustes);
  nucleo.registrar(moduloBiblioteca);
  nucleo.registrar(moduloLector);
  nucleo.registrar(moduloNotas);
  nucleo.registrar(moduloEstudio);
  nucleo.registrar(moduloIA);

  // Respetar el botón Atrás de Android: cierra paneles abiertos o vuelve a la biblioteca
  window.addEventListener('popstate', () => {
    const ultimoPanel = capaPaneles.lastElementChild;
    if (ultimoPanel) {
      ultimoPanel.remove();
      return;
    }
    const vistaLector = document.getElementById('vista-lector');
    if (vistaLector && !vistaLector.hidden) {
      bus.emitir('lector:cerrar');
    }
  });

  await nucleo.iniciarTodos();
  registrarServiceWorker(errores);
}

iniciarAplicacion();
