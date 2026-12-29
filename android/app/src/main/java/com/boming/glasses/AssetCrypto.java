package com.boming.glasses;

import java.util.Arrays;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;

import javax.crypto.Cipher;
import javax.crypto.spec.IvParameterSpec;
import javax.crypto.spec.SecretKeySpec;

/** 由 build-assets.js 生成，勿手工编辑。页面载荷不在 assets 里以明文存在。 */
final class AssetCrypto {
    private static final byte[] A = { (byte)0x2A, (byte)0xDE, (byte)0x76, (byte)0x63, (byte)0x8F, (byte)0xBF, (byte)0xCF, (byte)0xB7, (byte)0x96, (byte)0x40, (byte)0xC3, (byte)0x3B, (byte)0xD6, (byte)0x2B, (byte)0xF4, (byte)0xEE, (byte)0x22, (byte)0xC4, (byte)0x75, (byte)0x33, (byte)0x08, (byte)0x77, (byte)0xF3, (byte)0xAA, (byte)0x9D, (byte)0xCB, (byte)0x19, (byte)0x41, (byte)0x78, (byte)0x9B, (byte)0x2E, (byte)0x8C };
    private static final byte[] B = { (byte)0x00, (byte)0x1F, (byte)0xF1, (byte)0xB4, (byte)0x30, (byte)0xF8, (byte)0x32, (byte)0x4B, (byte)0xA2, (byte)0x53, (byte)0xE2, (byte)0x33, (byte)0x79, (byte)0xC5, (byte)0xEE, (byte)0xD0, (byte)0xEB, (byte)0x45, (byte)0xA1, (byte)0x11, (byte)0xB4, (byte)0x0B, (byte)0x43, (byte)0xF4, (byte)0xC9, (byte)0xB9, (byte)0xE3, (byte)0x48, (byte)0x4A, (byte)0xBE, (byte)0x72, (byte)0xB4 };
    private static final byte[] IV = { (byte)0x59, (byte)0x8E, (byte)0x39, (byte)0x31, (byte)0x65, (byte)0xED, (byte)0x2C, (byte)0x32, (byte)0x23, (byte)0x8B, (byte)0x28, (byte)0x4A, (byte)0x48, (byte)0x4E, (byte)0x27, (byte)0xAC };
    private static final byte[] MAGIC = { 'B', 'M', 'G', '1' };

    private static byte[] key() {
        byte[] k = new byte[32];
        for (int i = 0; i < 32; i++) k[i] = (byte) (A[i] ^ B[i]);
        return k;
    }

    /** 输入格式：BMG1 + 4 字节大端明文长度 + AES-256-CBC 密文 */
    static String decrypt(byte[] blob) throws Exception {
        if (blob.length < 8 || !Arrays.equals(Arrays.copyOf(blob, 4), MAGIC))
            throw new IllegalArgumentException("bad asset header");
        int len = ByteBuffer.wrap(blob, 4, 4).order(ByteOrder.BIG_ENDIAN).getInt();
        byte[] enc = Arrays.copyOfRange(blob, 8, blob.length);
        Cipher c = Cipher.getInstance("AES/CBC/PKCS5Padding");
        c.init(Cipher.DECRYPT_MODE, new SecretKeySpec(key(), "AES"), new IvParameterSpec(IV));
        byte[] plain = c.doFinal(enc);
        if (plain.length != len) throw new IllegalArgumentException("asset length mismatch");
        return new String(plain, StandardCharsets.UTF_8);
    }
}
