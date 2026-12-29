package com.boming.glasses;

import android.Manifest;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothSocket;
import android.content.Context;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.ParcelUuid;
import android.util.Base64;
import android.webkit.JavascriptInterface;

import java.io.IOException;
import java.io.OutputStream;
import java.lang.reflect.Method;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;

/**
 * JS 桥 window.NativePrint —— 把 ESC/POS 字节流真正写进热敏打印机。
 *
 * 两条物理通道（都是 Socket，不是 UI 模拟）：
 *   1) WiFi / 网口打印机：java.net.Socket(host, 9100)，裸 TCP 写 ESC/POS
 *   2) 经典蓝牙打印机：BluetoothSocket / RFCOMM SPP（UUID 00001101-...）
 *
 * 前端契约（index.html 的 escposSend）：
 *   window.NativePrint.configure(JSON)  -> "{\"ok\":true,...}"
 *   window.NativePrint.scan()           -> 已配对蓝牙设备 JSON
 *   window.NativePrint.status()         -> 当前目标 / 权限状态
 *   window.NativePrint.send(base64)     -> "{\"ok\":true/false,...}"，同步返回结果
 *   window.NativePrint.sendHex(hex)     -> 调试用
 *
 * 任何失败（未配置目标、无权限、连不上、超时、写失败）都返回 ok:false + reason，
 * 绝不返回「已发送」。页面据此决定是否把订单标记为已打印。
 */
public class NativePrint {

    private static final UUID SPP_UUID =
            UUID.fromString("00001101-0000-1000-8000-00805F9B34FB");
    private static final int CONNECT_TIMEOUT_MS = 5000;
    private static final int WRITE_TIMEOUT_MS = 5000;
    /**
     * 整次 send 的上限。发送要按链路节拍分块 + 排水；断线重连预算约 20s；
     * 单张 58mm 小票约 0.7~1s，5 联 80mm 长票最坏约 7~8s，取 45s 留足余量。
     */
    private static final int TOTAL_TIMEOUT_S = 45;

    /* ==================== 连接保活复用 + 断线退避重连（修复「打一张后第二张打不出来」） ====================
     * 现象：同一台打印机第一张正常出票，紧接着补打 / 再打第二张失败并弹回蓝牙设备页；
     *       连接诊断显示「通道条件正常」且没有「上次原始错误」——这是 bt-connect-timeout 的特征：
     *       sock.connect() 卡到 4 秒超时后被放弃（该分支旧实现没写 lastError）。
     * 原因：上一单打完就 close() 把 RFCOMM 连接拆掉，而廉价蓝牙模块（含 80mm 机型）在
     *       「上一张还在出纸 / 刚断开、通道尚未释放」的窗口里不会立刻重新接受 SPP 连接，
     *       1~3 秒内 connect() 一直挂起；旧实现只连一次、4 秒超时即判失败，第二张就永远打不出来。
     * 方案：
     *   1) 短时保活复用：打印成功后不立即断开，把连接留 BT_KEEPALIVE_MS；保活窗口内的第二张、
     *      第三张直接走同一条连接写字节，完全绕开「断开→重连」和模块占用的窗口。
     *   2) 断线重建 + 退避重试：超窗 / 换目标 / 复用写入失败时重新建链，在 CONNECT_BUDGET_MS 预算内
     *      轮换「标准 SPP / insecure SPP / 反射 channel 1」多轮重试，吸收打印机出纸收尾的等待时间。
     *   3) 连接状态进 status() / diagnose() 的 link 字段，便于确认当前是复用连接还是已断开。
     */
    private static final long BT_KEEPALIVE_MS = 120_000L;   // 蓝牙连接空闲保活 2 分钟
    private static final long WIFI_KEEPALIVE_MS = 30_000L;  // 网口连接空闲保活 30 秒
    private static final long CONNECT_BUDGET_MS = 20_000L;  // 一次 send 的建链总预算（含重试间隔）
    private static final int[] BT_BACKOFF_MS = {0, 300, 700, 1200, 1800};
    private static final int[] BT_SOCKET_VARIANTS = {0, 1, 2, 1, 2}; // 0 标准 / 1 insecure / 2 反射 channel 1
    private static final long BT_SETTLE_MS = 60;            // 刚建链后给蓝牙模块一点准备时间

