# Antigravity Bridge Chrome

Puente local entre Google Antigravity y Google Chrome mediante una extensión Manifest V3 y un servidor MCP sin dependencias externas. Permite que el agente opere sobre pestañas y sesiones existentes del navegador, usando el Chrome DevTools Protocol (`chrome.debugger`) para entrada real y un lector de DOM compacto para reducir el consumo de tokens.

## Arquitectura

El proyecto consta de tres componentes:

- **Extensión de Chrome (MV3):** se ejecuta en el navegador del usuario, gestiona pestañas mediante `chrome.tabs`, envía eventos de ratón, teclado, desplazamiento y capturas por `chrome.debugger` (CDP), y dibuja un indicador visual con botón de detención en la pestaña controlada.
- **Puente WebSocket local (`127.0.0.1`):** coordina conexiones concurrentes entre múltiples perfiles de Chrome y múltiples sesiones de Antigravity mediante elección de líder.
- **Servidor MCP por `stdio` y plugin de Antigravity:** expone 7 herramientas y una skill (`agy-chrome`) que indica al modelo cómo consultar y operar la página con el menor contexto posible.

### Herramientas MCP

| Herramienta | Función |
| --- | --- |
| `chrome_tabs` | Lista, selecciona, abre, cierra o suelta pestañas en los perfiles conectados. |
| `chrome_navigate` | Navega a una URL o ejecuta atrás, adelante y recarga. |
| `chrome_read` | Extrae elementos interactivos visibles con referencias cortas (`r1`, `r2`…), texto plano o el elemento enfocado. Acepta filtro `query` y selector CSS. |
| `chrome_act` | Ejecuta clics, escritura, teclas, desplazamiento, selección de `<select>` o esperas sobre una referencia o coordenadas. |
| `chrome_eval` | Evalúa una expresión JavaScript en el contexto de la pestaña activa. |
| `chrome_screenshot` | Captura una imagen JPEG escalada bajo demanda. Con `savePath` la guarda en disco y responde solo texto. |
| `chrome_logs` | Devuelve los últimos errores de consola y fallos de red registrados en la pestaña. |

## Requisitos

- Node.js 20 o superior
- Google Chrome (Windows, macOS o Linux)
- Google Antigravity

## Instalación

### 1. Instalar el servidor y el plugin

```bash
git clone https://github.com/vmmo2314/antigravity-bridge-chrome.git
cd antigravity-bridge-chrome
node bin/cli.mjs install
```

El comando `install` abre por defecto un asistente web local en `127.0.0.1` desde el que se selecciona la política de permisos, se copia o abre la carpeta de la extensión y se verifica en vivo cuando Chrome establece conexión. También dispone de un modo interactivo en terminal (`--cli`) con navegación por teclado.

Durante la instalación se copian el servidor y la extensión en `~/.agy-chrome-bridge/`, se genera un token local aleatorio y se registra el plugin (servidor MCP y skill) en `~/.gemini/config/plugins/agy-chrome/`. Antes de actualizar `~/.gemini/config/config.json`, se crea una copia de respaldo.

Políticas de permisos disponibles:

1. **Seguro:** aprueba navegación, lectura y clics; solicita confirmación solo para `chrome_eval`.
2. **Fluido:** aprueba todas las herramientas de `agy-chrome` (`mcp(agy-chrome_agy-chrome/*)`, el nombre con el que Antigravity registra el servidor del plugin).
3. **Manual:** confirma cada llamada manualmente y retira de `config.json` las reglas de `agy-chrome` que existan.

### 2. Cargar la extensión en Chrome

1. Abrir `chrome://extensions` en Google Chrome.
2. Activar el **Modo de desarrollador**.
3. Seleccionar **Cargar sin empaquetar** y elegir el directorio generado por el instalador:
   - Windows: `%USERPROFILE%\.agy-chrome-bridge\extension`
   - macOS / Linux: `~/.agy-chrome-bridge/extension`
4. Si se utilizan varios perfiles de Chrome (por ejemplo, personal y trabajo), cargar la misma carpeta en cada perfil. Desde el popup de la extensión se puede asignar un nombre identificador a cada perfil.
5. Reiniciar Antigravity o iniciar una sesión nueva. Cuando el puente se conecte, el icono de la extensión mostrará el indicador `ON`.

## Comandos del CLI

```bash
node bin/cli.mjs install        # Abre el asistente web de instalación (por defecto)
node bin/cli.mjs install --cli  # Instalador interactivo en terminal (flechas ↑↓ + Enter)
node bin/cli.mjs ui             # Abre el panel web de configuración y diagnóstico
node bin/cli.mjs doctor         # Verifica instalación, token, plugin, permisos y perfiles conectados
node bin/cli.mjs rotate-token   # Genera un nuevo token local y actualiza el servidor y la extensión
node bin/cli.mjs uninstall      # Elimina el plugin, los archivos locales y las reglas de permisos
```

Para uso no interactivo:

```bash
node bin/cli.mjs install --yes --permissions=safe   # Valores: safe | all | ask
```

## Skills que usan este puente

- [`skill-odoo-manual`](https://github.com/vmmo-2314/skill-odoo-manual): genera manuales paso a paso de procesos en Odoo, con capturas numeradas y en HTML listo para PDF. Se instala por separado y usa este puente para recorrer Odoo y tomar las capturas.

## Seguridad

- El servidor WebSocket escucha únicamente en `127.0.0.1`.
- Cada conexión requiere el token generado localmente (verificado en tiempo constante) y la cabecera `Origin: chrome-extension://` para conexiones de extensión, evitando acceso desde páginas web.
- El repositorio no incluye secretos; `config.json` y `extension/config.js` están excluidos en `.gitignore`.
- El control de cualquier pestaña se puede revocar desde el botón **Stop** en la propia página o desde el popup de la extensión.

## Pruebas

```bash
npm test
```

## Licencia

[GPL-3.0](./LICENSE)
