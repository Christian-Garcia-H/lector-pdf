/**
 * modules/ia/proveedor-gemini.js — Adaptador aislado para Google Gemini REST API.
 *
 * Separado del módulo principal de IA para poder añadir otros proveedores en el futuro.
 * Basado en la documentación oficial vigente de Google Gemini Developer API (v1beta):
 * - Listar modelos: GET https://generativelanguage.googleapis.com/v1beta/models
 * - Generar contenido: POST https://generativelanguage.googleapis.com/v1beta/{model}:generateContent
 * - Autenticación mediante cabecera x-goog-api-key (nunca en código ni registros).
 */

const BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';

/**
 * Clasifica errores de red y respuestas HTTP de Gemini en mensajes claros en español.
 */
function interpretarErrorHttp(status, cuerpoTexto) {
  if (status === 400 || status === 401 || status === 403) {
    return {
      codigo: 'IA-AUTH',
      mensaje: 'La clave de API de Google Gemini no es válida o no tiene permisos. Revísala en Ajustes.'
    };
  }
  if (status === 429) {
    return {
      codigo: 'IA-CUOTA',
      mensaje: 'Se agotó el límite gratuito por minuto o diario de tu clave de Gemini. Espera un momento o cambia de modelo.'
    };
  }
  if (status === 404) {
    return {
      codigo: 'IA-MODELO',
      mensaje: 'El modelo seleccionado ya no está disponible para esta clave. Actualiza la lista de modelos en Ajustes.'
    };
  }
  return {
    codigo: `IA-HTTP-${status}`,
    mensaje: `Error del servicio de Gemini (HTTP ${status}).`,
    detalle: (cuerpoTexto || '').slice(0, 300)
  };
}

/**
 * Convierte un Blob de imagen a Base64 sin el prefijo data:...;base64,
 */
function blobABase64(blob) {
  return new Promise((resolver, rechazar) => {
    const lector = new FileReader();
    lector.onloadend = () => {
      const res = String(lector.result || '');
      const idx = res.indexOf(',');
      resolver(idx >= 0 ? res.slice(idx + 1) : res);
    };
    lector.onerror = () => rechazar(new Error('No se pudo codificar la imagen.'));
    lector.readAsDataURL(blob);
  });
}

export const proveedorGemini = {
  id: 'gemini',
  nombre: 'Google Gemini (AI Studio)',

  /**
   * Consulta dinámicamente los modelos disponibles para la clave del usuario.
   * No fija ningún nombre de modelo en el código.
   * @param {string} clave
   * @returns {Promise<{ modelos: Array<{ id: string, nombre: string }>, recomendado: string }>}
   */
  async listarModelos(clave) {
    if (!navigator.onLine) {
      throw { codigo: 'IA-OFFLINE', mensaje: 'Sin conexión a internet. La IA requiere red para responder.' };
    }

    let resp;
    try {
      resp = await fetch(`${BASE_URL}/models`, {
        method: 'GET',
        headers: { 'x-goog-api-key': clave }
      });
    } catch {
      throw { codigo: 'IA-RED', mensaje: 'No se pudo conectar con Google Gemini. Comprueba tu conexión.' };
    }

    if (!resp.ok) {
      throw interpretarErrorHttp(resp.status, await resp.text());
    }

    const json = await resp.json();
    const modelos = (json.models || [])
      .filter(
        (m) =>
          Array.isArray(m.supportedGenerationMethods) &&
          m.supportedGenerationMethods.includes('generateContent') &&
          /gemini/i.test(m.name || '')
      )
      .map((m) => ({
        id: m.name, // Ej. "models/gemini-2.5-flash"
        nombre: m.displayName || m.name.replace(/^models\//, '')
      }));

    if (modelos.length === 0) {
      throw { codigo: 'IA-SIN-MODELOS', mensaje: 'No se encontraron modelos compatibles con generación de texto para esta clave.' };
    }

    // Elegir por defecto un modelo Flash disponible devuelto por la API
    const flash =
      modelos.find((m) => /flash/i.test(m.id) && !/lite|preview|exp|8b/i.test(m.id)) ||
      modelos.find((m) => /flash/i.test(m.id)) ||
      modelos[0];

    return { modelos, recomendado: flash.id };
  },

  /**
   * Envía una consulta (texto y opcionalmente un recorte de imagen) al modelo elegido.
   * @param {{ clave: string, modelo: string, instruccion: string, imagenBlob?: Blob }} params
   * @returns {Promise<string>}
   */
  async generar({ clave, modelo, instruccion, imagenBlob = null }) {
    if (!navigator.onLine) {
      throw { codigo: 'IA-OFFLINE', mensaje: 'Sin conexión a internet. La IA requiere red para responder.' };
    }

    const partes = [];
    if (imagenBlob) {
      const base64 = await blobABase64(imagenBlob);
      partes.push({
        inline_data: {
          mime_type: imagenBlob.type || 'image/jpeg',
          data: base64
        }
      });
    }
    partes.push({ text: instruccion });

    // Normalizar ruta evitando duplicar "models/"
    const rutaModelo = modelo.startsWith('models/') ? modelo : `models/${modelo}`;

    let resp;
    try {
      resp = await fetch(`${BASE_URL}/${rutaModelo}:generateContent`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': clave
        },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: partes }]
        })
      });
    } catch {
      throw { codigo: 'IA-RED', mensaje: 'No se pudo conectar con Google Gemini. Comprueba tu conexión.' };
    }

    if (!resp.ok) {
      throw interpretarErrorHttp(resp.status, await resp.text());
    }

    const data = await resp.json();
    const texto = data?.candidates?.[0]?.content?.parts
      ?.map((p) => p.text || '')
      .join('\n')
      .trim();

    if (!texto) {
      throw { codigo: 'IA-VACIA', mensaje: 'El modelo no devolvió texto para esta consulta.' };
    }
    return texto;
  }
};