    /* ==================== 发送节流 + 排水（修复「小票只打一半」） ====================
     * 旧实现：out.write(data) 把整张票一次塞进 Socket → sleep(80) → close()。
     *   1) BluetoothSocket.close() 会丢弃还没真正发上链路的发送队列数据；80ms 只够发走
     *      半张小票，后半段（镜架/镜片/原价/实收/页脚）直接消失，补打时又忽长忽短。
     *   2) 整包瞬间灌进去，还会超出廉价打印机蓝牙模块 / 串口桥的小接收缓冲，同样丢尾字节。
     * 现在：按 64 字节小块写入并 flush，按链路节拍留间隔；整包写完后按「最慢链路」估算
     * 排水时间，等字节确实离开手机（或 TCP 已被打印机确认）再关 Socket；多联之间留出纸间隔。
     * 页面拿到 ok:true 时，整张票的字节已经完整交给打印机，不会再出现纸面半途而废。
     */
    private static final int CHUNK_BYTES = 64;
    private static final long BT_PACE_MS_PER_CHUNK = 20;      // 蓝牙：约 3.2 KB/s 均匀喂入
    private static final long WIFI_PACE_MS_PER_CHUNK = 3;     // 网口：约 21 KB/s
    private static final double BT_DRAIN_MS_PER_BYTE = 0.5;   // 蓝牙排水估算：按 ≥ 2 KB/s 的悲观链路
    private static final double WIFI_DRAIN_MS_PER_BYTE = 0.1;
    private static final long MIN_DRAIN_MS = 500;             // 最小排水等待，覆盖连接间隔 / 重传
    private static final long WIFI_MIN_DRAIN_MS = 250;
    private static final long COPY_GAP_MS = 250;              // 多联之间让打印头把上一联吐完

    private final Context ctx;
    private final MainActivity activity;
    private final ExecutorService pool = Executors.newCachedThreadPool(r -> {
        Thread t = new Thread(r, "native-print");
        t.setDaemon(true);
        return t;
    });

    private volatile Config cfg = new Config();
    private volatile String lastError = "";

    /* 保活复用的活连接（所有读写都在 ioLock 内进行，同一时刻只允许一次发送） */
    private final Object ioLock = new Object();
    private BluetoothSocket liveBt = null;
    private String liveBtMac = "";
    private long liveBtAt = 0L;
    private Socket liveWifi = null;
    private String liveWifiKey = "";
    private long liveWifiAt = 0L;

    NativePrint(MainActivity activity) {
        this.activity = activity;
        this.ctx = activity.getApplicationContext();
    }

    /** 当前打印目标。前端每次打印前用 configure() 覆盖。 */
    private static class Config {
        String mode = "wifi";
        String host = "";
        int port = 9100;
        String mac = "";
        String name = "";
    }

    /* ==================== JS 桥 ==================== */

    @JavascriptInterface
    public String status() {
        Config c = cfg;
        boolean connectOk = hasConnectPermission();
        boolean scanOk = hasScanPermission();
        BluetoothAdapter a = BluetoothAdapter.getDefaultAdapter();
        boolean btReady = connectOk && a != null && a.isEnabled();
        String link;
        synchronized (ioLock) {
            if ("bluetooth".equals(c.mode)) {
                link = liveBt != null && liveBt.isConnected() ? "bt-connected" : "bt-idle";
            } else {
                link = liveWifi != null && liveWifi.isConnected() && !liveWifi.isClosed()
                        ? "wifi-connected" : "wifi-idle";
            }
        }
        return "{\"ok\":true,\"version\":\"1.4\""
                + ",\"link\":" + q(link)
                + ",\"mode\":" + q(c.mode)
                + ",\"target\":" + q(target(c))
                + ",\"host\":" + q(c.host)
                + ",\"port\":" + c.port
                + ",\"mac\":" + q(c.mac)
                + ",\"name\":" + q(c.name)
                + ",\"permission\":" + connectOk
                + ",\"scanPermission\":" + scanOk
                + ",\"missing\":" + q(missingPermissions())
                + ",\"adapterOn\":" + (a != null && a.isEnabled())
                + ",\"bonded\":" + bondedCount()
                + ",\"bluetoothReady\":" + btReady
                + ",\"lastError\":" + q(lastError)
                + "}";
    }

