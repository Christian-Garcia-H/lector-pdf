# Folio Técnico — Biblioteca de estudio en PDF

Aplicación web progresiva (PWA) diseñada para leer y estudiar libros técnicos de ingeniería en PDF desde el teléfono, sin framework y sin paso de compilación.

## Privacidad y almacenamiento
- **Todos tus datos permanecen únicamente en tu dispositivo:** los PDF, portadas, progreso, resaltados, notas, marcadores, tarjetas, formulario y sesiones se guardan en el `IndexedDB` de tu navegador.
- **Asistente de IA opcional:** la clave de API de Google Gemini se almacena exclusivamente en el `localStorage` de tu teléfono y nunca se incluye en el código, registros ni copias de seguridad.
- Este repositorio solo sirve los archivos estáticos de la aplicación.

## Publicación en GitHub Pages
1. Sube el contenido de esta carpeta a tu repositorio de GitHub.
2. En el repositorio, entra en **Settings → Pages**.
3. En **Build and deployment**, selecciona **Deploy from a branch**, elige la rama `main` y la carpeta `/ (root)`, y guarda.
4. Abre la URL HTTPS generada desde Chrome en tu teléfono Android y selecciona **Instalar aplicación**.

## Licencia
**Todos los derechos reservados (solo uso).**  
El uso de esta aplicación está permitido únicamente para lectura y estudio personal. **No está permitido modificar, copiar ni redistribuir** el código ni la aplicación sin permiso expreso por escrito. Consulta el archivo [LICENSE](./LICENSE).
