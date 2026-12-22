#!/usr/bin/env node
/**
 * 生成 ADMIN_PW_HASH（与 apps/api/src/lib/password.ts 的 pbkdf2 格式一致）
 *
 * 用法：
 *   node scripts/hash-password.mjs 'your-strong-password' [--iterations 100000]
 *   # 或交互输入（TTY 下隐藏回显；也支持标准输入管道）
 *   node scripts/hash-password.mjs
 *
 * 输出形如：pbkdf2$100000$<salt>$<hash>
 * 把该值配置为 Cloudflare Worker 的 Secret `ADMIN_PW_HASH`。
 */

import { stdin as input, stderr } from 'node:process';

const MAX_ITERATIONS = 100_000;
const MIN_ITERATIONS = 10_000;

function parseIterationsArg() {
  const idx = process.argv.indexOf('--iterations');
  if (idx < 0) return MAX_ITERATIONS;
  const raw = Number(process.argv[idx + 1]);
  if (!Number.isInteger(raw) || raw < MIN_ITERATIONS || raw > MAX_ITERATIONS) {
    console.error(
      `错误：--iterations 必须在 ${MIN_ITERATIONS}..${MAX_ITERATIONS} 之间（Cloudflare workerd PBKDF2 平台上限为 100,000 次）。`,
    );
    process.exit(1);
  }
  return raw;
}

const ITERATIONS = parseIterationsArg();

function toB64Url(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: ITERATIONS, hash: 'SHA-256' },
    key,
    256,
  );
  return `pbkdf2$${ITERATIONS}$${toB64Url(salt)}$${toB64Url(new Uint8Array(bits))}`;
}

function readSecretFromTty() {
  return new Promise((resolve, reject) => {
    stderr.write('输入管理员口令（不回显）：');
    const wasRaw = input.isRaw;
    input.setRawMode(true);
    input.resume();
    input.setEncoding('utf8');
    let value = '';
    const cleanup = () => {
      input.off('data', onData);
      input.setRawMode(Boolean(wasRaw));
      input.pause();
    };
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\u0003') {
          stderr.write('\n');
          cleanup();
          reject(new Error('已取消输入'));
          return;
        }
        if (ch === '\r' || ch === '\n') {
          stderr.write('\n');
          cleanup();
          resolve(value);
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          value = value.slice(0, -1);
          continue;
        }
        value += ch;
      }
    };
    input.on('data', onData);
  });
}

async function readPassword() {
  const args = [];
  for (let i = 2; i < process.argv.length; i += 1) {
    if (process.argv[i] === '--iterations') {
      i += 1;
      continue;
    }
    args.push(process.argv[i]);
  }
  const cliPassword = args[0];
  if (cliPassword) return cliPassword;
  if (input.isTTY) {
    return readSecretFromTty();
  }
  const chunks = [];
  for await (const chunk of input) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8').replace(/\r?\n.*$/s, '');
}

const password = await readPassword();
if (!password || password.trim().length < 8) {
  console.error('口令不能为空，且建议至少 8 位。');
  process.exit(1);
}
console.log(await hashPassword(password));
