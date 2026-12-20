// Small local HTTP server that replaces the old API route.
// Serves code snippets and opens files in your editor. Dev only, bound to 127.0.0.1,
// and every request needs a secret token so other websites can't read your files.
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFileSync, spawn } = require("node:child_process");

const CONTEXT = 12;
const OVERLAY = path.join(__dirname, "overlay.js");
const VSCODE_WIN = new Set(["code.exe", "code - insiders.exe", "vscodium.exe"]);
const VSCODE_LINUX = new Set(["code", "code-insiders", "codium"]);

function isVSCodeRunning() {
  try {
    if (process.platform === "win32") {
      const out = execFileSync("tasklist", ["/NH", "/FO", "CSV"], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 5000,
      });
      return out.split(/\r?\n/).some((line) => {
        const m = line.match(/^"([^"]+)"/);
        return Boolean(m && VSCODE_WIN.has(m[1].toLowerCase()));
      });
    }
    const out = execFileSync("ps", ["x", "-o", "comm="], {
      encoding: "utf8",
      timeout: 5000,
    });
    return out.split(/\r?\n/).some((line) => {
      const comm = line.trim();
      if (!comm) return false;
      if (process.platform === "darwin") {
        return /\/(Visual Studio Code( - Insiders)?|VSCodium)\.app\/Contents\/MacOS\//i.test(comm);
      }
      return VSCODE_LINUX.has(path.posix.basename(comm).toLowerCase());
    });
  } catch {
    return false;
  }
}

function findInPath(names) {
  const dirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const full = path.join(dir, name);
      if (fs.existsSync(full)) return full;
    }
  }
  return null;
}

function findAntigravity() {
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    const cmd = findInPath(["antigravity-ide.cmd", "antigravity.cmd"]);
    const installDirs = [
      cmd && path.dirname(path.dirname(cmd)),
      path.join(localAppData, "Programs", "Antigravity IDE"),
      path.join(localAppData, "Programs", "Antigravity"),
    ].filter(Boolean);

    for (const dir of installDirs) {
      const cli = path.join(dir, "resources", "app", "out", "cli.js");
      const exe = ["Antigravity IDE.exe", "Antigravity.exe"]
        .map((n) => path.join(dir, n))
        .find((p) => fs.existsSync(p));
      if (exe && fs.existsSync(cli)) {
        return {
          cmd: exe,
          prefixArgs: [cli],
          env: { ...process.env, VSCODE_DEV: "", ELECTRON_RUN_AS_NODE: "1" },
        };
      }
    }
    return null;
  }

  const bin = findInPath(["antigravity-ide", "antigravity"]);
  if (bin) return { cmd: bin, prefixArgs: [], env: process.env };

  if (process.platform === "darwin") {
    const appBins = [
      "/Applications/Antigravity IDE.app/Contents/Resources/app/bin/antigravity-ide",
      "/Applications/Antigravity IDE.app/Contents/Resources/app/bin/antigravity",
      "/Applications/Antigravity.app/Contents/Resources/app/bin/antigravity",
    ];
    for (const appBin of appBins) {
      if (fs.existsSync(appBin)) return { cmd: appBin, prefixArgs: [], env: process.env };
    }
  }
  return null;
}

function openInAntigravity(target) {
  const ide = findAntigravity();
  if (!ide) return false;
  const child = spawn(ide.cmd, [...ide.prefixArgs, "-g", target], {
    env: ide.env,
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.on("error", () => {});
  child.unref();
  return true;
}

function machineSecret() {
  const file = path.join(os.homedir(), ".next-click-inspector-secret");
  try {
    return fs.readFileSync(file, "utf8").trim();
  } catch {
    const secret = crypto.randomBytes(32).toString("hex");
    try {
      fs.writeFileSync(file, secret, { mode: 0o600 });
    } catch {
      /* read-only home: fall back to a per-run secret */
    }
    return secret;
  }
}

/** Stable per project, so cached builds keep working across restarts. */
function identity(root, preferredPort) {
  const token = crypto.createHmac("sha256", machineSecret()).update(root).digest("hex").slice(0, 32);
  const hash = crypto.createHash("sha1").update(root).digest().readUInt32BE(0);
  const port = preferredPort || 20000 + (hash % 20000);
  return { token, port };
}

function resolveSafe(root, file) {
  const abs = path.resolve(root, String(file || ""));
  if (!abs.startsWith(root + path.sep)) return null;
  if (abs.includes(`${path.sep}node_modules${path.sep}`)) return null;
  return abs;
}

function send(res, status, body) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(body));
}

function start(root, preferredPort) {
  const key = "__nextClickInspector:" + root;
  if (globalThis[key]) return globalThis[key];

  const { token, port } = identity(root, preferredPort);
  const info = { port, token, endpoint: `http://127.0.0.1:${port}` };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, info.endpoint);
    if (url.searchParams.get("token") !== token) return send(res, 403, { error: "Forbidden" });

    if (req.method === "GET" && url.pathname === "/snippet") {
      const abs = resolveSafe(root, url.searchParams.get("file"));
      if (!abs) return send(res, 403, { error: "Path outside project" });
      const line = Math.max(1, Number(url.searchParams.get("line")) || 1);
      fs.readFile(abs, "utf8", (err, src) => {
        if (err) return send(res, 404, { error: "File not found" });
        const lines = src.split(/\r?\n/);
        const startLine = Math.max(1, line - CONTEXT);
        const end = Math.min(lines.length, line + CONTEXT);
        send(res, 200, { absPath: abs, start: startLine, lines: lines.slice(startLine - 1, end) });
      });
      return;
    }

    // The overlay is served as an external script (not inlined into the layout)
    // because React 19 warns about inline <script> tags rendered by components.
    if (req.method === "GET" && url.pathname === "/overlay.js") {
      fs.readFile(OVERLAY, "utf8", (err, src) => {
        if (err) return send(res, 500, { error: "Overlay missing" });
        res.writeHead(200, {
          "Content-Type": "application/javascript; charset=utf-8",
          "Access-Control-Allow-Origin": "*",
          "Cache-Control": "no-store",
        });
        res.end(`window.__DEV_INSPECTOR__=${JSON.stringify({ endpoint: info.endpoint, token })};\n${src}`);
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/open") {
      const abs = resolveSafe(root, url.searchParams.get("file"));
      if (!abs) return send(res, 403, { error: "Path outside project" });
      const line = Number(url.searchParams.get("line")) || 1;
      const col = Number(url.searchParams.get("col")) || 1;
      const target = `${abs}:${line}:${col}`;
      if (!process.env.LAUNCH_EDITOR && !isVSCodeRunning() && openInAntigravity(target)) {
        return send(res, 200, { ok: true });
      }
      let error = null;
      require("launch-editor")(target, process.env.LAUNCH_EDITOR, (_f, msg) => {
        error = msg || "Could not open editor";
      });
      return error ? send(res, 500, { error }) : send(res, 200, { ok: true });
    }

    send(res, 404, { error: "Not found" });
  });

  server.on("error", (err) => {
    if (err.code === "EADDRINUSE") {
      console.warn(
        `[next-click-inspector] Port ${port} is busy. Set another one: withInspector(config, { port: 12345 })`
      );
    } else console.warn("[next-click-inspector]", err.message);
  });
  server.listen(port, "127.0.0.1");
  server.unref(); // never keeps the process alive on its own

  globalThis[key] = info;
  return info;
}

module.exports = { start, identity };