    /**
     * 连接诊断：把「连不上」拆成可判读的事实，而不是笼统提示「开机/配对/距离」。
     * 关键用途：识别 Paperang / 喵喵机等便携口袋机——它们没有 SPP 服务或走私有协议，
     * 根本不吃 ESC/POS，不能用标准 58mm 小票机的指令去打。
     */
    @JavascriptInterface
    public String diagnose() {
        Config c = cfg;
        BluetoothAdapter a = BluetoothAdapter.getDefaultAdapter();
        boolean paired = false, spp = false;
        String type = "unknown", uuids = "";
        if (a != null && hasConnectPermission() && !c.mac.isEmpty() && "bluetooth".equals(c.mode)) {
            try {
                BluetoothDevice d = a.getRemoteDevice(c.mac);
                paired = d.getBondState() == BluetoothDevice.BOND_BONDED;
                int t = d.getType();
                type = t == BluetoothDevice.DEVICE_TYPE_LE ? "le-only"
                        : t == BluetoothDevice.DEVICE_TYPE_DUAL ? "dual"
                        : t == BluetoothDevice.DEVICE_TYPE_CLASSIC ? "classic" : "unknown";
                ParcelUuid[] us = d.getUuids();
                StringBuilder ul = new StringBuilder();
                if (us != null) {
                    for (ParcelUuid u : us) {
                        if (ul.length() > 0) ul.append(",");
                        ul.append(u.toString());
                        if (u.getUuid().equals(SPP_UUID)) spp = true;
                    }
                }
                uuids = ul.toString();
            } catch (SecurityException e) {
                lastError = "diagnose denied: " + e.getMessage();
            } catch (Exception e) {
                lastError = "diagnose: " + e.getMessage();
            }
        }
        String link;
        synchronized (ioLock) {
            link = liveBt != null && liveBt.isConnected() ? "bt-connected" : "bt-idle";
        }
        return "{\"ok\":true"
                + ",\"link\":" + q(link)
                + ",\"adapter\":" + q(a == null ? "none" : (a.isEnabled() ? "on" : "off"))
                + ",\"connect\":" + hasConnectPermission()
                + ",\"scan\":" + hasScanPermission()
                + ",\"missing\":" + q(missingPermissions())
                + ",\"bonded\":" + bondedCount()
                + ",\"mode\":" + q(c.mode)
                + ",\"mac\":" + q(c.mac)
                + ",\"name\":" + q(c.name)
                + ",\"paired\":" + paired
                + ",\"deviceType\":" + q(type)
                + ",\"sppUuid\":" + spp
                + ",\"uuids\":" + q(uuids)
                + ",\"proprietary\":" + isKnownProprietary(c.name)
                + ",\"lastError\":" + q(lastError)
                + "}";
    }

    /**
     * 配置目标。支持：
     *   {"mode":"wifi","dev":"192.168.1.23:9100"}
     *   {"mode":"wifi","host":"192.168.1.23","port":9100}
     *   {"mode":"bluetooth","mac":"AA:BB:CC:DD:EE:FF","name":"CP-58 热敏"}
     */
    @JavascriptInterface
    public String configure(String json) {
        try {
            String s = json == null ? "{}" : json.trim();
            Config c = new Config();
            c.mode = opt(s, "mode");
            if (c.mode.isEmpty()) c.mode = cfg.mode;
            c.host = opt(s, "host");
            c.mac = opt(s, "mac");
            c.name = opt(s, "name");
            String port = opt(s, "port");
            if (!port.isEmpty()) {
                try { c.port = Integer.parseInt(port); } catch (NumberFormatException ignored) { }
            }
            String dev = opt(s, "dev");
            if (!dev.isEmpty()) parseEndpoint(dev, c);
            if (!"wifi".equals(c.mode) && !"bluetooth".equals(c.mode)) c.mode = "wifi";
            cfg = c;
            return json(true, "configured", c, 0);
        } catch (Exception e) {
            lastError = String.valueOf(e.getMessage());
            return json(false, "bad-config: " + lastError, cfg, 0);
        }
    }

    /** 返回系统里已配对的蓝牙设备（不扫描新设备，因此不需要定位权限）。 */
    @JavascriptInterface
    public String scan() {
        StringBuilder b = new StringBuilder("{\"ok\":true,\"permission\":")
                .append(hasConnectPermission())
                .append(",\"scanPermission\":").append(hasScanPermission())
                .append(",\"missing\":").append(q(missingPermissions()))
                .append(",\"devices\":[");
        boolean first = true;
        if (hasConnectPermission()) {
            BluetoothAdapter a = BluetoothAdapter.getDefaultAdapter();
            if (a != null) {
                try {
                    Set<BluetoothDevice> bonded = a.getBondedDevices();
                    if (bonded != null) {
                        for (BluetoothDevice d : bonded) {
                            String n = d.getName() == null ? "" : d.getName();
                            String m = d.getAddress() == null ? "" : d.getAddress();
                            if (!first) b.append(',');
                            first = false;
                            b.append("{\"name\":").append(q(n))
                                    .append(",\"mac\":").append(q(m))
                                    .append(",\"paired\":true}");
                        }
                    }
                } catch (SecurityException e) {
                    lastError = "scan denied: " + e.getMessage();
                }
            }
        }
        return b.append("],\"lastError\":").append(q(lastError)).append("}").toString();
    }

