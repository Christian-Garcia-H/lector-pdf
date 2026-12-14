/**
 * modules/lector/reflow.js — Motor de modo lectura (reflow) para PDF técnicos.
 *
 * Analiza las coordenadas X, Y y tamaños de letra de PDF.js para:
 * 1. Detectar 1 o 2 columnas respetando títulos y bloques que cruzan ambas columnas.
 * 2. Identificar títulos por tamaño de letra relativo al cuerpo.
 * 3. Detectar ecuaciones, tablas y zonas de figuras/gráficas para recortarlas de la
 *    página renderizada en lugar de reconstruirlas mal como texto.
 * 4. Caer a modo página original si no puede ordenar la página con seguridad.
 */

const REGEX_MAT = /[=∑∫√∂∇±×÷≤≥≠≈∞∝∈∉⊂⊃∪∩→←↔αβγδεζηθικλμνξπρστυφχψωΓΔΘΛΞΠΣΦΨΩ^_{}\[\]]/g;
const REGEX_PIE_FIGURA = /^(fig\.?|figura|figure|gr[aá]fic[ao]|diagrama|tabla|table|cuadro)\s*\d+/i;

/**
 * Convierte elementos de getTextContent() en cajas normalizadas en coordenadas
 * de arriba hacia abajo (top = 0 arriba, bottom = altoPagina abajo).
 */
function normalizarItems(items, altoPagina) {
  const cajas = [];
  for (const it of items) {
    const texto = (it.str || '').replace(/\s+/g, ' ');
    if (!texto.trim()) continue;
    const t = it.transform; // [a, b, c, d, e, f]
    const tamano = Math.hypot(t[0], t[1]) || Math.hypot(t[2], t[3]) || 10;
    const x = t[4];
    const yBase = altoPagina - t[5];
    const ancho = Math.max(it.width || 0, tamano * 0.4 * texto.length);
    const alto = Math.max(it.height || tamano, tamano);
    cajas.push({
      texto,
      x0: x,
      x1: x + ancho,
      y0: yBase - alto,
      y1: yBase,
      yCentro: yBase - alto * 0.5,
      tamano
    });
  }
  return cajas;
}

/**
 * Estima el tamaño de letra dominante (cuerpo del texto).
 */
function estimarTamanoCuerpo(cajas) {
  const conteo = new Map();
  for (const c of cajas) {
    const redondo = Math.round(c.tamano * 2) / 2;
    conteo.set(redondo, (conteo.get(redondo) || 0) + c.texto.length);
  }
  let mejorTam = 10;
  let mejorPeso = -1;
  for (const [tam, peso] of conteo.entries()) {
    if (peso > mejorPeso) {
      mejorPeso = peso;
      mejorTam = tam;
    }
  }
  return mejorTam;
}

/**
 * Detecta si la página tiene una división clara en 2 columnas buscando un canal vertical
 * vacío cerca del centro (entre 38% y 62% del ancho).
 */
function detectarGutterDosColumnas(cajas, anchoPagina) {
  const inicioX = anchoPagina * 0.38;
  const finX = anchoPagina * 0.62;
  const pasos = 24;
  const paso = (finX - inicioX) / pasos;

  let mejorX = null;
  let menorCruces = Infinity;
  let totalIzq = 0;
  let totalDer = 0;

  for (let i = 0; i <= pasos; i++) {
    const xPrueba = inicioX + i * paso;
    let cruces = 0;
    let izq = 0;
    let der = 0;
    for (const c of cajas) {
      // Ignorar líneas muy anchas (títulos que cruzan ambas columnas)
      if (c.x1 - c.x0 > anchoPagina * 0.58) continue;
      if (c.x0 < xPrueba && c.x1 > xPrueba) cruces += 1;
      else if (c.x1 <= xPrueba) izq += 1;
      else der += 1;
    }
    if (cruces < menorCruces) {
      menorCruces = cruces;
      mejorX = xPrueba;
      totalIzq = izq;
      totalDer = der;
    }
  }

  const totalParcial = totalIzq + totalDer + menorCruces;
  if (
    totalParcial >= 14 &&
    totalIzq >= 5 &&
    totalDer >= 5 &&
    menorCruces / totalParcial < 0.08
  ) {
    return mejorX;
  }
  return null;
}

/**
 * Agrupa cajas de una misma columna en líneas horizontales ordenadas de arriba a abajo.
 */
