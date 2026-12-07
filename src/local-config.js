import { resolve } from 'node:path';

export const LOCAL_HOST = '127.0.0.1';
export const DEFAULT_PORT = 4317;

export function localPort() {
  const port = Number(process.env.PORT ?? DEFAULT_PORT);
  return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : null;
}

export function databasePath() {
  return resolve(process.env.MEMORY_DB || '.data/memory.sqlite');
}