    /** 页面点「重新授权」：再次弹系统权限框，并返回当前权限状态供页面刷新提示。 */
    @JavascriptInterface
    public String requestPermission() {
        if (activity != null) activity.askBluetoothPermissions();
        return "{\"ok\":true"
                + ",\"needed\":" + (!hasConnectPermission() || !hasScanPermission())
                + ",\"connect\":" + hasConnectPermission()
                + ",\"scan\":" + hasScanPermission()
                + ",\"missing\":" + q(missingPermissions()) + "}";
    }

    /** 页面点「去系统设置」：应对用户勾过「不再询问」、系统不再弹授权框的情况。 */
    @JavascriptInterface
    public void openSettings() {
        if (activity != null) activity.openPermissionSettings();
    }

    /** 核心：发送 ESC/POS 字节流。payload 为 base64 字符串（也兼容 hex: / 逗号十进制串）。 */
    @JavascriptInterface
    public String send(String payload) {
        return sendCopies(payload, 1);
    }

    @JavascriptInterface
    public String sendHex(String hex) {
        return sendCopies("hex:" + (hex == null ? "" : hex), 1);
    }

    @JavascriptInterface
    public String sendCopies(String payload, int copies) {
        final byte[] data;
        try {
            data = decodePayload(payload);
        } catch (Exception e) {
            return json(false, "bad-payload: " + e.getMessage(), cfg, 0);
        }
        if (data == null || data.length == 0) return json(false, "empty-payload", cfg, 0);
        final int n = Math.max(1, Math.min(5, copies));
        final Config c = cfg;

        Future<String> f = pool.submit(new Callable<String>() {
            @Override
            public String call() {
                // 串行化发送：保活连接状态与写入必须独占，避免连续点击时两条线程抢同一 Socket
                synchronized (ioLock) {
                    try {
                        return "bluetooth".equals(c.mode)
                                ? transmitBluetooth(c, data, n)
                                : transmitWifi(c, data, n);
                    } catch (SecurityException se) {
                        // 任何遗漏的蓝牙/位置权限都收敛成统一 reason，不把系统英文异常抛给页面
                        lastError = "bluetooth-permission-denied";
                        return json(false, "bluetooth-permission-denied", c, 0);
                    } catch (Exception e) {
                        lastError = e.getMessage() == null ? e.toString() : e.getMessage();
                        return json(false, lastError, c, 0);
                    }
                }
            }
        });
        try {
            String r = f.get(TOTAL_TIMEOUT_S, TimeUnit.SECONDS);
            lastError = "";
            return r;
        } catch (Exception e) {
            f.cancel(true);
            lastError = "timeout";
            return json(false, "timeout", c, 0);
        }
    }

    /* ==================== 物理发送 ==================== */

    /** WiFi / 网口打印机：裸 TCP 到 9100（JetDirect / ESC-POS raw），短时保活 + 断线重连。 */
    private String transmitWifi(Config c, byte[] data, int copies) throws IOException {
        if (c.host == null || c.host.isEmpty()) return json(false, "no-host", c, 0);
        final String key = c.host + ":" + c.port;

        // 1) 保活窗口内的连接直接复用（TCP 打印机常在出票后关闭连接，复用写失败会自动重建）
        Socket s = null;
        if (liveWifi != null) {
            if (key.equals(liveWifiKey)
                    && System.currentTimeMillis() - liveWifiAt <= WIFI_KEEPALIVE_MS
                    && liveWifi.isConnected() && !liveWifi.isClosed()) {
                s = liveWifi;
            } else {
                closeLiveWifi();
            }
        }
        if (s != null) {
            try {
                writeCopies(s.getOutputStream(), data, copies,
                        WIFI_PACE_MS_PER_CHUNK, WIFI_DRAIN_MS_PER_BYTE, WIFI_MIN_DRAIN_MS);
                liveWifiAt = System.currentTimeMillis();
                lastError = "";
                return json(true, "sent", c, data.length * copies);
            } catch (IOException e) {
                if (liveWifi == s) closeLiveWifi();
                s = null;
            }
        }

        // 2) 新建连接：最多 3 次，间隔 400 / 800ms，吸收打印机刚出完票 / 网络抖动
        IOException err = null;
        for (int attempt = 0; attempt < 3 && s == null; attempt++) {
            if (attempt > 0) sleepQuietly(attempt * 400L);
            Socket t = new Socket();
            try {
                t.connect(new InetSocketAddress(c.host, c.port), CONNECT_TIMEOUT_MS);
                t.setSoTimeout(WRITE_TIMEOUT_MS);
                // 小块直发 + 关闭时 SO_LINGER 等内核把剩余字节发完并被对端确认
                t.setTcpNoDelay(true);
                t.setSoLinger(true, 2);
                t.setKeepAlive(true);
                s = t;
            } catch (IOException e) {
                err = e;
                try { t.close(); } catch (IOException ignored) { }
            }
        }
        if (s == null) throw err != null ? err : new IOException("wifi-connect-failed");

        try {
            writeCopies(s.getOutputStream(), data, copies,
                    WIFI_PACE_MS_PER_CHUNK, WIFI_DRAIN_MS_PER_BYTE, WIFI_MIN_DRAIN_MS);
            closeLiveWifi();
            liveWifi = s;
            liveWifiKey = key;
            liveWifiAt = System.currentTimeMillis();
            lastError = "";
            return json(true, "sent", c, data.length * copies);
        } catch (IOException e) {
            try { s.close(); } catch (IOException ignored) { }
            lastError = "wifi-write-failed: " + e.getMessage();
            return json(false, "wifi-write-failed", c, 0);
        }
    }