function agruparEnLineas(cajas) {
  if (cajas.length === 0) return [];
  const ordenadas = [...cajas].sort((a, b) => a.yCentro - b.yCentro || a.x0 - b.x0);
  const lineas = [];

  for (const caja of ordenadas) {
    let agregada = false;
    for (let i = lineas.length - 1; i >= Math.max(0, lineas.length - 4); i--) {
      const lin = lineas[i];
      const tolY = Math.max(lin.tamano, caja.tamano) * 0.65;
      if (Math.abs(caja.yCentro - lin.yCentro) <= tolY) {
        lin.cajas.push(caja);
        lin.y0 = Math.min(lin.y0, caja.y0);
        lin.y1 = Math.max(lin.y1, caja.y1);
        lin.x0 = Math.min(lin.x0, caja.x0);
        lin.x1 = Math.max(lin.x1, caja.x1);
        lin.yCentro = (lin.y0 + lin.y1) / 2;
        lin.tamano = Math.max(lin.tamano, caja.tamano);
        agregada = true;
        break;
      }
    }
    if (!agregada) {
      lineas.push({
        cajas: [caja],
        x0: caja.x0,
        x1: caja.x1,
        y0: caja.y0,
        y1: caja.y1,
        yCentro: caja.yCentro,
        tamano: caja.tamano
      });
    }
  }

  for (const lin of lineas) {
    lin.cajas.sort((a, b) => a.x0 - b.x0);
    let texto = '';
    let huecosInternos = 0;
    for (let i = 0; i < lin.cajas.length; i++) {
      const actual = lin.cajas[i];
      if (i > 0) {
        const prev = lin.cajas[i - 1];
        const brecha = actual.x0 - prev.x1;
        if (brecha > lin.tamano * 1.8) huecosInternos += 1;
        if (brecha > lin.tamano * 0.18 && !texto.endsWith(' ') && !actual.texto.startsWith(' ')) {
          texto += ' ';
        }
      }
      texto += actual.texto;
    }
    lin.texto = texto.replace(/\s+/g, ' ').trim();
    lin.huecosInternos = huecosInternos;
  }

  return lineas.filter((l) => l.texto.length > 0).sort((a, b) => a.y0 - b.y0);
}

/**
 * Clasifica si una línea parece ser una ecuación o una fila de tabla.
 */
function clasificarLineaEspecial(linea) {
  const t = linea.texto;
  if (!t) return null;

  // Ecuación: alta proporción de símbolos matemáticos o ecuación numerada tipo "(3.14)"
  const matMatches = t.match(REGEX_MAT) || [];
  const sinEspacios = t.replace(/\s+/g, '');
  const densidadMat = sinEspacios.length > 0 ? matMatches.length / sinEspacios.length : 0;
  const pareceEcuacionNumerada = /\(\d+(\.\d+)?\)\s*$/.test(t) && matMatches.length >= 1;

  if (pareceEcuacionNumerada || (matMatches.length >= 3 && densidadMat >= 0.16)) {
    return 'ecuacion';
  }

  // Fila tabular: múltiples huecos grandes entre columnas cortas
  if (linea.huecosInternos >= 2 && linea.cajas.length >= 3) {
    return 'tabla';
  }

  return null;
}

/**
 * Convierte una lista ordenada de líneas (de una columna o banda completa)
 * en bloques semánticos: h2, h3, parrafo o recorte (ecuación / tabla / figura).
 */
