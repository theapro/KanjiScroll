import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function backendRoot(): string {
  // backend/src/services or backend/dist/services -> backend
  return path.resolve(__dirname, "..", "..");
}

export function repoRoot(): string {
  return path.resolve(backendRoot(), "..");
}

export function storageRoot(): string {
  const explicit = process.env.STORAGE_DIR?.trim();
  if (explicit) return explicit;
  return path.join(repoRoot(), "storage");
}

export function uploadsDir(): string {
  return path.join(storageRoot(), "uploads");
}

export function extractedDir(): string {
  return path.join(storageRoot(), "extracted");
}