    /** 经典蓝牙 SPP/RFCOMM：标准 ESC/POS 热敏小票机；短时保活复用 + 断线退避重连。 */
    private String transmitBluetooth(Config c, byte[] data, int copies) throws IOException {
        if (c.mac == null || c.mac.isEmpty()) return json(false, "no-mac", c, 0);
        if (!hasConnectPermission()) return json(false, "bluetooth-permission-denied", c, 0);
        BluetoothAdapter adapter = BluetoothAdapter.getDefaultAdapter();
        if (adapter == null) return json(false, "no-bluetooth-adapter", c, 0);
        if (!adapter.isEnabled()) return json(false, "bt-adapter-off", c, 0);
        // isDiscovering() / cancelDiscovery() 在 Android 12+ 属于扫描类 API，需 BLUETOOTH_SCAN。
        // 连接「已配对」设备根本不需要扫描：没有 SCAN 权限时整段跳过，绝不触碰扫描类 API。
        if (hasScanPermission()) {
            try {
                if (adapter.isDiscovering()) adapter.cancelDiscovery();
            } catch (SecurityException ignored) { }
        }

        BluetoothDevice dev;
        try { dev = adapter.getRemoteDevice(c.mac); }
        catch (IllegalArgumentException e) { return json(false, "bt-bad-mac", c, 0); }
        if (dev.getBondState() != BluetoothDevice.BOND_BONDED)
            return json(false, "bt-not-paired", c, 0);

        // 喵喵机 Paperang P1 / 咕咕机 / PeriPage / 印先森 等口袋机走厂商私有帧协议
        // （或 BLE GATT），不是 ESC/POS。即使 SPP 侥幸连上，写标准指令也不会出纸，
        // 更不能返回 ok:true 让页面把订单误标为「已打印」。
        String devName = "";
        try { devName = dev.getName() == null ? "" : dev.getName(); }
        catch (SecurityException ignored) { }
        if (isKnownProprietary(c.name) || isKnownProprietary(devName))
            return json(false, "unsupported-protocol:" + c.name, c, 0);

        // ---- 1) 保活复用：连续补打直接走上一次仍然活着的 SPP 连接 ----
        // 不拆连接就不会撞上「上一张还在出纸 / 刚断开、模块还没释放 RFCOMM 通道」的窗口。
        BluetoothSocket sock = null;
        if (liveBt != null) {
            if (c.mac.equalsIgnoreCase(liveBtMac)
                    && System.currentTimeMillis() - liveBtAt <= BT_KEEPALIVE_MS
                    && liveBt.isConnected()) {
                sock = liveBt;
            } else {
                closeLiveBt();
            }
        }
        if (sock != null) {
            try {
                writeCopies(sock.getOutputStream(), data, copies,
                        BT_PACE_MS_PER_CHUNK, BT_DRAIN_MS_PER_BYTE, MIN_DRAIN_MS);
                liveBtAt = System.currentTimeMillis();
                lastError = "";
                return json(true, "sent", c, data.length * copies);
            } catch (IOException e) {
                // 复用连接已失效（打印机断电 / 走出范围 / 被官方 App 抢连）：丢弃后重建
                if (liveBt == sock) closeLiveBt();
                sock = null;
            }
        }

        // ---- 2) 新建连接：退避重试 + 轮换 socket 类型，吸收模块出纸收尾的等待 ----
        long deadline = System.currentTimeMillis() + CONNECT_BUDGET_MS;
        IOException connErr = null;
        int attempts = 0;
        for (int i = 0; i < BT_BACKOFF_MS.length; i++) {
            if (BT_BACKOFF_MS[i] > 0) sleepQuietly(BT_BACKOFF_MS[i]);
            long remain = deadline - System.currentTimeMillis();
            if (remain <= 0) break;
            attempts++;
            int variant = BT_SOCKET_VARIANTS[i % BT_SOCKET_VARIANTS.length];
            BluetoothSocket attemptSock = null;
            try {
                attemptSock = openSocket(dev, variant);
                if (connectWithin(attemptSock, (int) Math.min(CONNECT_TIMEOUT_MS, remain))) {
                    sleepQuietly(BT_SETTLE_MS);
                    sock = attemptSock;
                    break;
                }
                closeQuietly(attemptSock);
                connErr = new IOException("connect timeout");
            } catch (IOException e) {
                connErr = e;
                closeQuietly(attemptSock);
            }
        }
        if (sock == null) {
            String reason = classifyConnectError(connErr);
            String raw = connErr == null || connErr.getMessage() == null ? "" : connErr.getMessage();
            lastError = reason + " (attempts=" + attempts + ")"
                    + (raw.isEmpty() ? "" : " | " + raw);
            return json(false, reason, c, 0);
        }

        // ---- 3) 写字节：写完不清连接，留给下一次「补打 / 再打一张」直接复用 ----
        try {
            OutputStream out = sock.getOutputStream();
            writeCopies(out, data, copies, BT_PACE_MS_PER_CHUNK, BT_DRAIN_MS_PER_BYTE, MIN_DRAIN_MS);
            closeLiveBt();
            liveBt = sock;
            liveBtMac = c.mac;
            liveBtAt = System.currentTimeMillis();
            lastError = "";
            return json(true, "sent", c, data.length * copies);
        } catch (IOException e) {
            closeQuietly(sock);
            lastError = "bt-write-failed: " + e.getMessage();
            return json(false, "bt-write-failed", c, 0);
        }
    }

