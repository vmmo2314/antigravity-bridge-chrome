#!/usr/bin/env node
import {
  getDoctorStatus,
  performInstall,
  performRotateToken,
  performUninstall,
} from "./core.mjs";
import { startWebWizard } from "./setup-ui.mjs";
import * as tui from "./tui.mjs";

const VERSION = "v1.0.0";

function parseArgs(argv) {
  const args = argv.slice(2);
  const cmd = args.find((a) => !a.startsWith("-")) || "help";
  const flags = {};
  for (const a of args) {
    if (!a.startsWith("-")) continue;
    if (a === "-y" || a === "--yes") flags.yes = true;
    else if (a === "--cli") flags.cli = true;
    else if (a === "--web" || a === "--ui") flags.web = true;
    else if (a === "--no-open") flags.noOpen = true;
    else if (a === "--rotate-token") flags.rotateToken = true;
    else if (a.startsWith("--permissions=")) flags.permissions = a.split("=")[1];
    else if (a.startsWith("--port=")) flags.port = Number(a.split("=")[1]);
  }
  return { cmd, flags };
}

async function runCliInstall(flags) {
  tui.intro("Antigravity Bridge Chrome", VERSION);

  let permMode = flags.permissions;
  if (!permMode) {
    if (flags.yes || !process.stdin.isTTY) {
      permMode = "safe";
    } else {
      permMode = await tui.selectPrompt(
        "¿Cómo quieres manejar los permisos en Antigravity?",
        [
          {
            value: "safe",
            label: "Seguro — aprobar navegación y pedir permiso solo para chrome_eval",
            hint: "(Recomendado)",
          },
          {
            value: "all",
            label: "Fluido — aprobar todas las herramientas de agy-chrome sin avisos",
          },
          {
            value: "ask",
            label: "Manual — preguntar siempre (retira permisos previos de agy-chrome)",
          },
        ],
        0
      );
    }
  }

  const res = performInstall({
    permissions: permMode,
    port: flags.port,
    rotateToken: Boolean(flags.rotateToken),
  });

  tui.step("Servidor y extensión instalados", res.installRoot);
  tui.step("Token local único generado", `${res.host}:${res.port} (${res.tokenFingerprint})`);
  tui.step("Plugin de Antigravity registrado (MCP + Skill)", res.pluginDir);

  if (res.permissions.changed) {
    const detail = res.permissions.backup
      ? `${res.agyConfigJson} (respaldo creado)`
      : res.agyConfigJson;
    tui.step(`Permisos aplicados (${res.permissions.mode})`, detail);
  } else {
    tui.step("Permisos sin modificar", "Antigravity confirmará cada acción manualmente");
  }

  tui.note("Siguiente paso: cargar la extensión en Chrome", [
    `1. Abre ${tui.c.cyan("chrome://extensions")} y activa ${tui.c.bold("Modo de desarrollador")}`,
    `2. Clic en ${tui.c.bold("Cargar sin empaquetar")} y elige esta carpeta:`,
    `   ${tui.c.cyan(res.extensionDir)}`,
    `3. Reinicia Antigravity — el icono cambiará a ${tui.c.green("ON")}`,
  ]);

  tui.outro(`Listo. Ejecuta ${tui.c.cyan("node bin/cli.mjs doctor")} para verificar el estado.`);
}

async function runWebWizard(flags) {
  tui.intro("Antigravity Bridge Chrome", VERSION);
  const wizard = await startWebWizard({
    openBrowser: !flags.noOpen,
    onReady: ({ url }) => {
      tui.step("Asistente web iniciado en el navegador", url);
      tui.note("Controles", [
        `Usa la interfaz web para instalar y detectar tu extensión en vivo.`,
        `Pulsa ${tui.c.bold("Cerrar asistente")} en la página o ${tui.c.bold("Ctrl+C")} aquí para salir.`,
        `Modo terminal: ${tui.c.cyan("node bin/cli.mjs install --cli")}`,
      ]);
    },
  });
  await wizard.done;
  tui.outro("Asistente cerrado.");
}

async function cmdInstall(flags) {
  const forceCli = Boolean(flags.cli || flags.yes || flags.permissions || !process.stdin.isTTY);
  if (!forceCli) {
    await runWebWizard(flags);
    return;
  }
  await runCliInstall(flags);
}