function construirBloquesDeLineas(lineas, tamCuerpo, anchoPagina, altoPagina) {
  const bloques = [];
  let parrafoActual = null;
  let recorteActual = null;

  const cerrarParrafo = () => {
    if (parrafoActual) {
      bloques.push(parrafoActual);
      parrafoActual = null;
    }
  };
  const cerrarRecorte = () => {
    if (recorteActual) {
      bloques.push(recorteActual);
      recorteActual = null;
    }
  };

  for (let i = 0; i < lineas.length; i++) {
    const lin = lineas[i];
    const prev = i > 0 ? lineas[i - 1] : null;
    const brechaY = prev ? lin.y0 - prev.y1 : 0;

    // Detectar gran espacio vertical vacío entre líneas -> probable gráfica o diagrama vectorial
    if (prev && brechaY > altoPagina * 0.11 && brechaY < altoPagina * 0.72) {
      const siguienteEsPie = REGEX_PIE_FIGURA.test(lin.texto);
      if (siguienteEsPie || brechaY > altoPagina * 0.16) {
        cerrarParrafo();
        cerrarRecorte();
        bloques.push({
          tipo: 'recorte',
          etiqueta: siguienteEsPie ? 'Figura' : 'Gráfica o diagrama',
          caja: {
            x0: Math.max(0, Math.min(prev.x0, lin.x0) - 12),
            x1: Math.min(anchoPagina, Math.max(prev.x1, lin.x1) + 12),
            y0: Math.max(0, prev.y1 + 2),
            y1: Math.min(altoPagina, lin.y0 - 2)
          }
        });
      }
    }

    const especial = clasificarLineaEspecial(lin);
    if (especial) {
      cerrarParrafo();
      if (recorteActual && recorteActual.subtipo === especial && brechaY < tamCuerpo * 2.5) {
        recorteActual.caja.x0 = Math.min(recorteActual.caja.x0, lin.x0);
        recorteActual.caja.x1 = Math.max(recorteActual.caja.x1, lin.x1);
        recorteActual.caja.y1 = Math.max(recorteActual.caja.y1, lin.y1);
      } else {
        cerrarRecorte();
        recorteActual = {
          tipo: 'recorte',
          subtipo: especial,
          etiqueta: especial === 'ecuacion' ? 'Ecuación' : 'Tabla',
          caja: { x0: lin.x0, x1: lin.x1, y0: lin.y0, y1: lin.y1 }
        };
      }
      continue;
    }

    cerrarRecorte();

    // Títulos por tamaño de letra
    if (lin.tamano >= tamCuerpo * 1.3 && lin.texto.length < 180) {
      cerrarParrafo();
      bloques.push({ tipo: 'h2', texto: lin.texto });
      continue;
    }
    if (lin.tamano >= tamCuerpo * 1.14 && lin.texto.length < 160) {
      cerrarParrafo();
      bloques.push({ tipo: 'h3', texto: lin.texto });
      continue;
    }

    // Continuar o abrir párrafo
    const saltoParrafo = !parrafoActual || brechaY > tamCuerpo * 0.9;
    if (saltoParrafo) {
      cerrarParrafo();
      parrafoActual = { tipo: 'parrafo', texto: lin.texto };
    } else {
      // Unir palabra cortada con guion al final de línea
      if (parrafoActual.texto.endsWith('-') && /^[a-záéíóúñ]/.test(lin.texto)) {
        parrafoActual.texto = parrafoActual.texto.slice(0, -1) + lin.texto;
      } else {
        parrafoActual.texto += ' ' + lin.texto;
      }
    }
  }

  cerrarParrafo();
  cerrarRecorte();
  return bloques;
}

/**
 * Recorta regiones específicas desde una única renderización fuera de pantalla de la página.
 */
async function generarRecortesBlob(pagina, bloquesRecorte, anchoPagina, altoPagina) {
  if (bloquesRecorte.length === 0) return;

  const escala = Math.min(2, 1100 / Math.max(1, anchoPagina));
  const viewport = pagina.getViewport({ scale: escala });
  const canvasBase = document.createElement('canvas');
  canvasBase.width = Math.max(1, Math.floor(viewport.width));
  canvasBase.height = Math.max(1, Math.floor(viewport.height));
  const ctxBase = canvasBase.getContext('2d', { alpha: false });
  ctxBase.fillStyle = '#FFFFFF';
  ctxBase.fillRect(0, 0, canvasBase.width, canvasBase.height);

  await pagina.render({ canvasContext: ctxBase, viewport }).promise;

  const margen = 10;
  for (const bloque of bloquesRecorte) {
    const sx = Math.max(0, Math.floor((bloque.caja.x0 - margen) * escala));
    const sy = Math.max(0, Math.floor((bloque.caja.y0 - margen) * escala));
    const sw = Math.min(canvasBase.width - sx, Math.ceil((bloque.caja.x1 - bloque.caja.x0 + margen * 2) * escala));
    const sh = Math.min(canvasBase.height - sy, Math.ceil((bloque.caja.y1 - bloque.caja.y0 + margen * 2) * escala));

    if (sw < 24 || sh < 16) continue;

    const canvasRecorte = document.createElement('canvas');
    canvasRecorte.width = sw;
    canvasRecorte.height = sh;
    const ctxRec = canvasRecorte.getContext('2d', { alpha: false });
    ctxRec.drawImage(canvasBase, sx, sy, sw, sh, 0, 0, sw, sh);

    bloque.imagenBlob = await new Promise((res) => canvasRecorte.toBlob(res, 'image/jpeg', 0.88));
    canvasRecorte.width = 0;
    canvasRecorte.height = 0;
  }

  canvasBase.width = 0;
  canvasBase.height = 0;
}

