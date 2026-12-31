'use strict';
/*
 * 加固构建管线（第 2 + 4 步）
 *   app/index.html 保持人类可读的开发源码，__selftest.js 继续针对它跑。
 *   本脚本产出：
 *     app/__obf_preview.html          混淆但未加密，供浏览器端到端验证
 *     android/.../assets/app.bin      混淆 + AES-256-CBC 加密后的唯一页面载荷
 *     android/.../AssetCrypto.java    与本次加密配套的解密类（密钥由本脚本统一生成）
 *     android/.../assets/index.html   明文页面被删除
 *
 * 运行： cd android/.buildtools && node build-assets.js
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const vm = require('vm');
const { execFileSync } = require('child_process');
const { minify } = require('terser');
const JavaScriptObfuscator = require('javascript-obfuscator');

const ANDROID = path.resolve(__dirname, '..');
// 兼容两种工程布局：<project>/app/index.html 或 <project>/index.html（android 与 index.html 同级）
const APP = fs.existsSync(path.join(ANDROID, '..', 'app', 'index.html'))
  ? path.resolve(ANDROID, '..', 'app')
  : path.resolve(ANDROID, '..');
const ASSETS = path.join(ANDROID, 'app', 'src', 'main', 'assets');
const JAVA_DIR = path.join(ANDROID, 'app', 'src', 'main', 'java', 'com', 'boming', 'glasses');

const SRC = fs.readFileSync(path.join(APP, 'index.html'), 'utf8');
const SCRIPT_RE = /<script>([\s\S]*?)<\/script>/g;

/* ---- 固定种子派生密钥 + 每次构建随机第三分量 ----
 *   AES 密钥 = A ^ B ^ C。A/B 是固定种子（保留历史兼容），C 每次构建随机。
 *   三份分量只以常量数组形式写进 native 层（bmguard_pins.h -> libbmguard.so），
 *   classes.dex 里不再出现任何密钥字节。 */
const crypto2 = crypto;
function prngBytes(seed, n) {
  let x = seed >>> 0;
  const out = [];
  for (let i = 0; i < n; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    out.push((x >>> 16) & 0xff);
  }
  return out;
}
const KEY_A = prngBytes(0x5a17c0de, 32);
const KEY_B = prngBytes(0x424f4d31, 32);
const KEY_C = crypto2.randomBytes(32);            /* 随机第三分量，仅存在于 pins 头 */
const IV_BYTES = prngBytes(0x49565231, 16);
const IV = Buffer.from(IV_BYTES);
const KEY = Buffer.from(KEY_A.map((v, i) => v ^ KEY_B[i] ^ KEY_C[i]));
const MAGIC = Buffer.from('BMG1', 'ascii');

const CPP_DIR = path.join(ANDROID, 'app', 'src', 'main', 'cpp');

const javaBytes = (arr) => arr.map(b => `(byte)0x${b.toString(16).padStart(2, '0').toUpperCase()}`).join(', ');
const cBytes = (arr, per) => arr.map(b => `0x${b.toString(16).padStart(2, '0').toUpperCase()}`).join(', ');

/* ---- 签名证书指纹：从 keystore 现算，作为 native 白名单 ---- */
const KEYTOOL_CANDIDATES = [
  process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, 'bin', 'keytool.exe') : null,
  'C:/Program Files/Java/jdk-21.0.11/bin/keytool.exe',
  'C:/Program Files/Java/latest/bin/keytool.exe',
  'keytool'
].filter(Boolean);
function certSha256(keystoreFile, alias, storepass) {
  for (const kt of KEYTOOL_CANDIDATES) {
    try {
      const der = execFileSync(kt, [
        '-exportcert', '-keystore', keystoreFile, '-alias', alias,
        '-storepass', storepass
      ], { maxBuffer: 8 * 1024 * 1024 });
      if (der && der.length > 0) return crypto2.createHash('sha256').update(der).digest();
    } catch (e) { /* 换下一个候选 */ }
  }
  return null; /* 全部失败时跳过（如本机没有 debug.keystore） */
}
function loadKeystoreProps() {
  const f = path.join(ANDROID, 'keystore.properties');
  if (!fs.existsSync(f)) return null;
  const props = {};
  for (const line of fs.readFileSync(f, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^([A-Za-z0-9_.]+)=(.*)$/);
    if (m) props[m[1]] = m[2];
  }
  return props;
}
const ksProps = loadKeystoreProps();
const REL_CERT = ksProps
  ? certSha256(path.resolve(ANDROID, 'app', ksProps.storeFile), ksProps.keyAlias, ksProps.storePassword)
  : null;