async function cmdDoctor() {
  tui.intro("Antigravity Bridge Chrome — Diagnóstico", VERSION);
  const s = await getDoctorStatus();

  tui.step(`Node.js ${s.nodeVersion}`, `Plataforma: ${s.platform}`);

  if (s.installed) {
    tui.step("Runtime instalado", s.paths.installRoot);
  } else {
    tui.warn("Runtime no instalado", "Ejecuta: node bin/cli.mjs install");
  }

  if (s.installed) {
    if (s.tokenSynced) {
      tui.step("Token sincronizado", `${s.host}:${s.port} (${s.tokenFingerprint})`);
    } else {
      tui.fail("Token desincronizado", "Ejecuta: node bin/cli.mjs rotate-token");
    }
  }

  if (s.pluginInstalled) {
    tui.step("Plugin de Antigravity (MCP + Skill)", s.paths.pluginDir);
  } else {
    tui.warn("Plugin no encontrado", "Ejecuta: node bin/cli.mjs install");
  }

  const permDesc = {
    safe: "safe — auto-aprobado excepto chrome_eval",
    all: "all — todo mcp(agy-chrome/*) auto-aprobado",
    ask: "ask — confirmación manual en cada llamada",
  }[s.permissionMode] || s.permissionMode;
  tui.step("Permisos en Antigravity", permDesc);

  if (s.bridgeUp) {
    const profText = s.profiles.length
      ? s.profiles.map((p) => (p.name ? `${p.name} (${p.id})` : p.id)).join(", ")
      : "ningún perfil de Chrome conectado aún";
    tui.step(`Puente WebSocket activo en ${s.host}:${s.port}`, `Perfiles: ${profText}`);
  } else {
    tui.info("Puente WebSocket en espera", "Se inicia automáticamente al abrir Antigravity");
  }

  tui.outro(`Panel visual disponible con ${tui.c.cyan("node bin/cli.mjs ui")}`);
}

function cmdRotateToken() {
  tui.intro("Antigravity Bridge Chrome — Rotar token", VERSION);
  const res = performRotateToken();
  tui.step("Nuevo token generado y sincronizado", `${res.host}:${res.port} (${res.tokenFingerprint})`);
  tui.outro("Recarga la extensión en chrome://extensions y reinicia Antigravity.");
}

function cmdUninstall() {
  tui.intro("Antigravity Bridge Chrome — Desinstalar", VERSION);
  const res = performUninstall();
  if (res.plugin) tui.step("Plugin eliminado", res.paths.agyPluginDir);
  if (res.permissions) tui.step("Reglas de permisos limpiadas", res.paths.agyConfigJson);
  if (res.runtime) tui.step("Archivos locales eliminados", res.paths.installRoot);
  for (const w of res.warnings || []) {
    tui.warn("Carpeta bloqueada por proceso abierto", w);
  }
  if (!res.plugin && !res.permissions && !res.runtime) {
    tui.info("No se encontró una instalación activa");
  }
  tui.outro("Si ya no la necesitas, quita también la extensión en chrome://extensions.");
}

function cmdHelp() {
  tui.intro("Antigravity Bridge Chrome", VERSION);
  tui.note("Comandos disponibles", [
    `${tui.c.cyan("install")}           Abre el asistente web de instalación (por defecto)`,
    `${tui.c.cyan("install --cli")}     Instalador interactivo en terminal con flechas ↑↓`,
    `${tui.c.cyan("install --yes")}     Instalación no interactiva (--permissions=safe|all|ask)`,
    `${tui.c.cyan("ui")}                Abre el panel web de configuración y diagnóstico`,
    `${tui.c.cyan("doctor")}            Verifica instalación, token, plugin y perfiles`,
    `${tui.c.cyan("rotate-token")}      Regenera el token secreto local`,
    `${tui.c.cyan("uninstall")}         Elimina plugin, permisos y archivos locales`,
  ]);
  tui.outro(`Ejemplo: ${tui.c.cyan("node bin/cli.mjs install")}`);
}

async function main() {
  const { cmd, flags } = parseArgs(process.argv);
  if (cmd === "install") await cmdInstall(flags);
  else if (cmd === "ui") await runWebWizard(flags);
  else if (cmd === "doctor") await cmdDoctor();
  else if (cmd === "rotate-token") cmdRotateToken();
  else if (cmd === "uninstall") cmdUninstall();
  else cmdHelp();
}

main().catch((err) => {
  tui.fail("Error", err?.message || String(err));
  process.exit(1);
});
