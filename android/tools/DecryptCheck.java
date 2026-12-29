package com.boming.glasses;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Paths;

/** 临时校验：用 Java 侧的 AssetCrypto 解开 Node 侧生成的 app.bin，验证跨语言加解密一致。 */
public class DecryptCheck {
    public static void main(String[] args) throws Exception {
        byte[] blob = Files.readAllBytes(Paths.get(args[0]));
        String html = AssetCrypto.decrypt(blob);
        System.out.println("PLAIN_LEN=" + html.length());
        System.out.println("HEAD=" + html.substring(0, 60).replace('\n', ' '));
        System.out.println("HAS_DOCTYPE=" + html.startsWith("<!DOCTYPE html>"));
        System.out.println("HAS_SCRIPT=" + html.contains("<script>"));
        System.out.println("HAS_DATA_ACT=" + html.contains("data-act"));
        System.out.println("HAS_NEW_ACT=" + html.contains("lastExpand"));
        System.out.println("HAS_GIFT_ACT=" + (html.contains("giftSave") && html.contains("giftManage") && html.contains("delGiftOk")));
        System.out.println("HAS_BT_PERM_ACT=" + (html.contains("btPerm") && html.contains("btSettings")));
        // 字符串常量被 javascript-obfuscator 移入 stringArray 并转义，改用保留下来的标识符判断
        System.out.println("HAS_WALKIN_ACT=" + (html.contains("walkinStart")
                && html.contains("genWalkinNo") && html.contains("walkinNo")));
        System.out.println("HAS_BT_DIAG_ACT=" + (html.contains("btDiag")
                && html.contains("isPocketPrinter") && html.contains("POCKET_PRINTER_KEYS")));
        // 散客默认姓名归一：三个新标识符都应在混淆后的加密页里保留
        System.out.println("HAS_WALKIN_NAME=" + (html.contains("custDisplayName")
                && html.contains("orderCustLabel") && html.contains("WALKIN_CUST_NAME")));
        // 商品整单留空：新增清空动作（HANDLERS 成员名，terser/混淆器不改写属性名）
        System.out.println("HAS_EMPTY_ITEM=" + html.contains("itemClear"));
        // 散客消费可查询：数据层 / 事件表 / 弹层的新标识符都应保留在加密页里
        System.out.println("HAS_WALKIN_QUERY=" + (html.contains("isWalkinOrder")
                && html.contains("walkinOrders") && html.contains("filterOrdersByDate")
                && html.contains("WALKIN_DATE_MODES") && html.contains("walkinQuery")
                && html.contains("openOrder") && html.contains("copyOrderNo")
                && html.contains("walkinDateClear") && html.contains("dataScope")));
        System.out.println("UTF8_ROUNDTRIP=" +
                new String(html.getBytes(StandardCharsets.UTF_8), StandardCharsets.UTF_8).equals(html));
    }
}