const DBG_CERT = certSha256(
  path.join(process.env.USERPROFILE || process.env.HOME || '', '.android', 'debug.keystore'),
  'androiddebugkey', 'android');

/* ---- 薄 Java 壳：AES 与完整性校验全部在 libbmguard.so 里 ---- */
const ASSET_CRYPTO_JAVA = `package com.boming.glasses;

import java.nio.charset.StandardCharsets;

/**
 * 由 build-assets.js 生成，勿手工编辑。
 * AES 密钥、IV、app.bin 指纹、签名证书白名单全部在 native 层（libbmguard.so），
 * dex 里没有任何密钥常量；nDecode 校验失败（资产被换 / 重签名）时返回 null。
 */
final class AssetCrypto {
    static { System.loadLibrary("bmguard"); }

    private static native byte[] nDecode(byte[] blob, byte[] certSha);

    private AssetCrypto() {}

    /** 输入：BMG1 + 4 字节大端明文长度 + AES-256-CBC 密文。校验失败返回 null。 */
    static String decrypt(byte[] blob, byte[] certSha) {
        final byte[] plain = nDecode(blob, certSha);
        return plain == null ? null : new String(plain, StandardCharsets.UTF_8);
    }
}
`;

/* ---- native pins 头：密钥分量 + 完整性锚点，构建期注入 ---- */
function pinsHeader(binSha, certShas) {
  const certs = certShas.map(sha => `    { ${cBytes(sha)} }`).join(',\n');
  return `/* 由 build-assets.js 生成，勿手工编辑。与 assets/app.bin 一一配套。 */
#pragma once
#include <stdint.h>

/* AES 密钥分量：KEY = KG_A ^ KG_B ^ KG_C（仅在 native 内部拼装） */
static const uint8_t KG_A[32] = { ${cBytes(KEY_A)} };
static const uint8_t KG_B[32] = { ${cBytes(KEY_B)} };
static const uint8_t KG_C[32] = { ${cBytes(KEY_C)} };
static const uint8_t GIV[16]  = { ${cBytes(IV_BYTES)} };

/* app.bin 整体 SHA-256（防资产替换） */
static const uint8_t BIN_SHA[32] = { ${cBytes(binSha)} };

/* 允许的 APK 签名证书 DER SHA-256 白名单（防重打包换签名） */
#define CERT_SHA_COUNT ${certShas.length}
static const uint8_t CERT_SHA[CERT_SHA_COUNT][32] = {
${certs}
};
`;
}

