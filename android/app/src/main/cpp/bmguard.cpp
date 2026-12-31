/*
 * libbmguard.so — 资产解密与完整性守卫（native 层）
 *
 * 设计目标：
 *   1. AES 密钥、IV 只存在于本 .so 内（拆成三分量异或，静态反汇编看不到完整密钥），
 *      classes.dex 里不再有任何密钥常量。
 *   2. 解密前先做完整性校验：
 *      a) app.bin 整体 SHA-256 必须等于构建期钉死的 BIN_SHA（防资产被替换）；
 *      b) 调用方传入的 APK 签名证书 DER SHA-256 必须命中 CERT_SHA 白名单
 *         （防第三方重打包：换 keystore 签出来的包直接拒绝解密）。
 *   3. 任一校验失败返回 NULL，密钥不离开 native 层。
 *
 * 常量（密钥分量、BIN_SHA、CERT_SHA）由 build-assets.js 生成到 bmguard_pins.h，
 * 勿手工编辑；每次构建重新生成，与 assets/app.bin 一一配套。
 *
 * AES / SHA-256 均为本文件内自实现，不依赖 libc++/BoringSSL：
 * S 盒在运行时由 GF(2^8) 逆元 + 仿射变换生成，二进制里没有可特征识别的常量表。
 */
#include <jni.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include "bmguard_pins.h"

#define LOG_TAG "bmguard"
#include <android/log.h>
#define GUARD_LOGW(...) __android_log_print(ANDROID_LOG_WARN, LOG_TAG, __VA_ARGS__)