/**
 * Analiza una página de PDF.js y devuelve sus bloques ordenados para modo lectura,
 * o `{ usarOriginal: true, motivo }` si la página no puede reorganizarse con seguridad.
 *
 * @param {any} pagina - PDFPageProxy de PDF.js
 * @returns {Promise<{ usarOriginal: boolean, motivo?: string, bloques?: Array<Object>, columnas?: number }>}
 */
export async function analizarPaginaParaLectura(pagina) {
  const viewport = pagina.getViewport({ scale: 1 });
  const ancho = viewport.width;
  const alto = viewport.height;

  const contenido = await pagina.getTextContent();
  const cajas = normalizarItems(contenido.items, alto);

  const totalChars = cajas.reduce((acc, c) => acc + c.texto.trim().length, 0);
  if (totalChars < 35) {
    return {
      usarOriginal: true,
      motivo: 'Página con poco texto o principalmente gráfica; se muestra en modo original.'
    };
  }

  const tamCuerpo = estimarTamanoCuerpo(cajas);
  const gutterX = detectarGutterDosColumnas(cajas, ancho);
  let bloquesFinales = [];

  if (!gutterX) {
    const lineas = agruparEnLineas(cajas);
    bloquesFinales = construirBloquesDeLineas(lineas, tamCuerpo, ancho, alto);
  } else {
    // Separar elementos que cruzan ambas columnas (títulos anchos, pies) de los de cada columna
    const anchos = [];
    const colIzq = [];
    const colDer = [];

    for (const c of cajas) {
      if (c.x0 < gutterX - 8 && c.x1 > gutterX + 8) {
        anchos.push(c);
      } else if ((c.x0 + c.x1) / 2 < gutterX) {
        colIzq.push(c);
      } else {
        colDer.push(c);
      }
    }

    // Dividir verticalmente por bandas entre los títulos/bloques que cruzan ambas columnas
    const lineasAnchas = agruparEnLineas(anchos);
    const cortesY = [0, ...lineasAnchas.map((l) => l.y0), alto];

    for (let b = 0; b < cortesY.length - 1; b++) {
      const yIni = cortesY[b];
      const yFin = cortesY[b + 1];

      // Primero, si hay una línea ancha en yIni (cuando b > 0), agregarla
      if (b > 0) {
        const linAncha = lineasAnchas[b - 1];
        bloquesFinales.push(...construirBloquesDeLineas([linAncha], tamCuerpo, ancho, alto));
      }

      const izqBanda = colIzq.filter((c) => c.yCentro >= yIni && c.yCentro < yFin);
      const derBanda = colDer.filter((c) => c.yCentro >= yIni && c.yCentro < yFin);

      if (izqBanda.length > 0) {
        bloquesFinales.push(
          ...construirBloquesDeLineas(agruparEnLineas(izqBanda), tamCuerpo, ancho, alto)
        );
      }
      if (derBanda.length > 0) {
        bloquesFinales.push(
          ...construirBloquesDeLineas(agruparEnLineas(derBanda), tamCuerpo, ancho, alto)
        );
      }
    }
  }

  // Verificar seguridad: si casi todo terminó siendo recortes/tablas complejas, caer a modo original
  const totalBloques = bloquesFinales.length;
  const bloquesRecorte = bloquesFinales.filter((b) => b.tipo === 'recorte');
  if (totalBloques === 0 || (totalBloques >= 3 && bloquesRecorte.length / totalBloques > 0.72)) {
    return {
      usarOriginal: true,
      motivo: 'Diseño complejo con tablas o fórmulas densas; se muestra en modo original.'
    };
  }

  await generarRecortesBlob(pagina, bloquesRecorte, ancho, alto);

  return {
    usarOriginal: false,
    columnas: gutterX ? 2 : 1,
    bloques: bloquesFinales.filter((b) => b.tipo !== 'recorte' || b.imagenBlob)
  };
}
