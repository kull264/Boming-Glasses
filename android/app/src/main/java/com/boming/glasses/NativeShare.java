package com.boming.glasses;

import android.app.Activity;
import android.content.ClipData;
import android.content.ComponentName;
import android.content.ContentValues;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;
import android.webkit.JavascriptInterface;

import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/**
 * 原生分享桥：Android WebView 不实现 navigator.share，页面里的「分享到微信 / QQ / 邮件 / 本机文件」
 * 在 APK 内走这里——文件写入缓存目录，经 ShareProvider 暴露为 content:// 再交给微信等应用。
 *
 * JS 接口：window.NativeShare.deliver(fileName, mime, base64, target, title) -> JSON 字符串
 *   target: wechat | qq | mail | file
 * 返回：{ ok:true, mode:"share"|"saved", target, where, via } 或 { ok:false, error:"..." }
 *
 * 直发微信 / QQ 不能用 resolveActivity 预判（Android 11+ 包可见性下可能恒返回 null，但 startActivity 实际能跳），
 * 所以这里按候选顺序直接 startActivity 试投，捕获 ActivityNotFoundException 再换下一个，
 * 全部失败才退回系统分享面板。
 */
public class NativeShare {

    public static final String PKG_WECHAT = "com.tencent.mm";
    public static final String PKG_QQ = "com.tencent.mobileqq";
    /** 微信接收 ACTION_SEND 的分享 Activity（多版本保持此名，exported=true） */
    public static final String WECHAT_SHARE_UI = "com.tencent.mm.ui.tools.ShareImgUI";

    private final Activity act;

    public NativeShare(Activity act) {
        this.act = act;
    }