namespace {

/* ---------------- GF(2^8)，多项式 x^8+x^4+x^3+x+1 (0x11B) ---------------- */

inline uint8_t gmul(uint8_t a, uint8_t b) {
    uint8_t p = 0;
    while (b) {
        if (b & 1) p ^= a;
        const uint8_t hi = (uint8_t)(a & 0x80);
        a = (uint8_t)(a << 1);
        if (hi) a ^= 0x1B;
        b >>= 1;
    }
    return p;
}

inline uint8_t ginv(uint8_t a) {
    if (a == 0) return 0;
    uint8_t r = 1, base = a;
    int e = 254; /* a^254 == a^-1 */
    while (e) {
        if (e & 1) r = gmul(r, base);
        base = gmul(base, base);
        e >>= 1;
    }
    return r;
}

inline uint8_t rotl8(uint8_t x, int n) {
    return (uint8_t)((x << n) | (x >> (8 - n)));
}

/* ---------------- 运行期生成的 AES 表 ---------------- */

struct AesTables {
    uint8_t sbox[256];
    uint8_t invsbox[256];
    uint8_t rcon[11];
};
AesTables g_tab;
bool g_tab_ready = false;

void initTables() {
    if (g_tab_ready) return;
    for (int i = 0; i < 256; i++) {
        const uint8_t b = ginv((uint8_t)i);
        g_tab.sbox[i] = (uint8_t)(b ^ rotl8(b, 1) ^ rotl8(b, 2) ^ rotl8(b, 3) ^ rotl8(b, 4) ^ 0x63);
    }
    for (int i = 0; i < 256; i++) g_tab.invsbox[g_tab.sbox[i]] = (uint8_t)i;
    uint8_t rc = 1;
    for (int i = 1; i <= 10; i++) {
        g_tab.rcon[i] = rc;
        rc = gmul(rc, 2);
    }
    g_tab_ready = true;
}

/* ---------------- AES-256 解密（FIPS-197 InvCipher） ---------------- */

const int kNr = 14; /* 256-bit key -> 14 rounds */
const int kNk = 8;
const int kNb = 4;
uint32_t g_rk[kNb * (kNr + 1)]; /* 60 words，用完即擦 */

inline uint32_t subWord(uint32_t w) {
    return ((uint32_t)g_tab.sbox[(w >> 24) & 0xff] << 24)
         | ((uint32_t)g_tab.sbox[(w >> 16) & 0xff] << 16)
         | ((uint32_t)g_tab.sbox[(w >> 8) & 0xff] << 8)
         | (uint32_t)g_tab.sbox[w & 0xff];
}

void expandKey(const uint8_t key[32]) {
    for (int i = 0; i < kNk; i++) {
        g_rk[i] = ((uint32_t)key[4 * i] << 24) | ((uint32_t)key[4 * i + 1] << 16)
                | ((uint32_t)key[4 * i + 2] << 8) | (uint32_t)key[4 * i + 3];
    }
    for (int i = kNk; i < kNb * (kNr + 1); i++) {
        uint32_t t = g_rk[i - 1];
        if (i % kNk == 0) {
            const uint32_t r = (t << 8) | (t >> 24); /* RotWord */
            t = subWord(r) ^ ((uint32_t)g_tab.rcon[i / kNk] << 24);
        } else if (i % kNk == 4) {
            t = subWord(t);
        }
        g_rk[i] = g_rk[i - kNk] ^ t;
    }
}

inline void addRoundKey(uint8_t st[16], int round) {
    for (int c = 0; c < 4; c++) {
        const uint32_t w = g_rk[round * 4 + c];
        st[4 * c + 0] ^= (uint8_t)(w >> 24);
        st[4 * c + 1] ^= (uint8_t)(w >> 16);
        st[4 * c + 2] ^= (uint8_t)(w >> 8);
        st[4 * c + 3] ^= (uint8_t)w;
    }
}

inline void invShiftRows(uint8_t st[16]) {
    uint8_t t;
    /* 行 1 右旋 1：new[c] = old[(c-1+4)%4] */
    t = st[1];  st[1] = st[13]; st[13] = st[9]; st[9] = st[5]; st[5] = t;
    /* 行 2 右旋 2 */
    t = st[2];  st[2] = st[10]; st[10] = t;
    t = st[6];  st[6] = st[14]; st[14] = t;
    /* 行 3 右旋 3 == 左旋 1 */
    t = st[15]; st[15] = st[3]; st[3] = st[7]; st[7] = st[11]; st[11] = t;
}

inline void invSubBytes(uint8_t st[16]) {
    for (int i = 0; i < 16; i++) st[i] = g_tab.invsbox[st[i]];
}

inline void invMixColumn(uint8_t *c) {
    const uint8_t a0 = c[0], a1 = c[1], a2 = c[2], a3 = c[3];
    c[0] = (uint8_t)(gmul(a0, 0x0e) ^ gmul(a1, 0x0b) ^ gmul(a2, 0x0d) ^ gmul(a3, 0x09));
    c[1] = (uint8_t)(gmul(a0, 0x09) ^ gmul(a1, 0x0e) ^ gmul(a2, 0x0b) ^ gmul(a3, 0x0d));
    c[2] = (uint8_t)(gmul(a0, 0x0d) ^ gmul(a1, 0x09) ^ gmul(a2, 0x0e) ^ gmul(a3, 0x0b));
    c[3] = (uint8_t)(gmul(a0, 0x0b) ^ gmul(a1, 0x0d) ^ gmul(a2, 0x09) ^ gmul(a3, 0x0e));
}

void aes256DecryptBlock(const uint8_t in[16], uint8_t out[16]) {
    uint8_t st[16];
    memcpy(st, in, 16);
    addRoundKey(st, kNr);
    for (int round = kNr - 1; round >= 1; round--) {
        invShiftRows(st);
        invSubBytes(st);
        addRoundKey(st, round);
        for (int c = 0; c < 4; c++) invMixColumn(st + 4 * c);
    }
    invShiftRows(st);
    invSubBytes(st);
    addRoundKey(st, 0);
    memcpy(out, st, 16);
}

/* AES-256-CBC 解密 + PKCS7 校验。成功返回明文长度，失败返回 -1。 */
int aes256CbcDecrypt(const uint8_t *enc, int encLen, const uint8_t key[32], const uint8_t iv[16],
                     uint8_t *out) {
    if (encLen < 16 || (encLen % 16) != 0) return -1;
    expandKey(key);
    uint8_t prev[16], cur[16], dec[16];
    memcpy(prev, iv, 16);
    for (int off = 0; off < encLen; off += 16) {
        memcpy(cur, enc + off, 16);
        aes256DecryptBlock(cur, dec);
        for (int i = 0; i < 16; i++) out[off + i] = (uint8_t)(dec[i] ^ prev[i]);
        memcpy(prev, cur, 16);
    }
    memset(g_rk, 0, sizeof(g_rk)); /* 轮密钥即用即擦 */
    const int pad = out[encLen - 1];
    if (pad < 1 || pad > 16) return -1;
    for (int i = 0; i < pad; i++) {
        if (out[encLen - 1 - i] != (uint8_t)pad) return -1;
    }
    return encLen - pad;
}

/* ---------------- SHA-256（FIPS 180-4） ---------------- */

struct Sha256 {
    uint32_t h[8];
    uint64_t total;
    uint8_t buf[64];
    size_t bufLen;
};

const uint32_t kK256[64] = {
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
};

inline uint32_t ror32(uint32_t x, int n) { return (x >> n) | (x << (32 - n)); }

void sha256Init(Sha256 *s) {
    s->h[0] = 0x6a09e667; s->h[1] = 0xbb67ae85; s->h[2] = 0x3c6ef372; s->h[3] = 0xa54ff53a;
    s->h[4] = 0x510e527f; s->h[5] = 0x9b05688c; s->h[6] = 0x1f83d9ab; s->h[7] = 0x5be0cd19;
    s->total = 0;
    s->bufLen = 0;
}

void sha256Compress(Sha256 *s, const uint8_t chunk[64]) {
    uint32_t w[64];
    for (int t = 0; t < 16; t++) {
        w[t] = ((uint32_t)chunk[4 * t] << 24) | ((uint32_t)chunk[4 * t + 1] << 16)
             | ((uint32_t)chunk[4 * t + 2] << 8) | (uint32_t)chunk[4 * t + 3];
    }
    for (int t = 16; t < 64; t++) {
        const uint32_t s0 = ror32(w[t - 15], 7) ^ ror32(w[t - 15], 18) ^ (w[t - 15] >> 3);
        const uint32_t s1 = ror32(w[t - 2], 17) ^ ror32(w[t - 2], 19) ^ (w[t - 2] >> 10);
        w[t] = w[t - 16] + s0 + w[t - 7] + s1;
    }
    uint32_t a = s->h[0], b = s->h[1], c = s->h[2], d = s->h[3];
    uint32_t e = s->h[4], f = s->h[5], g = s->h[6], h = s->h[7];
    for (int t = 0; t < 64; t++) {
        const uint32_t S1 = ror32(e, 6) ^ ror32(e, 11) ^ ror32(e, 25);
        const uint32_t ch = (e & f) ^ (~e & g);
        const uint32_t t1 = h + S1 + ch + kK256[t] + w[t];
        const uint32_t S0 = ror32(a, 2) ^ ror32(a, 13) ^ ror32(a, 22);
        const uint32_t maj = (a & b) ^ (a & c) ^ (b & c);
        const uint32_t t2 = S0 + maj;
        h = g; g = f; f = e; e = d + t1;
        d = c; c = b; b = a; a = t1 + t2;
    }
    s->h[0] += a; s->h[1] += b; s->h[2] += c; s->h[3] += d;
    s->h[4] += e; s->h[5] += f; s->h[6] += g; s->h[7] += h;
}

void sha256Update(Sha256 *s, const uint8_t *data, size_t len) {
    s->total += len;
    while (len > 0) {
        const size_t take = 64 - s->bufLen < len ? 64 - s->bufLen : len;
        memcpy(s->buf + s->bufLen, data, take);
        s->bufLen += take;
        data += take;
        len -= take;
        if (s->bufLen == 64) {
            sha256Compress(s, s->buf);
            s->bufLen = 0;
        }
    }
}

void sha256Final(Sha256 *s, uint8_t out[32]) {
    const uint64_t bitLen = s->total * 8;
    const uint8_t pad0x80 = 0x80;
    sha256Update(s, &pad0x80, 1);
    const uint8_t zero = 0;
    while (s->bufLen != 56) sha256Update(s, &zero, 1);
    uint8_t lenBytes[8];
    for (int i = 0; i < 8; i++) lenBytes[i] = (uint8_t)(bitLen >> (56 - 8 * i));
    sha256Update(s, lenBytes, 8);
    for (int i = 0; i < 8; i++) {
        out[4 * i + 0] = (uint8_t)(s->h[i] >> 24);
        out[4 * i + 1] = (uint8_t)(s->h[i] >> 16);
        out[4 * i + 2] = (uint8_t)(s->h[i] >> 8);
        out[4 * i + 3] = (uint8_t)s->h[i];
    }
}

void sha256(const uint8_t *data, size_t len, uint8_t out[32]) {
    Sha256 s;
    sha256Init(&s);
    sha256Update(&s, data, len);
    sha256Final(&s, out);
}

/* 常时比较 */
bool timeSafeEq(const uint8_t *a, const uint8_t *b, size_t n) {
    uint8_t d = 0;
    for (size_t i = 0; i < n; i++) d |= (uint8_t)(a[i] ^ b[i]);
    return d == 0;
}

/*
 * pins 锚点统一走 volatile 读：
 *   1. 阻止 -O2 把 BIN_SHA / KG_C 常量传播展开进指令流，保证它们以 .rodata 形式存在，
 *      构建期可以字节级核对 .so 与 assets/app.bin、签名证书三者配套；
 *   2. key 拼装分散在循环里，单点断点也拿不到完整密钥。
 */
bool pinsShaMatch(const uint8_t *digest) {
    const volatile uint8_t *p = BIN_SHA;
    uint8_t d = 0;
    for (int i = 0; i < 32; i++) d |= (uint8_t)(digest[i] ^ p[i]);
    return d == 0;
}

void assembleKey(uint8_t key[32]) {
    const volatile uint8_t *pa = KG_A;
    const volatile uint8_t *pb = KG_B;
    const volatile uint8_t *pc = KG_C;
    for (int i = 0; i < 32; i++) key[i] = (uint8_t)(pa[i] ^ pb[i] ^ pc[i]);
}

} /* namespace */

