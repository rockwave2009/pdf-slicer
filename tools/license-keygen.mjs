#!/usr/bin/env node
/*
 * 生成 Pro 授权码用的 ECDSA P-256 密钥对。
 *
 *   node tools/license-keygen.mjs            # 首次生成
 *   node tools/license-keygen.mjs --force    # 重新生成（已发出的授权码会全部失效）
 *
 * 私钥写到 .license-keys/private-key.jwk.json（已加入 .gitignore，务必自行备份，不要提交、不要外泄）；
 * 公钥写到 .license-keys/public-key.jwk.json，并打印出来，用于替换 public/pro.js 里的 LICENSE_PUBLIC_KEY。
 */
import { webcrypto } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const KEY_DIR = path.join(ROOT, '.license-keys');
const PRIVATE_PATH = path.join(KEY_DIR, 'private-key.jwk.json');
const PUBLIC_PATH = path.join(KEY_DIR, 'public-key.jwk.json');
const force = process.argv.includes('--force');

if (fs.existsSync(PRIVATE_PATH) && !force) {
  console.error('已存在 .license-keys/private-key.jwk.json。');
  console.error('更换密钥会让已发出的授权码全部失效；确实要重新生成请加 --force（旧密钥请先备份）。');
  process.exit(1);
}

const { publicKey, privateKey } = await webcrypto.subtle.generateKey(
  { name: 'ECDSA', namedCurve: 'P-256' },
  true,
  ['sign', 'verify'],
);
const publicJwk = await webcrypto.subtle.exportKey('jwk', publicKey);
const privateJwk = await webcrypto.subtle.exportKey('jwk', privateKey);
const pub = { kty: publicJwk.kty, crv: publicJwk.crv, x: publicJwk.x, y: publicJwk.y };

fs.mkdirSync(KEY_DIR, { recursive: true, mode: 0o700 });
fs.writeFileSync(PRIVATE_PATH, JSON.stringify(privateJwk, null, 2), { mode: 0o600 });
fs.writeFileSync(PUBLIC_PATH, JSON.stringify(pub, null, 2));

console.log(`✓ 已生成密钥对：${path.relative(ROOT, PRIVATE_PATH)}（私钥，切勿提交或外泄）`);
console.log('公钥（替换 public/pro.js 的 LICENSE_PUBLIC_KEY）：');
console.log(JSON.stringify(pub, null, 2));
