package com.boming.glasses;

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