(async () => {
  /* 1. 合并两个内联 script（都是同步脚本，顺序保持） */
  const blocks = [...SRC.matchAll(SCRIPT_RE)].map(m => m[1]);
  if (blocks.length < 1) throw new Error('index.html 里没有找到内联 script');
  const merged = blocks.join('\n;\n');

  /* 2. terser：去注释、压缩、局部变量改名 */
  const min = await minify(merged, {
    compress: { passes: 2, drop_console: false, drop_debugger: true, unsafe: false },
    mangle: true,
    format: { comments: false, ascii_only: false },
    ecma: 2020
  });
  if (!min.code) throw new Error('terser 未产出代码');

  /* 3. javascript-obfuscator：字符串数组 + base64 编码 + 控制流平坦化 */
  const obfVer = require('javascript-obfuscator/package.json').version;
  const major = parseInt(obfVer.split('.')[0], 10);
  const opts = {
    compact: true,
    controlFlowFlattening: true,
    controlFlowFlatteningThreshold: 0.25,
    deadCodeInjection: false,
    debugProtection: false,
    disableConsoleOutput: false,
    identifierNamesGenerator: 'hexadecimal',
    log: false,
    renameGlobals: false,
    selfDefending: false,
    splitStrings: false,
    stringArray: true,
    stringArrayCallsTransform: false,
    stringArrayEncoding: ['base64'],
    stringArrayIndexShift: true,
    stringArrayThreshold: 0.6,
    stringArrayWrappersCount: 1,
    stringArrayWrappersType: 'variable',
    transformObjectKeys: false,
    unicodeEscapeSequence: false
  };
  if (major >= 5) Object.assign(opts, { stringArrayRotate: true, stringArrayShuffle: true });
  else Object.assign(opts, { rotateStringArray: true, shuffleStringArray: true });

  const obfuscated = JavaScriptObfuscator.obfuscate(min.code, opts).getObfuscatedCode();

  /* 3.5 混淆会把模板里的 data-act 字面量抽进 stringArray，
     staticActScan() 依赖 f.toString() 扫描，会失真（只报手动补齐的 12 个）。
     构建期从明文源码提取完整动作集，追加一段补丁覆盖它（同一 script 作用域内）。 */
  const ACT_RE = /data-act=\\?["']([A-Za-z][A-Za-z0-9]*)/g;
  const ACT_EXTRA = ['go', 'toast', 'sheet', 'closeSheet', 'cell', 'rxkey', 'kb',
    'lockKey', 'pickBt', 'pickWifi', 'pickPrinter', 'pickTicket'];
  const ACT_KEYS = [...new Set(
    [...merged.matchAll(ACT_RE)].map(m => m[1]).concat(ACT_EXTRA)
  )].sort();
  const patch = '\n;(function(){var K=' + JSON.stringify(ACT_KEYS) + ';'
    + 'var miss=K.filter(function(k){return !HANDLERS[k];}).sort();'
    + 'staticActScan=function(){return {total:K.length,missing:miss};};'
    + 'console.log("[博明一眼镜] 动作静态自检（加固构建）：",staticActScan());})();';
  const scriptContent = obfuscated + patch;
  new vm.Script(scriptContent);   // 语法自检

  /* 4. 重组 HTML：只保留一个混淆后的 script */
  let first = true;
  const outHtml = SRC.replace(SCRIPT_RE, () => {
    if (first) { first = false; return '<script>' + scriptContent + '</script>'; }
    return '';
  });

  /* 5. 产物：预览页（未加密）、加密载荷、native pins 头、薄 Java 壳 */
  fs.writeFileSync(path.join(APP, '__obf_preview.html'), outHtml, 'utf8');

  const plain = Buffer.from(outHtml, 'utf8');
  const cipher = crypto.createCipheriv('aes-256-cbc', KEY, IV);
  const enc = Buffer.concat([cipher.update(plain), cipher.final()]);
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(plain.length, 0);
  const blob = Buffer.concat([MAGIC, lenBuf, enc]);
  fs.writeFileSync(path.join(ASSETS, 'app.bin'), blob);
  fs.writeFileSync(path.join(JAVA_DIR, 'AssetCrypto.java'), ASSET_CRYPTO_JAVA, 'utf8');

  /* 5.5 native pins：app.bin 整体 SHA-256 + 签名证书白名单注入 libbmguard */
  const binSha = crypto.createHash('sha256').update(blob).digest();
  const certShas = [];
  if (REL_CERT) certShas.push(REL_CERT);
  if (DBG_CERT) certShas.push(DBG_CERT);
  if (certShas.length === 0) throw new Error('release 与 debug 证书指纹都算不出来，拒绝生成无完整性锚点的 pins');
  if (!fs.existsSync(path.join(CPP_DIR, 'bmguard.cpp'))) {
    throw new Error('缺 cpp/bmguard.cpp：native 守卫库源码不在位');
  }
  fs.writeFileSync(path.join(CPP_DIR, 'bmguard_pins.h'), pinsHeader(binSha, certShas), 'utf8');

  /* 6. 明文页面必须从 assets 移除 */
  const plainIndex = path.join(ASSETS, 'index.html');
  if (fs.existsSync(plainIndex)) fs.unlinkSync(plainIndex);

  /* 7. 自检：Node 侧解密回原文 */
  const check = Buffer.from(blob);
  const d = crypto.createDecipheriv('aes-256-cbc', KEY, IV);
  const back = Buffer.concat([d.update(check.subarray(8)), d.final()]);
  if (!back.equals(plain)) throw new Error('加密/解密回环校验失败');

  console.log(JSON.stringify({
    obfuscator: obfVer,
    sourceBytes: Buffer.byteLength(SRC, 'utf8'),
    jsBytesMerged: Buffer.byteLength(merged, 'utf8'),
    jsBytesTerser: Buffer.byteLength(min.code, 'utf8'),
    jsBytesObfuscated: Buffer.byteLength(scriptContent, 'utf8'),
    actKeys: ACT_KEYS.length,
    htmlBytesEncrypted: plain.length,
    appBinBytes: blob.length,
    appBinSha256: binSha.toString('hex'),
    certWhitelist: certShas.map(s => s.toString('hex')),
    loopbackOk: true,
    nativePins: path.join(CPP_DIR, 'bmguard_pins.h'),
    assetsIndexHtmlRemoved: !fs.existsSync(plainIndex)
  }, null, 2));
})().catch(e => { console.error('BUILD_ASSETS_FAILED:', e.stack || e); process.exit(1); });
