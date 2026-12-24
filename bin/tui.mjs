import readline from "node:readline";

const COLOR = !process.env.NO_COLOR && process.stdout.isTTY;

const ansi = (code) => (str) => (COLOR ? `\x1b[${code}m${str}\x1b[0m` : String(str));

export const c = {
  bold: ansi("1"),
  dim: ansi("2"),
  white: ansi("97"),
  gray: ansi("90"),
  blue: ansi("94"),
  cyan: ansi("96"),
  green: ansi("92"),
  yellow: ansi("93"),
  red: ansi("91"),
  bgBlue: ansi("44;97"),
  bgSlate: ansi("100;97"),
};

const BAR = c.gray("│");

export function intro(title, version = "") {
  const tag = version ? ` ${c.dim(version)}` : "";
  console.log("");
  console.log(`${c.gray("┌")}  ${c.bold(c.white(title))}${tag}`);
  console.log(BAR);
}

export function outro(message) {
  console.log(`${c.gray("└")}  ${message}`);
  console.log("");
}

export function step(title, detail = "") {
  console.log(`${c.green("◇")}  ${c.white(title)}`);
  if (detail) console.log(`${BAR}  ${c.gray(detail)}`);
  console.log(BAR);
}

export function info(title, detail = "") {
  console.log(`${c.blue("◆")}  ${c.white(title)}`);
  if (detail) console.log(`${BAR}  ${c.gray(detail)}`);
  console.log(BAR);
}

export function warn(title, detail = "") {
  console.log(`${c.yellow("▲")}  ${c.yellow(title)}`);
  if (detail) console.log(`${BAR}  ${c.gray(detail)}`);
  console.log(BAR);
}

export function fail(title, detail = "") {
  console.log(`${c.red("✕")}  ${c.red(title)}`);
  if (detail) console.log(`${BAR}  ${c.gray(detail)}`);
  console.log(BAR);
}

function stripAnsi(s) {
  return String(s).replace(/\x1b\[[0-9;]*m/g, "");
}

export function note(title, lines = []) {
  const cleanTitle = stripAnsi(title);
  const maxContent = Math.max(
    cleanTitle.length + 2,
    ...lines.map((l) => stripAnsi(l).length),
    44
  );
  const width = Math.min(maxContent + 4, 86);
  const topPad = Math.max(1, width - cleanTitle.length - 3);

  console.log(`${c.gray("├")}  ${c.gray("╭─")} ${c.bold(c.white(title))} ${c.gray("─".repeat(topPad) + "╮")}`);
  console.log(`${BAR}  ${c.gray("│")}${" ".repeat(width)}${c.gray("│")}`);
  for (const line of lines) {
    const visible = stripAnsi(line).length;
    const pad = Math.max(0, width - visible - 4);
    console.log(`${BAR}  ${c.gray("│")}  ${line}${" ".repeat(pad)}  ${c.gray("│")}`);
  }
  console.log(`${BAR}  ${c.gray("│")}${" ".repeat(width)}${c.gray("│")}`);
  console.log(`${BAR}  ${c.gray("╰" + "─".repeat(width) + "╯")}`);
}

export function selectPrompt(question, options, defaultIndex = 0) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    return Promise.resolve(options[defaultIndex].value);
  }

  return new Promise((resolve, reject) => {
    let idx = defaultIndex;
    let renderedLines = 0;

    readline.emitKeypressEvents(process.stdin);
    const prevRaw = process.stdin.isRaw;
    process.stdin.setRawMode(true);
    process.stdin.resume();

    const render = (done = false) => {
      if (renderedLines > 0) {
        process.stdout.write(`\x1b[${renderedLines}A\x1b[0J`);
      }
      const out = [];
      if (done) {
        out.push(`${c.green("◇")}  ${c.white(question)}`);
        out.push(`${BAR}  ${c.cyan(options[idx].label)}`);
        out.push(BAR);
      } else {
        out.push(`${c.blue("◆")}  ${c.bold(c.white(question))}`);
        for (let i = 0; i < options.length; i++) {
          const active = i === idx;
          const bullet = active ? c.blue("●") : c.gray("○");
          const label = active ? c.bold(c.white(options[i].label)) : c.gray(options[i].label);
          const hint = options[i].hint ? ` ${c.dim(options[i].hint)}` : "";
          out.push(`${BAR}  ${bullet} ${label}${active ? hint : ""}`);
        }
        out.push(`${BAR}  ${c.dim("↑↓ mover · Enter confirmar · Ctrl+C cancelar")}`);
      }
      process.stdout.write(out.join("\n") + "\n");
      renderedLines = out.length;
    };

    const cleanup = () => {
      process.stdin.off("keypress", onKey);
      if (process.stdin.isTTY) process.stdin.setRawMode(Boolean(prevRaw));
      process.stdin.pause();
    };

    const onKey = (_str, key) => {
      if (!key) return;
      if (key.ctrl && key.name === "c") {
        cleanup();
        process.stdout.write("\n");
        reject(new Error("Instalación cancelada por el usuario."));
        return;
      }
      if (key.name === "up" || key.name === "k") {
        idx = (idx - 1 + options.length) % options.length;
        render(false);
      } else if (key.name === "down" || key.name === "j") {
        idx = (idx + 1) % options.length;
        render(false);
      } else if (key.name === "return" || key.name === "enter") {
        render(true);
        cleanup();
        resolve(options[idx].value);
      }
    };

    process.stdin.on("keypress", onKey);
    render(false);
  });
}
