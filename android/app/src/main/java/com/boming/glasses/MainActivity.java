package com.boming.glasses;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.net.Uri;
import android.provider.OpenableColumns;
import android.provider.Settings;
import android.util.Base64;
import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import android.view.KeyEvent;
import android.view.ViewGroup;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.Map;

/**
 * 最小 WebView 壳：把 assets/ 里的单文件 PWA 映射成 https 安全源，
 * 这样 localStorage 有稳定 origin、页面不发任何外部网络请求。
 *
 * 加固：主文档不以明文存在，assets/app.bin 是 AES-256-CBC 密文，
 * shouldInterceptRequest 拦截 index.html 请求，解密后以流返回。
 *
 * 不用 androidx.webkit:webkit 的 WebViewAssetLoader —— 自己用
 * WebViewClient.shouldInterceptRequest 做同一件事，工程保持零外部依赖。
 */
public class MainActivity extends Activity {

    /** 安全源：Service Worker / localStorage 需要的 https origin，纯本地映射，不联网 */
    private static final String ORIGIN = "appassets.androidplatform.net";
    private static final String BASE = "https://" + ORIGIN + "/";
    private static final int REQ_BLUETOOTH = 1001;
    private static final int REQ_FILE_PICK = 1002;
    /** 与页面 IMPORT_MAX_BYTES 对齐 */
    private static final long IMPORT_MAX_BYTES = 12L * 1024 * 1024;

    private WebView web;
    private NativePrint printer;
    /** <input type="file"> 的异步回调；取消时必须回 null，否则 WebView 会永久锁死后续选择 */
    private ValueCallback<Uri[]> filePathCallback;
    private String pickedFileName = "";
    /** 微信 / QQ「用其他应用打开」送进来的文件：页面就绪后经 __importIncoming 注入，未就绪先暂存 */
    private boolean pageReady = false;
    private final Object importLock = new Object();
    private String pendingImportPayload = null;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        requestBluetoothPermissionIfNeeded();

