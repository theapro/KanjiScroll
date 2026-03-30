import "dotenv/config";

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import mysql from "mysql2/promise";

import { getDbConfig } from "./pool.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function backendRoot(): string {
  // backend/src/db or backend/dist/db -> backend
  return path.resolve(__dirname, "..", "..");
}

async function main(): Promise<void> {
  const cfg = getDbConfig();
  const sqlPath = path.join(backendRoot(), "sql", "schema.sql");
  const sql = await fs.readFile(sqlPath, "utf8");

  const resolved = (() => {
    if (cfg.url) {
      const u = new URL(cfg.url);
      const database = u.pathname.replace(/^\//, "");
      return {
        host: u.hostname,
        port: u.port ? Number(u.port) : 3306,
        user: u.username ? decodeURIComponent(u.username) : "root",
        password: u.password ? decodeURIComponent(u.password) : "",
        database: database || "kanjiscroll",
      };
    }
    return {
      host: cfg.host ?? "127.0.0.1",
      port: cfg.port ?? 3306,
      user: cfg.user ?? "root",
      password: cfg.password ?? "",
      database: cfg.database ?? "kanjiscroll",
    };
  })();

  const pool = mysql.createPool({
    host: resolved.host,
    port: resolved.port,
    user: resolved.user,
    password: resolved.password,
    database: resolved.database,
    connectionLimit: 1,
    multipleStatements: true,
    charset: "utf8mb4",
  });

  try {
    await pool.query(sql);
    // eslint-disable-next-line no-console
    console.log(`[db:migrate] Applied schema from ${sqlPath}`);
  } finally {
    await pool.end();
  }
}

await main();
