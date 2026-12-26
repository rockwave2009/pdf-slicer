#!/usr/bin/env node
/*
 * 用本机私钥签发 Pro 授权码。
 *
 *   node tools/issue-license.mjs "购买人姓名或邮箱"
 *   node tools/issue-license.mjs "示例用户" --days 365   # 可选：带有效期（默认永久）
 *
 * 私钥默认读取 .license-keys/private-key.jwk.json，也可用环境变量 PDF_SLICER_LICENSE_KEY 指定路径。
 * 标准输出只有一行授权码（PSPRO1.<payload>.<signature>），说明信息打在标准错误。
 */
import { webcrypto } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PRIVATE_PATH = process.env.PDF_SLICER_LICENSE_KEY || path.join(ROOT, '.license-keys', 'private-key.jwk.json');
const PREFIX = 'PSPRO1';

function usage() {
  console.error('用法：node tools/issue-license.mjs "购买人姓名或邮箱" [--days 365]');
  process.exit(1);
}

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) usage();

let name = '';
let days = null;
for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  if (arg === '--days') {
    const value = Number(args[i + 1]);
    if (!Number.isFinite(value) || value <= 0) {
      console.error('--days 需要一个大于 0 的天数。');
      process.exit(1);
    }
    days = value;
    i += 1;
  } else if (!arg.startsWith('--') && !name) {
    name = arg;
  }
}
name = String(name || '').replace(/\s+/g, ' ').trim().slice(0, 80);
if (!name) usage();

if (!fs.existsSync(PRIVATE_PATH)) {
  console.error(`找不到私钥：${PRIVATE_PATH}`);
  console.error('请先运行 node tools/license-keygen.mjs，或把备份的私钥放回这个位置。');
  process.exit(1);
}

const payload = {
  v: 1,
  tier: 'pro',
  sub: name,
  issued: new Date().toISOString().slice(0, 10),
};
if (days) payload.exp = Math.floor(Date.now() / 1000) + Math.round(days * 86400);

const payloadBytes = new TextEncoder().encode(JSON.stringify(payload));
const payloadPart = Buffer.from(payloadBytes).toString('base64url');

let privateJwk;
try {
  privateJwk = JSON.parse(fs.readFileSync(PRIVATE_PATH, 'utf8'));
} catch {
  console.error(`私钥文件无法解析：${PRIVATE_PATH}`);
  process.exit(1);
}

const key = await webcrypto.subtle.importKey(
  'jwk',
  privateJwk,
  { name: 'ECDSA', namedCurve: 'P-256' },
  false,
  ['sign'],
);
const signature = await webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, payloadBytes);
const code = `${PREFIX}.${payloadPart}.${Buffer.from(signature).toString('base64url')}`;

console.error(`已为「${payload.sub}」签发 Pro 授权码（${days ? `有效期 ${days} 天` : '永久有效'}）：`);
console.log(code);