    /** 写 1~5 联；每联内部走 pacedWrite，联与联之间留出纸间隔。 */
    private static void writeCopies(OutputStream out, byte[] data, int copies,
                                    long paceMsPerChunk, double drainMsPerByte, long minDrainMs)
            throws IOException {
        for (int i = 0; i < copies; i++) {
            // 分块写入 + 排水等待：字节全部离开手机发射队列后才算这一联发完，
            // 彻底杜绝旧版「write 完睡 80ms 就 close → 小票后半段被丢」的截断。
            pacedWrite(out, data, paceMsPerChunk, drainMsPerByte, minDrainMs);
            if (i + 1 < copies) sleepQuietly(COPY_GAP_MS);
        }
    }

    /** 关闭并清空蓝牙保活连接（调用方必须持有 ioLock）。 */
    private void closeLiveBt() {
        BluetoothSocket s = liveBt;
        liveBt = null;
        liveBtMac = "";
        liveBtAt = 0L;
        closeQuietly(s);
    }

    /** 关闭并清空网口保活连接（调用方必须持有 ioLock）。 */
    private void closeLiveWifi() {
        Socket s = liveWifi;
        liveWifi = null;
        liveWifiKey = "";
        liveWifiAt = 0L;
        if (s != null) try { s.close(); } catch (IOException ignored) { }
    }

    /**
     * 分块写入 + 排水等待。
     * 写入阶段按 chunk 切分并 flush，块间按链路节拍休眠，避免瞬间灌满蓝牙发送队列 / 打印机串口缓冲；
     * 排水阶段保证从开始写入算起至少经过「字节数 × 每字节排水毫秒」且不低于最小等待，
     * 让最后一个字节也真正发上链路后再关闭 Socket。
     */
    private static void pacedWrite(OutputStream out, byte[] data, long paceMsPerChunk,
                                   double drainMsPerByte, long minDrainMs) throws IOException {
        long started = System.nanoTime();
        for (int off = 0; off < data.length; off += CHUNK_BYTES) {
            int n = Math.min(CHUNK_BYTES, data.length - off);
            out.write(data, off, n);
            out.flush();
            if (off + n < data.length && paceMsPerChunk > 0) sleepQuietly(paceMsPerChunk);
        }
        long needMs = Math.max(minDrainMs, (long) Math.ceil(data.length * drainMsPerByte));
        long elapsedMs = (System.nanoTime() - started) / 1_000_000L;
        if (elapsedMs < needMs) sleepQuietly(needMs - elapsedMs);
    }

