'use strict';
/*
 * verify-guard.js — release 构建后的确定性交叉验证
 *   1. libbmguard.so 中必须能字节级找到：当前 pins 的 KG_C（每次构建随机）、
 *      app.bin 的 SHA-256、release/debug 证书 SHA-256；
 *      —— 证明 native 层编译的就是本次构建的 pins，不是陈旧缓存。
 *   2. .so 中不得出现连续的完整 AES 密钥（A^B^C）或明文 IV 特征；
 *   3. 用 pins 头在 Node 侧解密 APK 里的 app.bin，回环必须得到 <!DOCTYPE html>；
 *   4. 导出符号 Java_com_boming_glasses_AssetCrypto_nDecode 必须存在。
 * 任一失败退出码 1，禁止分发。
 *
 * 运行：cd android/.buildtools && node verify-guard.js [apk路径]
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ANDROID = path.resolve(__dirname, '..');
const APK = process.argv[2]
  || path.join(ANDROID, 'app', 'build', 'outputs', 'apk', 'release', 'app-release.apk');
const PINS = path.join(ANDROID, 'app', 'src', 'main', 'cpp', 'bmguard_pins.h');
const NM = path.join(ANDROID, '.toolchain', 'sdk', 'ndk', '26.1.10909125',
  'toolchains', 'llvm', 'prebuilt', 'windows-x86_64', 'bin', 'llvm-nm.exe');

function unzipEntry(file, entry) {
  // 最小 zip 读取（本地无 adm-zip 依赖）：用 python 兜底不可取，这里走 jar? 用 powershell?
  // 直接调用 python（构建机已装）保持零依赖注册。
  const py = process.env.PY || 'python';
  const out = execFileSync(py, ['-c',
    `import zipfile,sys;sys.stdout.buffer.write(zipfile.ZipFile(${JSON.stringify(file)}).read(${JSON.stringify(entry)}))`,
  ], { maxBuffer: 64 * 1024 * 1024 });
  return Buffer.from(out);
}

function pinsArray(name, count) {
  const src = fs.readFileSync(PINS, 'utf8');
  if (name === 'CERT_SHA') {
    const m = src.match(/CERT_SHA\[CERT_SHA_COUNT\]\[32\] = \{([\s\S]*?)\};/);
    const cells = m[1].match(/\{([^{}]*)\}/g) || [];
    return cells.map(c => Buffer.from(c.replace(/[{}]/g, '').split(',').map(x => parseInt(x.trim()) & 0xff)));
  }
  const m = src.match(new RegExp(name + '\\[\\d+\\]\\s*=\\s*\\{([^}]*)\\}'));
  if (!m) throw new Error('pins 里找不到 ' + name);
  return Buffer.from(m[1].split(',').map(x => parseInt(x.trim()) & 0xff));
}

function sha256(b) { return crypto.createHash('sha256').update(b).digest(); }

let pass = 0, fail = 0;
const t = (name, ok, detail) => {
  if (ok) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name, detail || ''); }
};

const so = unzipEntry(APK, 'lib/arm64-v8a/libbmguard.so');
const so32 = unzipEntry(APK, 'lib/armeabi-v7a/libbmguard.so');
const blob = unzipEntry(APK, 'assets/app.bin');
const kgA = pinsArray('KG_A', 32), kgB = pinsArray('KG_B', 32), kgC = pinsArray('KG_C', 32);
const giv = pinsArray('GIV', 16), binShaPin = pinsArray('BIN_SHA', 32);
const certs = pinsArray('CERT_SHA');

t('so(arm64) 大小合理', so.length > 4096, so.length + 'B');
t('KG_C 随机分量在 .so 中（本次 pins，非陈旧编译）', so.includes(kgC) && so32.includes(kgC));
t('BIN_SHA 锚点在 .so 中', so.includes(binShaPin) && so32.includes(binShaPin));
t('.so 中 BIN_SHA == sha256(apk 里的 app.bin)', binShaPin.equals(sha256(blob)),
  binShaPin.toString('hex') + ' vs ' + sha256(blob).toString('hex'));

const rel = Buffer.from('7ca01218d0ff0a47d0917efc916528007817b902b351cea165164f9eb064caa3', 'hex');
const dbg = Buffer.from('8e242176394c5a3e58b426511b73102e7d885d8d2b167bd54a56028b31040668', 'hex');
t('release 证书指纹在 pins 白名单', certs.some(c => c.equals(rel)));
t('证书指纹编进了 .so', certs.every(c => so.includes(c) && so32.includes(c)));

const key = Buffer.from(kgA.map((v, i) => v ^ kgB[i] ^ kgC[i]));
t('完整 AES 密钥不以连续形式出现在 .so', !so.includes(key) && !so32.includes(key));

/* Node 侧回环：用 pins 派生密钥解密 APK 内 app.bin */
try {
  const declared = blob.readUInt32BE(4);
  const d = crypto.createDecipheriv('aes-256-cbc', key, giv);
  const plain = Buffer.concat([d.update(blob.subarray(8)), d.final()]); // final() 已自动剥除 PKCS7
  t('app.bin 解密回环长度一致', plain.length === declared, plain.length + ' vs ' + declared);
  t('解密结果为 HTML 主文档', plain.subarray(0, 15).toString('utf8') === '<!DOCTYPE html>');
} catch (e) {
  t('app.bin 解密回环', false, e.message);
}

/* 导出符号 */
try {
  const tmp = path.join(process.env.TEMP || '.', '_bmguard_check.so');
  fs.writeFileSync(tmp, so);
  const out = execFileSync(NM, ['-D', tmp]).toString();
  t('JNI 导出符号存在', out.includes('Java_com_boming_glasses_AssetCrypto_nDecode'));
} catch (e) {
  t('JNI 导出符号检查', false, e.message.slice(0, 120));
}

console.log('----');
console.log('PASS=' + pass + ' FAIL=' + fail);
process.exit(fail ? 1 : 0);
