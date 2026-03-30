import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { repoRoot } from "./paths.js";

export type HardwareChoice = "gpu" | "cpu";

export type RunResult = {
  exitCode: number;
  stderr: string;
};

function defaultVenvPython(root: string): string {
  if (process.platform === "win32") {
    return path.join(root, ".venv", "Scripts", "python.exe");
  }
  return path.join(root, ".venv", "bin", "python");
}

function toolScriptPath(root: string): string {
  return path.join(root, "tools", "extract_pages_zip.py");
}

function buildPythonEnv(opts: { hardware: HardwareChoice }): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PYTHONIOENCODING: "utf-8",
  };

  // Hardware acceleration knobs (primarily for PaddleOCR).
  env.PADDLEOCR_USE_GPU = opts.hardware === "gpu" ? "1" : "0";
  // MKLDNN/oneDNN is a CPU optimization and is known to be unstable on some
  // Windows builds. Never enable it implicitly, and ensure it's off on GPU.
  if (opts.hardware === "gpu") {
    env.PADDLEOCR_ENABLE_MKLDNN = "0";
  } else if (env.PADDLEOCR_ENABLE_MKLDNN == null) {
    env.PADDLEOCR_ENABLE_MKLDNN = "0";
  }
  if (env.PADDLEOCR_PRECISION == null) {
    env.PADDLEOCR_PRECISION = opts.hardware === "gpu" ? "fp16" : "fp32";
  }

  if (opts.hardware === "gpu") {
    // RTX 3050 (4GB) friendly defaults.
    env.PADDLEOCR_GPU_MEM_MB = env.PADDLEOCR_GPU_MEM_MB || "2000";
    env.PADDLEOCR_REC_BATCH_NUM = env.PADDLEOCR_REC_BATCH_NUM || "10";
  }

  // Generic info (best-effort; Python can ignore it).
  env.OCR_HARDWARE = opts.hardware;

  return env;
}

export async function runPythonExtractTool(args: {
  pdfPath: string;
  outZipPath: string;
  sort: boolean;
  keepHyphens: boolean;
  requestId: string;
  textEngine: string | null;
  hardware: HardwareChoice;
  pagesSpec?: string | null;
}): Promise<RunResult> {
  // eslint-disable-next-line no-console
  console.log("EXTRACT START");

  const root = repoRoot();
  const pythonExe = process.env.PYTHON_EXECUTABLE || defaultVenvPython(root);
  const script = toolScriptPath(root);

  if (!fs.existsSync(pythonExe)) {
    return {
      exitCode: 127,
      stderr: `Python executable not found: ${pythonExe}. Run backend \"npm run dev\" once to auto-create .venv, or set PYTHON_EXECUTABLE.`,
    };
  }

  if (!fs.existsSync(script)) {
    return {
      exitCode: 127,
      stderr: `Tool script not found: ${script}`,
    };
  }

  const argv: string[] = [
    "-u",
    script,
    "--pdf",
    args.pdfPath,
    "--out_zip",
    args.outZipPath,
    "--request_id",
    args.requestId,
  ];

  if (args.sort) argv.push("--sort");
  if (args.keepHyphens) argv.push("--keep_hyphens");
  if (args.textEngine) argv.push("--text_engine", args.textEngine);
  if (args.pagesSpec) argv.push("--pages", args.pagesSpec);

  return await new Promise<RunResult>((resolve) => {
    const child = spawn(pythonExe, argv, {
      cwd: root,
      env: buildPythonEnv({
        hardware: args.hardware,
      }),
      stdio: ["ignore", "ignore", "pipe"],
    });

    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });

    child.on("error", (err) => {
      resolve({ exitCode: 1, stderr: String(err) });
    });

    child.on("close", (code) => {
      const exitCode = code ?? 1;
      let finalExit = exitCode;
      let finalErr = stderr.trim();

      if (exitCode === 0) {
        try {
          if (!fs.existsSync(args.outZipPath)) {
            finalExit = 1;
            finalErr = `Output ZIP not created: ${args.outZipPath}`;
          } else {
            const st = fs.statSync(args.outZipPath);
            if (!st.isFile() || st.size <= 0) {
              finalExit = 1;
              finalErr = `Output ZIP is empty: ${args.outZipPath}`;
            }
          }
        } catch (e) {
          finalExit = 1;
          finalErr = `Failed to validate output ZIP: ${String(e)}`;
        }
      }

      // eslint-disable-next-line no-console
      console.log("EXTRACT DONE");

      resolve({ exitCode: finalExit, stderr: finalErr });
    });
  });
}