/*
 * AssetCrypto.nDecode(blob, certSha)
 *   blob    ：assets/app.bin 原始字节（BMG1 + 4B 大端明文长度 + AES-256-CBC 密文）
 *   certSha ：调用方 APK 签名证书 DER 的 SHA-256（32 字节）
 *   返回    ：解密后的明文字节；任一校验失败返回 NULL
 *
 * 拒绝码（logcat tag=bmguard，仅状态码不含密钥）：
 *   1 = JNI 参数异常  2 = 证书摘要不在白名单  3 = 资产头损坏
 *   4 = app.bin SHA-256 不匹配  5 = AES/PKCS7 失败  6 = 明文长度不符
 */
extern "C" JNIEXPORT jbyteArray JNICALL
Java_com_boming_glasses_AssetCrypto_nDecode(JNIEnv *env, jclass, jbyteArray jBlob, jbyteArray jCert) {
    initTables();
    if (jBlob == nullptr || jCert == nullptr) {
        GUARD_LOGW("guard rejected: code=1");
        return nullptr;
    }
    const jsize blobLen = env->GetArrayLength(jBlob);
    const jsize certLen = env->GetArrayLength(jCert);
    if (blobLen < 8 || certLen != 32) {
        GUARD_LOGW("guard rejected: code=1");
        return nullptr;
    }
    uint8_t *blob = (uint8_t *)malloc((size_t)blobLen);
    if (blob == nullptr) return nullptr;
    env->GetByteArrayRegion(jBlob, 0, blobLen, (jbyte *)blob);

    /* 校验 1：签名证书白名单 */
    uint8_t cert[32];
    env->GetByteArrayRegion(jCert, 0, 32, (jbyte *)cert);
    bool certOk = false;
    for (int i = 0; i < CERT_SHA_COUNT; i++) {
        if (timeSafeEq(cert, CERT_SHA[i], 32)) { certOk = true; break; }
    }
    if (!certOk) {
        GUARD_LOGW("guard rejected: code=2");
        free(blob);
        return nullptr;
    }

    /* 校验 2：资产头 */
    if (blob[0] != 'B' || blob[1] != 'M' || blob[2] != 'G' || blob[3] != '1') {
        GUARD_LOGW("guard rejected: code=3");
        free(blob);
        return nullptr;
    }
    const int declared = (int)(((uint32_t)blob[4] << 24) | ((uint32_t)blob[5] << 16)
                             | ((uint32_t)blob[6] << 8) | (uint32_t)blob[7]);

    /* 校验 3：app.bin 整体 SHA-256（防资产替换 / 篡改） */
    uint8_t binSha[32];
    sha256(blob, (size_t)blobLen, binSha);
    if (!pinsShaMatch(binSha)) {
        GUARD_LOGW("guard rejected: code=4");
        free(blob);
        return nullptr;
    }

    /* 密钥在 native 内部拼装：KEY = KG_A ^ KG_B ^ KG_C */
    uint8_t key[32];
    assembleKey(key);

    const int encLen = blobLen - 8;
    uint8_t *plain = (uint8_t *)malloc((size_t)encLen);
    if (plain == nullptr) {
        free(blob);
        return nullptr;
    }
    const int plainLen = aes256CbcDecrypt(blob + 8, encLen, key, GIV, plain);
    memset(key, 0, sizeof(key));
    free(blob);
    if (plainLen < 0) {
        GUARD_LOGW("guard rejected: code=5");
        free(plain);
        return nullptr;
    }
    if (plainLen != declared) {
        GUARD_LOGW("guard rejected: code=6");
        free(plain);
        return nullptr;
    }

    jbyteArray result = env->NewByteArray(plainLen);
    if (result == nullptr) {
        free(plain);
        return nullptr;
    }
    env->SetByteArrayRegion(result, 0, plainLen, (const jbyte *)plain);
    memset(plain, 0, (size_t)plainLen);
    free(plain);
    return result;
}
