package com.boming.glasses;

import android.webkit.JavascriptInterface;
import android.webkit.WebView;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Iterator;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ThreadFactory;

/**
 * 原生 HTTP 桥：页面里的大模型请求走这里直连，不受 WebView 跨域（CORS）限制。
 *
 * 异步接口（推荐，页面默认使用）：
 *   window.NativeHttp.postAsync(id, url, headersJson, body, timeoutMs)
 *   立即返回，不占用 WebView 的 JS 线程；请求在后台线程池执行，完成后通过
 *   window.__nhDone(id, raw) 把与同步接口相同格式的 JSON 字符串回传页面。
 *   （旧版同步 post() 会让 WebView 的 JS 线程一直等待请求结束，长耗时的大模型请求会让页面卡死。）
 *
 * 同步接口（保留兼容）：
 *   window.NativeHttp.post(url, headersJson, body, timeoutMs) -> 返回 JSON 字符串
 *
 * 返回 JSON：{ ok:true, status, body } 或 { ok:false, errorType:"network"|"timeout", error }
 */
public class NativeHttp {

    private final WebView webView;
    private final ExecutorService pool;

    public NativeHttp(WebView webView) {
        this.webView = webView;
        // 守护线程池：不在 JavaBridge 线程里做网络请求，也不阻止进程退出
        this.pool = Executors.newCachedThreadPool(new ThreadFactory() {
            @Override
            public Thread newThread(Runnable r) {
                Thread t = new Thread(r, "native-http");
                t.setDaemon(true);
                return t;
            }
        });
    }

    /** 异步 POST：立即返回，结果通过 window.__nhDone(id, raw) 回调页面 */
    @JavascriptInterface
    public void postAsync(final String id, final String url, final String headersJson,
                          final String body, final int timeoutMs) {
        if (id == null) return;
        try {
            pool.execute(new Runnable() {
                @Override
                public void run() {
                    String raw = postBlocking(url, headersJson, body, timeoutMs);
                    deliver(id, raw);
                }
            });
        } catch (Throwable e) {
            deliver(id, err("network", "后台线程不可用"));
        }
    }

    /** 同步 POST（旧接口，会阻塞 JS 线程，仅作兼容保留） */
    @JavascriptInterface
    public String post(String url, String headersJson, String body, int timeoutMs) {
        return postBlocking(url, headersJson, body, timeoutMs);
    }

    private void deliver(final String id, final String raw) {
        final WebView w = webView;
        if (w == null) return;
        try {
            w.post(new Runnable() {
                @Override
                public void run() {
                    try {
                        w.evaluateJavascript(
                                "window.__nhDone&&window.__nhDone(" + JSONObject.quote(id) + ","
                                        + JSONObject.quote(raw) + ");", null);
                    } catch (Throwable ignored) {
                    }
                }
            });
        } catch (Throwable ignored) {
        }
    }

    private String postBlocking(String url, String headersJson, String body, int timeoutMs) {
        HttpURLConnection conn = null;
        if (timeoutMs <= 0) timeoutMs = 20000;
        try {
            URL u = new URL(url);
            String proto = u.getProtocol();
            if (!"http".equalsIgnoreCase(proto) && !"https".equalsIgnoreCase(proto)) {
                return err("network", "仅支持 http / https 地址");
            }
            conn = (HttpURLConnection) u.openConnection();
            conn.setConnectTimeout(Math.min(timeoutMs, 20000));
            conn.setReadTimeout(timeoutMs);
            conn.setRequestMethod("POST");
            conn.setDoOutput(true);
            conn.setDoInput(true);
            conn.setUseCaches(false);
            conn.setInstanceFollowRedirects(false);
            if (headersJson != null && !headersJson.isEmpty()) {
                JSONObject h = new JSONObject(headersJson);
                Iterator<String> it = h.keys();
                while (it.hasNext()) {
                    String k = it.next();
                    conn.setRequestProperty(k, h.optString(k, ""));
                }
            }
            byte[] data = (body == null ? "" : body).getBytes(StandardCharsets.UTF_8);
            conn.setFixedLengthStreamingMode(data.length);
            OutputStream os = conn.getOutputStream();
            os.write(data);
            os.flush();
            os.close();

            int code = conn.getResponseCode();
            InputStream is = code >= 400 ? conn.getErrorStream() : conn.getInputStream();
            String text = "";
            if (is != null) {
                ByteArrayOutputStream bo = new ByteArrayOutputStream();
                byte[] buf = new byte[4096];
                int n;
                while ((n = is.read(buf)) > 0) bo.write(buf, 0, n);
                is.close();
                text = new String(bo.toByteArray(), StandardCharsets.UTF_8);
            }
            JSONObject out = new JSONObject();
            out.put("ok", true);
            out.put("status", code);
            out.put("body", text);
            String retryAfter = conn.getHeaderField("Retry-After");
            if (retryAfter != null && !retryAfter.isEmpty()) out.put("retryAfter", retryAfter);
            return out.toString();
        } catch (SocketTimeoutException e) {
            return err("timeout", "请求超时");
        } catch (Exception e) {
            String msg = e.getMessage();
            if (msg == null || msg.isEmpty()) msg = e.getClass().getSimpleName();
            return err("network", msg);
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private static String err(String type, String msg) {
        try {
            JSONObject o = new JSONObject();
            o.put("ok", false);
            o.put("errorType", type);
            o.put("error", msg);
            return o.toString();
        } catch (Exception e) {
            return "{\"ok\":false,\"errorType\":\"network\",\"error\":\"request failed\"}";
        }
    }
}
