import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function projectRoot() {
  return path.resolve(__dirname, "..", "..");
}

function defaultVenvPython() {
  const root = projectRoot();
  if (process.platform === "win32") {
    return path.join(root, ".venv", "Scripts", "python.exe");
  }
  return path.join(root, ".venv", "bin", "python");
}

function run(cmd, args, cwd) {
  const result = spawnSync(cmd, args, {
    cwd,
    stdio: "inherit",
    shell: false,
  });
  return result.status ?? 1;
}

function tryCreateVenv(root) {
  if (process.platform === "win32") {
    // Prefer the Python launcher if available.
    const statusPy = run("py", ["-3", "-m", "venv", ".venv"], root);
    if (statusPy === 0) return 0;
    return run("python", ["-m", "venv", ".venv"], root);
  }

  const statusPython3 = run("python3", ["-m", "venv", ".venv"], root);
  if (statusPython3 === 0) return 0;
  return run("python", ["-m", "venv", ".venv"], root);
}

function checkImport(pythonExe, moduleName, root) {
  const result = spawnSync(pythonExe, ["-c", `import ${moduleName}`], {
    cwd: root,
    stdio: "ignore",
    shell: false,
  });
  return (result.status ?? 1) === 0;
}

const root = projectRoot();
const pythonExe = process.env.PYTHON_EXECUTABLE || defaultVenvPython();
const requirementsPath = path.join(root, "requirements.txt");

if (!fs.existsSync(pythonExe)) {
  console.log("[ensure-python] Creating root .venv …");
  const status = tryCreateVenv(root);
  if (status !== 0) {
    console.error(
      "[ensure-python] Failed to create .venv. Please install Python 3.10+ and try again.",
    );
    process.exit(status);
  }
}

// Install requirements if any required deps are missing.
const requiredModules = [
  "pypdfium2",
  "pydantic_settings",
  "pdfplumber",
  "fitz",
  "pytesseract",
  "PIL",
];

const missing = requiredModules.filter((m) => !checkImport(pythonExe, m, root));

if (missing.length > 0) {
  console.log("[ensure-python] Installing Python tool dependencies …");
  console.log(`[ensure-python] Missing: ${missing.join(", ")}`);
  const status = run(
    pythonExe,
    ["-m", "pip", "install", "-r", requirementsPath],
    root,
  );
  if (status !== 0) process.exit(status);
}