    private static void sleepQuietly(long ms) {
        if (ms <= 0) return;
        try { Thread.sleep(ms); }
        catch (InterruptedException e) { Thread.currentThread().interrupt(); }
    }

    /** 标准 SPP → insecure SPP → 反射 createRfcommSocket(1)（绕过 SDP）。 */
    private BluetoothSocket openSocket(BluetoothDevice dev, int attempt) throws IOException {
        try {
            if (attempt == 0) return dev.createRfcommSocketToServiceRecord(SPP_UUID);
            if (attempt == 1) return dev.createInsecureRfcommSocketToServiceRecord(SPP_UUID);
            Method m = dev.getClass().getMethod("createRfcommSocket", int.class);
            return (BluetoothSocket) m.invoke(dev, 1);
        } catch (IOException e) {
            throw e;
        } catch (Exception e) {
            throw new IOException("fallback socket: " + e.getMessage());
        }
    }

    private boolean connectWithin(final BluetoothSocket sock, int timeoutMs) throws IOException {
        final IOException[] err = new IOException[1];
        Thread t = new Thread(new Runnable() {
            @Override public void run() {
                try { sock.connect(); } catch (IOException e) { err[0] = e; }
            }
        }, "bt-connect");
        t.setDaemon(true);
        t.start();
        try { t.join(timeoutMs); }
        catch (InterruptedException e) { Thread.currentThread().interrupt(); }
        if (t.isAlive()) { closeQuietly(sock); return false; }
        if (err[0] != null) throw err[0];
        return true;
    }

    /** 把原始 IOException 归类成页面能给出可操作建议的 reason。 */
    private static String classifyConnectError(IOException e) {
        String m = e == null || e.getMessage() == null ? "" : e.getMessage().toLowerCase();
        if (m.contains("service discovery") || m.contains("service not found")
                || m.contains("no suitable") || m.contains("sdp") || m.contains("possibly"))
            return "bt-spp-unavailable";
        if (m.contains("refused") || m.contains("connection reset") || m.contains("socket closed"))
            return "bt-connect-refused";
        if (m.contains("timeout") || m.contains("timed out")) return "bt-connect-timeout";
        return "bt-connect-failed";
    }

    private static void closeQuietly(BluetoothSocket s) {
        if (s != null) try { s.close(); } catch (IOException ignored) { }
    }

    private int bondedCount() {
        if (!hasConnectPermission()) return -1;
        BluetoothAdapter a = BluetoothAdapter.getDefaultAdapter();
        if (a == null) return -1;
        try {
            Set<BluetoothDevice> s = a.getBondedDevices();
            return s == null ? 0 : s.size();
        } catch (SecurityException e) { return -1; }
    }

    /** 已知「私有协议口袋打印机」名单：它们不是 ESC/POS 58mm 小票机。 */
    private static boolean isKnownProprietary(String name) {
        if (name == null) return false;
        String n = name.toLowerCase().replace(" ", "");
        String[] keys = {"paperang", "喵喵机", "miaomiaoji", "peripage", "咕咕机",
                "印先森", "catprinter", "gb01", "gb02", "mx05", "phomemo",
                "memobird", "口袋打印机", "pocketprinter"};
        for (String k : keys) if (n.contains(k)) return true;
        return false;
    }

    /* ==================== 工具 ==================== */