    @JavascriptInterface
    public String deliver(String fileName, String mime, String base64, String target, String title) {
        try {
            String name = safeName(fileName);
            String tgt = target == null || target.isEmpty() ? "wechat" : target;
            String m = cleanMime((mime == null || mime.isEmpty()) ? guessMime(name) : mime);
            byte[] data = Base64.decode(base64 == null ? "" : base64, Base64.DEFAULT);

            if ("file".equals(tgt)) {
                return saveToDownloads(name, m, data);
            }

            File dir = new File(act.getCacheDir(), "share");
            if (!dir.exists()) dir.mkdirs();
            cleanup(dir, 24L * 3600 * 1000);
            File out = new File(dir, name);
            FileOutputStream fos = new FileOutputStream(out);
            try {
                fos.write(data);
                fos.flush();
            } finally {
                try { fos.close(); } catch (Exception ignored) { }
            }

            Uri uri = Uri.parse("content://" + ShareProvider.authority(act) + "/" + Uri.encode(name));
            Intent base = new Intent(Intent.ACTION_SEND);
            base.setType(m);
            base.putExtra(Intent.EXTRA_STREAM, uri);
            base.putExtra(Intent.EXTRA_SUBJECT, title == null ? "" : title);
            base.setClipData(ClipData.newRawUri(name, uri));
            base.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);

            boolean launched;
            String where;
            String via;
            if ("wechat".equals(tgt) || "qq".equals(tgt)) {
                boolean isWx = "wechat".equals(tgt);
                String pkg = isWx ? PKG_WECHAT : PKG_QQ;
                String cn = isWx ? "微信" : "QQ";
                List<Intent> cands = buildCandidates(base, pkg, isWx);
                launched = false;
                for (Intent cand : cands) {
                    if (startSync(cand) == null) {
                        launched = true;
                        break;
                    }
                }
                if (launched) {
                    where = cn;
                    via = tgt;
                } else {
                    // 目标应用确实调不起来（未安装 / 被禁用 / 版本不兼容）时退回系统分享面板
                    launched = startSync(chooser(base, "分享到")) == null;
                    where = "系统分享";
                    via = "chooser";
                }
            } else if ("mail".equals(tgt)) {
                Intent mail = new Intent(base);
                mail.setType("message/rfc822");
                launched = startSync(Intent.createChooser(mail, "选择邮件应用")) == null;
                where = "邮件";
                via = "mail";
            } else {
                launched = startSync(chooser(base, "分享到")) == null;
                where = "系统分享";
                via = "chooser";
            }

            JSONObject r = new JSONObject();
            r.put("ok", launched);
            if (!launched) r.put("error", "没有可用的分享应用");
            r.put("mode", "share");
            r.put("target", tgt);
            r.put("where", where);
            r.put("via", via);
            return r.toString();
        } catch (Throwable e) {
            try {
                JSONObject r = new JSONObject();
                r.put("ok", false);
                r.put("error", String.valueOf(e.getMessage() == null ? e : e.getMessage()));
                return r.toString();
            } catch (Throwable ignored) {
                return "{\"ok\":false,\"error\":\"share failed\"}";
            }
        }
    }

    /**
     * 直发候选（按顺序试，谁先 startActivity 成功就用谁）：
     * 1. 指定包名 + 真实 MIME
     * 2. 指定包名 + * / *
     * 3. 查询到的目标包注册的分享 Activity（显式 ComponentName）
     * 4. 微信固定分享 Activity（包可见性被 ROM 限制、查询返回空时的兜底）
     */
    private List<Intent> buildCandidates(Intent base, String pkg, boolean isWx) {
        List<Intent> cands = new ArrayList<Intent>();

        Intent byMime = new Intent(base);
        byMime.setPackage(pkg);
        cands.add(byMime);

        Intent any = new Intent(base);
        any.setType("*/*");
        any.setPackage(pkg);
        cands.add(any);

        for (ComponentName cn : queryShareComponents(pkg, isWx)) {
            Intent q = new Intent(base);
            q.setType("*/*");
            q.setComponent(cn);
            cands.add(q);
        }

        if (isWx) {
            Intent wx = new Intent(base);
            wx.setType("*/*");
            wx.setComponent(new ComponentName(PKG_WECHAT, WECHAT_SHARE_UI));
            cands.add(wx);
        }
        return cands;
    }

    /** 枚举系统里能接收 ACTION_SEND 的应用，挑出目标包（或同包名分身）注册的 Activity */
    private List<ComponentName> queryShareComponents(String pkg, boolean isWx) {
        List<ComponentName> out = new ArrayList<ComponentName>();
        try {
            Intent q = new Intent(Intent.ACTION_SEND);
            q.setType("*/*");
            List<ResolveInfo> list = act.getPackageManager()
                    .queryIntentActivities(q, PackageManager.MATCH_DEFAULT_ONLY);
            if (list == null) return out;
            String keyMark = isWx ? "tencent.mm" : "tencent.mobileqq";
            for (ResolveInfo ri : list) {
                if (ri == null || ri.activityInfo == null) continue;
                String pn = ri.activityInfo.packageName;
                String an = ri.activityInfo.name;
                if (pn == null || an == null) continue;
                if (!pn.equals(pkg) && !pn.toLowerCase().contains(keyMark)) continue;
                ComponentName cn = new ComponentName(pn, an);
                boolean dup = false;
                for (ComponentName old : out) {
                    if (old.equals(cn)) { dup = true; break; }
                }
                if (!dup) out.add(cn);
            }
        } catch (Throwable ignored) { }
        return out;
    }

    /**
     * 在主线程真正执行 startActivity，并同步等待结果：成功返回 null，失败返回错误描述。
     * 不能用 resolveActivity 预判：Android 11+ 包可见性下它可能返回 null，但 startActivity 仍可直达。
     */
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
            if (!latch.await(3000, TimeUnit.MILLISECONDS)) {
                // 主线程迟迟没执行完（极罕见），按已投递处理，避免重复弹分享面板
                return null;
            }
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return "interrupted";
        }
        return err[0];
    }

    private static Intent chooser(Intent base, String title) {
        Intent c = Intent.createChooser(new Intent(base), title);
        c.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        return c;
    }

    /** 去掉 JS 传来的 MIME 参数（;charset=utf-8），Android 的 IntentFilter 按纯 type/subtype 匹配 */
    private static String cleanMime(String m) {
        String s = m == null ? "" : m.trim();
        int i = s.indexOf(';');
        if (i > 0) s = s.substring(0, i).trim();
        return s.isEmpty() ? "*/*" : s;
    }

    /** 保存到系统「下载」目录；Android 10+ 走 MediaStore，不用申请权限 */
    private String saveToDownloads(String name, String mime, byte[] data) throws Exception {
        String where;
        if (Build.VERSION.SDK_INT >= 29) {
            ContentValues v = new ContentValues();
            v.put(MediaStore.Downloads.DISPLAY_NAME, name);
            v.put(MediaStore.Downloads.MIME_TYPE, mime);
            v.put(MediaStore.Downloads.IS_PENDING, 1);
            Uri item = act.getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, v);
            if (item == null) throw new Exception("无法写入下载目录");
            OutputStream os = act.getContentResolver().openOutputStream(item);
            if (os == null) throw new Exception("无法写入下载目录");
            try {
                os.write(data);
                os.flush();
            } finally {
                try { os.close(); } catch (Exception ignored) { }
            }
            ContentValues done = new ContentValues();
            done.put(MediaStore.Downloads.IS_PENDING, 0);
            act.getContentResolver().update(item, done, null, null);
            where = "下载/" + name;
        } else {
            File pub = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS);
            File target = new File(pub, name);
            try {
                if (!pub.exists()) pub.mkdirs();
                FileOutputStream fos = new FileOutputStream(target);
                try {
                    fos.write(data);
                    fos.flush();
                } finally {
                    try { fos.close(); } catch (Exception ignored) { }
                }
                where = "下载/" + name;
            } catch (Exception e) {
                // Android 7~9 写公共下载目录需要存储权限，拿不到时退到应用专属下载目录
                File priv = new File(act.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS), name);
                FileOutputStream fos = new FileOutputStream(priv);
                try {
                    fos.write(data);
                    fos.flush();
                } finally {
                    try { fos.close(); } catch (Exception ignored) { }
                }
                where = priv.getAbsolutePath();
            }
        }
        JSONObject r = new JSONObject();
        r.put("ok", true);
        r.put("mode", "saved");
        r.put("target", "file");
        r.put("where", where);
        r.put("via", "file");
        return r.toString();
    }

    private static String safeName(String raw) {
        String n = raw == null ? "" : raw.trim();
        if (n.isEmpty()) n = "export.xls";
        n = n.replace('\\', '_').replace('/', '_').replace(':', '_')
                .replace('*', '_').replace('?', '_').replace('"', '_')
                .replace('<', '_').replace('>', '_').replace('|', '_');
        if (n.startsWith(".")) n = "_" + n;
        if (n.length() > 120) {
            int dot = n.lastIndexOf('.');
            String ext = dot > 0 ? n.substring(dot) : "";
            n = n.substring(0, Math.min(100, n.length())) + ext;
        }
        return n;
    }

    private static String guessMime(String name) {
        String l = name.toLowerCase();
        if (l.endsWith(".xls")) return "application/vnd.ms-excel";
        if (l.endsWith(".csv")) return "text/csv";
        if (l.endsWith(".txt")) return "text/plain";
        return "application/octet-stream";
    }

    private static void cleanup(File dir, long maxAgeMs) {
        try {
            long now = System.currentTimeMillis();
            File[] list = dir.listFiles();
            if (list == null) return;
            for (File f : list) {
                if (f.isFile() && now - f.lastModified() > maxAgeMs) f.delete();
            }
        } catch (Throwable ignored) { }
    }
}
