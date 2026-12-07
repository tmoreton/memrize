import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const derive = promisify(scrypt);
const parameters = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const dummy = `${randomBytes(16).toString('hex')}:${randomBytes(64).toString('hex')}`;
const cookieName = 'memory_session';
export const SESSION_SECONDS = 12 * 60 * 60;
export const INVITE_MS = 24 * 60 * 60 * 1000;
export const GRANT_MS = 30 * 24 * 60 * 60 * 1000;

export function token() {
  return randomBytes(32).toString('base64url');
}

export function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

export async function hashPassword(value) {
  const salt = randomBytes(16).toString('hex');
  const hash = await derive(value, salt, 64, parameters);
  return `${salt}:${hash.toString('hex')}`;
}

export async function verifyPassword(value, encoded) {
  const [salt, hex] = (encoded ?? dummy).split(':');
  const actual = await derive(value, salt, 64, parameters);
  return timingSafeEqual(actual, Buffer.from(hex, 'hex')) && Boolean(encoded);
}

export function browserToken(request) {
  const cookie = request.headers.cookie?.split(/;\s*/).find(part => part.startsWith(`${cookieName}=`));
  const value = cookie?.slice(cookieName.length + 1);
  return value && /^[\w-]{43}$/.test(value) ? value : undefined;
}

export function agentToken(request) {
  return /^Bearer (mem_[\w-]{43})$/i.exec(request.headers.authorization ?? '')?.[1];
}

export function sessionCookie(value, seconds = SESSION_SECONDS) {
  return `${cookieName}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${seconds}`;
}