    private boolean hasConnectPermission() {
        if (Build.VERSION.SDK_INT < 31) return true;   // 旧版靠清单里的 BLUETOOTH 权限
        return ctx.checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT)
                == PackageManager.PERMISSION_GRANTED;
    }

    /** Android 12+：isDiscovering / cancelDiscovery / startDiscovery 需要 BLUETOOTH_SCAN。 */
    private boolean hasScanPermission() {
        if (Build.VERSION.SDK_INT < 31) return true;   // 旧版靠清单里的 BLUETOOTH_ADMIN
        return ctx.checkSelfPermission(Manifest.permission.BLUETOOTH_SCAN)
                == PackageManager.PERMISSION_GRANTED;
    }

    /** 供前端诊断展示的缺失权限名，空串表示齐全。 */
    private String missingPermissions() {
        if (Build.VERSION.SDK_INT < 31) return "";
        StringBuilder b = new StringBuilder();
        if (!hasConnectPermission()) b.append("BLUETOOTH_CONNECT");
        if (!hasScanPermission()) {
            if (b.length() > 0) b.append(",");
            b.append("BLUETOOTH_SCAN");
        }
        return b.toString();
    }

    private static void parseEndpoint(String dev, Config c) {
        String d = dev.trim();
        if (d.matches("^([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$")) {
            c.mode = "bluetooth";
            c.mac = d;
            return;
        }
        int p = d.lastIndexOf(':');
        if (p > 0) {
            c.host = d.substring(0, p);
            try { c.port = Integer.parseInt(d.substring(p + 1)); }
            catch (NumberFormatException ignored) { }
        } else {
            c.host = d;
        }
        c.mode = "wifi";
    }

    private static byte[] decodePayload(String payload) {
        String s = payload == null ? "" : payload.trim();
        if (s.startsWith("base64:")) s = s.substring(7).trim();
        if (s.startsWith("hex:")) return fromHex(s.substring(4));
        // 兼容某些 WebView 把 Uint8Array 隐式转成 "27,64,..." 的情况
        if (s.matches("^[0-9]+(,[0-9]+)+$")) {
            String[] parts = s.split(",");
            byte[] b = new byte[parts.length];
            for (int i = 0; i < parts.length; i++) b[i] = (byte) (Integer.parseInt(parts[i]) & 0xFF);
            return b;
        }
        String norm = s.replaceAll("\\s", "").replace('-', '+').replace('_', '/');
        while (norm.length() % 4 != 0) norm += "=";
        return Base64.decode(norm, Base64.DEFAULT);
    }

    private static byte[] fromHex(String s) {
        String t = s.replaceAll("[^0-9A-Fa-f]", "");
        if (t.length() % 2 != 0) throw new IllegalArgumentException("odd hex length");
        byte[] out = new byte[t.length() / 2];
        for (int i = 0; i < out.length; i++)
            out[i] = (byte) Integer.parseInt(t.substring(2 * i, 2 * i + 2), 16);
        return out;
    }

    private static String target(Config c) {
        if (c == null) return "";
        if ("bluetooth".equals(c.mode)) return c.mac.isEmpty() ? "(no mac)" : c.mac;
        return c.host.isEmpty() ? "(no host)" : c.host + ":" + c.port;
    }

    private static String json(boolean ok, String reason, Config c, int bytes) {
        String mode = c == null ? "" : c.mode;
        return "{\"ok\":" + ok
                + ",\"reason\":" + q(reason)
                + ",\"mode\":" + q(mode)
                + ",\"target\":" + q(target(c))
                + ",\"bytes\":" + bytes
                + ",\"transport\":" + q("bluetooth".equals(mode)
                        ? "BluetoothSocket/SPP" : "java.net.Socket/9100")
                + "}";
    }

    private static String q(String s) { return "\"" + esc(s) + "\""; }

    private static String esc(String s) {
        if (s == null) return "";
        StringBuilder b = new StringBuilder();
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            switch (c) {
                case '"': b.append("\\\""); break;
                case '\\': b.append("\\\\"); break;
                case '\n': b.append("\\n"); break;
                case '\r': b.append("\\r"); break;
                case '\t': b.append("\\t"); break;
                default:
                    if (c < 0x20) b.append(String.format("\\u%04x", (int) c));
                    else b.append(c);
            }
        }
        return b.toString();
    }

    /** 极简 JSON 取值（只解析 configure 用到的扁平字符串 / 数字字段）。 */
    private static String opt(String json, String key) {
        int i = json.indexOf("\"" + key + "\"");
        if (i < 0) return "";
        i = json.indexOf(':', i + key.length() + 2);
        if (i < 0) return "";
        i++;
        while (i < json.length() && Character.isWhitespace(json.charAt(i))) i++;
        if (i >= json.length()) return "";
        if (json.charAt(i) == '"') {
            StringBuilder b = new StringBuilder();
            int j = i + 1;
            while (j < json.length()) {
                char c = json.charAt(j++);
                if (c == '"') break;
                if (c == '\\' && j < json.length()) {
                    char n = json.charAt(j++);
                    if (n == 'n') b.append('\n');
                    else if (n == 't') b.append('\t');
                    else if (n == 'r') b.append('\r');
                    else b.append(n);
                } else b.append(c);
            }
            return b.toString();
        }
        int j = i;
        while (j < json.length() && (Character.isDigit(json.charAt(j)) || json.charAt(j) == '-')) j++;
        return json.substring(i, j);
    }
}
