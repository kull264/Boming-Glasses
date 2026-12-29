package com.boming.glasses;

import android.app.Activity;
import android.content.ComponentName;
import android.content.Intent;
import android.webkit.JavascriptInterface;

import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/**
 * 导入侧原生桥：页面「数据导入」里点「微信文件 / QQ 文件」时，真正把微信 / QQ 拉到前台。
 *
 * 微信、QQ 都没有向第三方开放「从聊天里选文件」的接口，官方链路是反过来的：
 * 在微信里打开文件 → 右上角「…」→「用其他应用打开」→ 选「博明一眼镜」。
 * 所以这里只负责打开对应 App；文件由 MainActivity 的 ACTION_VIEW / ACTION_SEND 接收后
 * 通过 window.__importIncoming(...) 送回页面解析。
 *
 * JS 接口：window.NativeImport.openSource(src) -> JSON 字符串
 *   src: wechat | qq
 * 返回：{ ok:true, target, where } 或 { ok:false, error:"..." }
 */
public class NativeImport {

    public static final String PKG_WECHAT = "com.tencent.mm";
    public static final String PKG_QQ = "com.tencent.mobileqq";
    private static final String WECHAT_LAUNCHER = "com.tencent.mm.ui.LauncherUI";
    private static final String QQ_LAUNCHER = "com.tencent.mobileqq.activity.SplashActivity";

    private final Activity act;

    public NativeImport(Activity act) {
        this.act = act;
    }

    @JavascriptInterface
    public String openSource(String src) {
        String tgt = (src == null || src.trim().isEmpty()) ? "wechat" : src.trim();
        boolean isWx = !"qq".equals(tgt);
        String pkg = isWx ? PKG_WECHAT : PKG_QQ;
        String cn = isWx ? "微信" : "QQ";
        String error = "未检测到" + cn + "，请先安装" + cn;

        List<Intent> cands = new ArrayList<Intent>();
        try {
            Intent launch = act.getPackageManager().getLaunchIntentForPackage(pkg);
            if (launch != null) cands.add(launch);
        } catch (Throwable ignored) { }

        // 包可见性被个别 ROM 限制时 getLaunchIntentForPackage 可能为 null，补“包名 + LAUNCHER”和固定主界面兜底
        Intent byPkg = new Intent(Intent.ACTION_MAIN);
        byPkg.addCategory(Intent.CATEGORY_LAUNCHER);
        byPkg.setPackage(pkg);
        cands.add(byPkg);

        Intent explicit = new Intent(Intent.ACTION_MAIN);
        explicit.addCategory(Intent.CATEGORY_LAUNCHER);
        explicit.setComponent(new ComponentName(pkg, isWx ? WECHAT_LAUNCHER : QQ_LAUNCHER));
        cands.add(explicit);

        try {
            for (Intent cand : cands) {
                cand.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                String err = startSync(cand);
                if (err == null) {
                    JSONObject r = new JSONObject();
                    r.put("ok", true);
                    r.put("target", tgt);
                    r.put("where", cn);
                    return r.toString();
                }
                error = "打开" + cn + "失败：" + err;
            }
        } catch (Throwable e) {
            error = "打开" + cn + "失败：" + String.valueOf(e.getMessage() == null ? e : e.getMessage());
        }
        try {
            JSONObject r = new JSONObject();
            r.put("ok", false);
            r.put("error", error);
            return r.toString();
        } catch (Throwable ignored) {
            return "{\"ok\":false,\"error\":\"open failed\"}";
        }
    }

    /** 在主线程真正执行 startActivity，并同步等待结果：成功返回 null，失败返回错误描述 */
    private String startSync(final Intent intent) {
        if (intent == null) return "no intent";
        if (act.isFinishing() || act.isDestroyed()) return "activity finished";
        final String[] err = new String[1];
        final CountDownLatch latch = new CountDownLatch(1);
        act.runOnUiThread(new Runnable() {
            @Override
            public void run() {
                try {
                    act.startActivity(intent);
                } catch (Throwable t) {
                    err[0] = t.getClass().getSimpleName() + ": " + String.valueOf(t.getMessage());
                } finally {
                    latch.countDown();
                }
            }
        });
        try {
            if (!latch.await(3000, TimeUnit.MILLISECONDS)) return null;
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return "interrupted";
        }
        return err[0];
    }
}
