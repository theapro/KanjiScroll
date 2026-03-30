import mysql from "mysql2/promise";

export type DbPool = mysql.Pool;
export type DbConnection = mysql.PoolConnection;

let pool: DbPool | null = null;

function env(name: string): string | null {
  const v = process.env[name];
  if (typeof v !== "string") return null;
  const trimmed = v.trim();
  return trimmed ? trimmed : null;
}

function toInt(value: string | null, fallback: number): number {
  if (!value) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.floor(n);
}

export type DbConfig = {
  url?: string;
  host?: string;
  port?: number;
  user?: string;
  password?: string;
  database?: string;
  connectionLimit?: number;
};

function parseMysqlUrl(url: string): Omit<DbConfig, "url"> {
  const u = new URL(url);
  const database = u.pathname.replace(/^\//, "");
  return {
    host: u.hostname,
    port: u.port ? toInt(u.port, 3306) : 3306,
    user: u.username ? decodeURIComponent(u.username) : "root",
    password: u.password ? decodeURIComponent(u.password) : "",
    database: database || "kanjiscroll",
  };
}

export function getDbConfig(): DbConfig {
  const url = env("MYSQL_URL") || env("DATABASE_URL");
  if (url) {
    return {
      url,
      connectionLimit: toInt(env("MYSQL_POOL_LIMIT"), 10),
    };
  }

  return {
    host: env("MYSQL_HOST") ?? "127.0.0.1",
    port: toInt(env("MYSQL_PORT"), 3306),
    user: env("MYSQL_USER") ?? "root",
    password: env("MYSQL_PASSWORD") ?? "",
    database: env("MYSQL_DATABASE") ?? "kanjiscroll",
    connectionLimit: toInt(env("MYSQL_POOL_LIMIT"), 10),
  };
}

export function getPool(): DbPool {
  if (pool) return pool;
  const cfg = getDbConfig();

  const finalCfg = cfg.url ? { ...cfg, ...parseMysqlUrl(cfg.url) } : cfg;

  pool = mysql.createPool({
    host: finalCfg.host,
    port: finalCfg.port,
    user: finalCfg.user,
    password: finalCfg.password,
    database: finalCfg.database,
    connectionLimit: finalCfg.connectionLimit,
    charset: "utf8mb4",
    supportBigNumbers: true,
    bigNumberStrings: true,
    namedPlaceholders: true,
  });

  return pool;
}

export async function withConnection<T>(
  fn: (conn: DbConnection) => Promise<T>,
): Promise<T> {
  const p = getPool();
  const conn = await p.getConnection();
  try {
    return await fn(conn);
  } finally {
    conn.release();
  }
}

export async function withTransaction<T>(
  fn: (conn: DbConnection) => Promise<T>,
): Promise<T> {
  return await withConnection(async (conn) => {
    await conn.beginTransaction();
    try {
      const result = await fn(conn);
      await conn.commit();
      return result;
    } catch (e) {
      try {
        await conn.rollback();
      } catch {
        // ignore rollback errors
      }
      throw e;
    }
  });
}