        web = new WebView(this);
        web.setLayoutParams(new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT));
        web.setBackgroundColor(Color.parseColor("#F4F4F5"));
        setContentView(web);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);          // 会员 / 订单 / 设置全靠 localStorage
        s.setDatabaseEnabled(true);
        s.setAllowFileAccess(true);
        s.setAllowContentAccess(true);
        s.setJavaScriptCanOpenWindowsAutomatically(false);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setLoadWithOverviewMode(false);
        s.setUseWideViewPort(false);
        s.setGeolocationEnabled(false);
        s.setMediaPlaybackRequiresUserGesture(true);
        s.setCacheMode(WebSettings.LOAD_NO_CACHE);   // 直接读 assets，避免缓存旧版页面
        if (Build.VERSION.SDK_INT >= 21) {
            s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        }
        // release 包不开启 WebView 远程调试；debug 包如需调试请手动打开下行
        // WebView.setWebContentsDebuggingEnabled(true);

        printer = new NativePrint(this);
        // 必须在 loadUrl 之前注入，页面脚本才能看到 window.NativePrint / window.NativeHttp
        web.addJavascriptInterface(printer, "NativePrint");
        // 原生 HTTP 桥：大模型等外网请求走原生层，绕开 WebView 跨域限制
        web.addJavascriptInterface(new NativeHttp(web), "NativeHttp");
        // 原生分享桥：WebView 没有 navigator.share，导出文件经这里调起微信 / QQ / 邮件 / 保存到下载
        web.addJavascriptInterface(new NativeShare(this), "NativeShare");
        // 导入侧桥：数据导入点「微信文件 / QQ 文件」时真正把微信 / QQ 拉到前台
        web.addJavascriptInterface(new NativeImport(this), "NativeImport");

        web.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView v, WebResourceRequest req) {
                String url = req.getUrl().toString();
                // 只接管本地映射源的静态资源；其余（大模型 API 等外网请求）返回 null 交给 WebView 正常联网，
                // 否则会被当成 404 拦截，页面的 fetch 报 Failed to fetch。
                if (!url.startsWith(BASE)) return null;
                return assetResponse(url);
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest req) {
                // 只放行本地映射源，任何外链都不加载（离线门店应用）
                return !req.getUrl().toString().startsWith(BASE);
            }

            @Override
            public void onReceivedError(WebView v, WebResourceRequest req,
                                        android.webkit.WebResourceError err) {
                if (req.isForMainFrame()) {
                    Toast.makeText(MainActivity.this, "页面资源加载失败", Toast.LENGTH_SHORT).show();
                }
            }

            @Override
            public void onPageFinished(WebView v, String url) {
                pageReady = true;
                flushPendingImport();
            }
        });

        // Android WebView 默认不实现文件选择：不接管 onShowFileChooser，
        // 页面里点「选择 CSV / TXT / Excel 文件」和四个来源行都会毫无反应。
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView v, ValueCallback<Uri[]> callback,
                                             FileChooserParams params) {
                if (filePathCallback != null) {
                    filePathCallback.onReceiveValue(null);
                    filePathCallback = null;
                }
                filePathCallback = callback;
                pickedFileName = "";
                // 用 */* 而不是限定 MIME：微信 / QQ / 各家文件管理器对 .csv 的 MIME 标记五花八门，
                // 限定类型会把聊天里收到的文件直接灰掉；格式由页面解析后给出明确提示。
                Intent intent = new Intent(Intent.ACTION_GET_CONTENT);
                intent.addCategory(Intent.CATEGORY_OPENABLE);
                intent.setType("*/*");
                try {
                    startActivityForResult(Intent.createChooser(intent, "选择 CSV / TXT / Excel 文件"),
                            REQ_FILE_PICK);
                    return true;
                } catch (Exception e) {
                    filePathCallback = null;
                    Toast.makeText(MainActivity.this, "没有可用的文件选择器", Toast.LENGTH_SHORT).show();
                    return false;
                }
            }
        });

        web.loadUrl(BASE + "index.html");

        // 冷启动：如果是微信用「用其他应用打开」把表格文件交给本应用，读完文件后注入页面
        handleImportIntent(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        // 应用已在后台（singleTask）：微信 / QQ 选「博明一眼镜」时直接走这里
        handleImportIntent(intent);
    }

    /** 接收 ACTION_VIEW / ACTION_SEND 送进来的表格文件，后台读取后交给页面解析 */
    private void handleImportIntent(Intent in) {
        if (in == null) return;
        String action = in.getAction();
        Uri uri = null;
        if (Intent.ACTION_VIEW.equals(action)) {
            uri = in.getData();
        } else if (Intent.ACTION_SEND.equals(action)) {
            try {
                uri = in.getParcelableExtra(Intent.EXTRA_STREAM);
            } catch (Throwable ignored) { }
            if (uri == null && in.getClipData() != null && in.getClipData().getItemCount() > 0) {
                uri = in.getClipData().getItemAt(0).getUri();
            }
        } else if (Intent.ACTION_SEND_MULTIPLE.equals(action)) {
            try {
                ArrayList<Uri> list = in.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
                if (list != null && !list.isEmpty()) uri = list.get(0);
            } catch (Throwable ignored) { }
            if (uri == null && in.getClipData() != null && in.getClipData().getItemCount() > 0) {
                uri = in.getClipData().getItemAt(0).getUri();
            }
        }
        if (uri == null) return;
        final Uri target = uri;
        final String mime = in.getType();
        new Thread(new Runnable() {
            @Override
            public void run() {
                readImportUri(target, mime);
            }
        }, "import-read").start();
    }

    private void readImportUri(Uri uri, String mime) {
        InputStream is = null;
        try {
            String scheme = uri.getScheme() == null ? "" : uri.getScheme();
            String name = "";
            long size = -1;
            if ("content".equals(scheme)) {
                name = queryDisplayName(uri);
                if (mime == null || mime.isEmpty()) {
                    try { mime = getContentResolver().getType(uri); } catch (Exception ignored) { }
                }
                Cursor c = null;
                try {
                    c = getContentResolver().query(uri, new String[]{OpenableColumns.SIZE}, null, null, null);
                    if (c != null && c.moveToFirst()) {
                        int idx = c.getColumnIndex(OpenableColumns.SIZE);
                        if (idx >= 0 && !c.isNull(idx)) size = c.getLong(idx);
                    }
                } catch (Exception ignored) {
                } finally {
                    if (c != null) { try { c.close(); } catch (Exception ignored) { } }
                }
                is = getContentResolver().openInputStream(uri);
            } else if ("file".equals(scheme)) {
                File f = new File(uri.getPath() == null ? "" : uri.getPath());
                name = f.getName();
                size = f.length();
                is = new FileInputStream(f);
            }
            if (is == null) throw new IOException("无法打开文件");
            if (size > IMPORT_MAX_BYTES) {
                try { is.close(); } catch (Exception ignored) { }
                toastUi("文件过大（" + String.format("%.1f", size / 1048576.0) + "MB）· 单次上限 2 万行");
                return;
            }
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[16384];
            int n, total = 0;
            try {
                while ((n = is.read(buf)) > 0) {
                    total += n;
                    if (total > IMPORT_MAX_BYTES) throw new IOException("文件过大，单次上限 2 万行");
                    bos.write(buf, 0, n);
                }
            } finally {
                try { is.close(); } catch (Exception ignored) { }
            }
            byte[] data = bos.toByteArray();
            if (data.length == 0) throw new IOException("文件内容为空");
            JSONObject p = new JSONObject();
            p.put("name", (name == null || name.isEmpty()) ? "导入文件" : name);
            p.put("mime", mime == null ? "" : mime);
            p.put("base64", Base64.encodeToString(data, Base64.NO_WRAP));
            deliverImport(p.toString());
        } catch (Throwable e) {
            try { if (is != null) is.close(); } catch (Exception ignored) { }
            final String msg = "读取文件失败：" + String.valueOf(e.getMessage() == null ? e : e.getMessage());
            toastUi(msg);
        }
    }

    private void toastUi(final String msg) {
        runOnUiThread(new Runnable() {
            @Override
            public void run() {
                try { Toast.makeText(MainActivity.this, msg, Toast.LENGTH_LONG).show(); } catch (Exception ignored) { }
            }
        });
    }

    private void deliverImport(String payloadJson) {
        synchronized (importLock) {
            pendingImportPayload = payloadJson;
        }
        flushPendingImport();
    }

    private void flushPendingImport() {
        final String js;
        synchronized (importLock) {
            if (!pageReady || pendingImportPayload == null) return;
            js = pendingImportPayload;
            pendingImportPayload = null;
        }
        runOnUiThread(new Runnable() {
            @Override
            public void run() {
                try {
                    if (web != null) {
                        web.evaluateJavascript("window.__importIncoming && window.__importIncoming("
                                + JSONObject.quote(js) + ");", null);
                    }
                } catch (Exception ignored) { }
            }
        });
    }

    /** 系统文件选择器返回：把 content:// 交给 WebView 的 <input type=file>，并把真实文件名带进页面 */
    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == REQ_FILE_PICK) {
            if (filePathCallback == null) return;
            Uri[] results = null;
            String display = "";
            if (resultCode == Activity.RESULT_OK && data != null) {
                if (data.getClipData() != null && data.getClipData().getItemCount() > 0) {
                    int n = data.getClipData().getItemCount();
                    results = new Uri[n];
                    for (int i = 0; i < n; i++) results[i] = data.getClipData().getItemAt(i).getUri();
                } else if (data.getData() != null) {
                    results = new Uri[]{data.getData()};
                }
                if (results != null && results.length > 0 && results[0] != null) {
                    display = queryDisplayName(results[0]);
                }
            }
            ValueCallback<Uri[]> cb = filePathCallback;
            filePathCallback = null;
            if (display != null && !display.isEmpty()) {
                pickedFileName = display;
                try {
                    web.evaluateJavascript("window.__pickedFileName=" + JSONObject.quote(display) + ";", null);
                } catch (Exception ignored) { }
            }
            cb.onReceiveValue(results);
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
    }

    private String queryDisplayName(Uri uri) {
        String name = "";
        Cursor c = null;
        try {
            c = getContentResolver().query(uri, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null);
            if (c != null && c.moveToFirst()) {
                int idx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (idx >= 0) {
                    String s = c.getString(idx);
                    if (s != null) name = s;
                }
            }
        } catch (Exception ignored) {
        } finally {
            if (c != null) {
                try { c.close(); } catch (Exception ignored) { }
            }
        }
        if (name.isEmpty()) {
            String seg = uri.getLastPathSegment();
            name = (seg == null || seg.isEmpty()) ? "导入文件" : seg;
        }
        return name;
    }

    /** 把 https://appassets.androidplatform.net/<path> 映射到 assets，主文档走解密 */
    private WebResourceResponse assetResponse(String url) {
        if (!url.startsWith(BASE)) return emptyResponse(404);
        String path = url.substring(BASE.length());
        int q = path.indexOf('?');
        if (q >= 0) path = path.substring(0, q);
        int h = path.indexOf('#');
        if (h >= 0) path = path.substring(0, h);
        if (path.isEmpty() || path.endsWith("/")) path += "index.html";
        if (path.contains("..")) return emptyResponse(403);

        // 原生壳本身就是离线 assets，不需要 Service Worker；注册失败会被页面 catch 掉
        if ("sw.js".equals(path)) return emptyResponse(404);

        // 主文档：assets/index.html 已被移除，唯一副本是加密的 app.bin
        // 解密在 libbmguard.so 内完成：先校验 app.bin 指纹与本 APK 签名证书白名单，
        // 任一不符（资产被换 / 被重打包）返回 null，这里按 500 拒绝出页面
        if ("index.html".equals(path)) {
            try {
                byte[] blob = readAll(getAssets().open("app.bin"));
                String html = AssetCrypto.decrypt(blob, signingCertSha256());
                if (html == null) return emptyResponse(500);
                Map<String, String> headers = new HashMap<>();
                headers.put("Access-Control-Allow-Origin", "*");
                headers.put("Cache-Control", "no-store");
                headers.put("X-Content-Type-Options", "nosniff");
                return new WebResourceResponse("text/html", "UTF-8", 200, "OK", headers,
                        new ByteArrayInputStream(html.getBytes(StandardCharsets.UTF_8)));
            } catch (Exception e) {
                // shouldInterceptRequest 在非 UI 线程，不能弹 Toast；由 onReceivedError 提示
                return emptyResponse(500);
            }
        }

        try {
            InputStream in = getAssets().open(path);
            Map<String, String> headers = new HashMap<>();
            headers.put("Access-Control-Allow-Origin", "*");
            headers.put("Cache-Control", "no-store");
            return new WebResourceResponse(mime(path), "UTF-8", 200, "OK", headers, in);
        } catch (IOException e) {
            return emptyResponse(404);
        }
    }

    /** Android minSdk 24 不能用 InputStream.readAllBytes()，手写循环 */
    /**
     * 本 APK 签名证书 DER 的 SHA-256，交给 native 层与白名单比对。
     * 换 keystore 重签名的包拿不到正确摘要，libbmguard 会拒绝解密 app.bin。
     */
    private byte[] signingCertSha256() {
        try {
            android.content.pm.PackageManager pm = getPackageManager();
            android.content.pm.Signature sig;
            if (Build.VERSION.SDK_INT >= 28) {
                android.content.pm.PackageInfo pi = pm.getPackageInfo(getPackageName(),
                        android.content.pm.PackageManager.GET_SIGNING_CERTIFICATES);
                android.content.pm.SigningInfo si = pi.signingInfo;
                android.content.pm.Signature[] signers = si.hasMultipleSigners()
                        ? si.getApkContentsSigners()
                        : si.getSigningCertificateHistory();
                sig = signers[0];
            } else {
                sig = pm.getPackageInfo(getPackageName(),
                        android.content.pm.PackageManager.GET_SIGNATURES).signatures[0];
            }
            java.security.MessageDigest md = java.security.MessageDigest.getInstance("SHA-256");
            return md.digest(sig.toByteArray());
        } catch (Exception e) {
            return new byte[0]; /* native 侧长度校验不过，按拒绝处理 */
        }
    }

    private static byte[] readAll(InputStream in) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
        in.close();
        return out.toByteArray();
    }

    private static WebResourceResponse emptyResponse(int code) {
        String reason = code == 200 ? "OK" : code == 500 ? "Asset Decrypt Error" : "Not Found";
        return new WebResourceResponse("text/plain", "UTF-8", code, reason,
                new HashMap<String, String>(),
                new ByteArrayInputStream(new byte[0]));
    }

    private static String mime(String path) {
        if (path.endsWith(".html")) return "text/html";
        if (path.endsWith(".js")) return "application/javascript";
        if (path.endsWith(".webmanifest") || path.endsWith(".json")) return "application/manifest+json";
        if (path.endsWith(".svg")) return "image/svg+xml";
        if (path.endsWith(".css")) return "text/css";
        if (path.endsWith(".png")) return "image/png";
        return "application/octet-stream";
    }

    /**
     * Android 12+（API 31）把经典蓝牙拆成运行时权限：
     *   BLUETOOTH_CONNECT → getBondedDevices / createRfcommSocket / connect
     *   BLUETOOTH_SCAN    → isDiscovering / cancelDiscovery / startDiscovery
     * 缺任何一个都会在调用点抛 SecurityException，所以两项必须一起申请。
     */
    private String[] missingBluetoothPermissions() {
        if (Build.VERSION.SDK_INT < 31) return new String[0];
        java.util.List<String> miss = new java.util.ArrayList<>();
        if (checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT)
                != PackageManager.PERMISSION_GRANTED) {
            miss.add(Manifest.permission.BLUETOOTH_CONNECT);
        }
        if (checkSelfPermission(Manifest.permission.BLUETOOTH_SCAN)
                != PackageManager.PERMISSION_GRANTED) {
            miss.add(Manifest.permission.BLUETOOTH_SCAN);
        }
        return miss.toArray(new String[0]);
    }

    private void requestBluetoothPermissionIfNeeded() {
        String[] miss = missingBluetoothPermissions();
        if (miss.length > 0) requestPermissions(miss, REQ_BLUETOOTH);
    }

    /** 供 JS 桥调用：页面点「重新授权」时再次弹系统授权框。 */
    public void askBluetoothPermissions() {
        runOnUiThread(new Runnable() {
            @Override
            public void run() {
                String[] miss = missingBluetoothPermissions();
                if (miss.length == 0) {
                    Toast.makeText(MainActivity.this, "蓝牙权限已授予 · 可重新打印",
                            Toast.LENGTH_SHORT).show();
                    return;
                }
                requestPermissions(miss, REQ_BLUETOOTH);
                Toast.makeText(MainActivity.this,
                        "若系统未弹出授权框，请点「去系统设置」手动开启「附近的设备」",
                        Toast.LENGTH_LONG).show();
            }
        });
    }

    /** 用户曾勾选「不再询问」时，系统授权框不会再弹，直接打开本应用权限页。 */
    public void openPermissionSettings() {
        runOnUiThread(new Runnable() {
            @Override
            public void run() {
                try {
                    Intent i = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                            Uri.parse("package:" + getPackageName()));
                    i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    startActivity(i);
                } catch (Exception ignored) { }
            }
        });
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(requestCode, permissions, results);
        if (requestCode == REQ_BLUETOOTH) {
            boolean all = results.length > 0;
            for (int r : results) {
                if (r != PackageManager.PERMISSION_GRANTED) all = false;
            }
            Toast.makeText(this,
                    all ? "蓝牙权限已授予 · 可重新打印"
                        : "蓝牙权限未授予 · 可在蓝牙弹层点「重新授权」或「去系统设置」",
                    Toast.LENGTH_LONG).show();
        }
        // 授权后不重载页面：桥是常驻对象，下次 scan()/send() 会重新读取权限状态
    }

    @Override
    public boolean onKeyDown(int keyCode, KeyEvent event) {
        if (keyCode == KeyEvent.KEYCODE_BACK && web != null && web.canGoBack()) {
            web.goBack();
            return true;
        }
        return super.onKeyDown(keyCode, event);
    }
}
