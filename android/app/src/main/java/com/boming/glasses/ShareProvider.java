package com.boming.glasses;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;

import java.io.File;
import java.io.FileNotFoundException;

/**
 * 极简文件共享 Provider（不依赖 androidx.core 的 FileProvider，工程保持零外部依赖）。
 *
 * 只读缓存目录 cache/share/ 下的文件，供系统分享面板、微信、QQ、邮件客户端通过
 * content://com.boming.glasses.share/<文件名> 读取导出文件。
 * 不导出（exported=false），仅通过 Intent 的 FLAG_GRANT_READ_URI_PERMISSION 临时授权。
 */
public class ShareProvider extends ContentProvider {

    public static String authority(android.content.Context ctx) {
        return ctx.getPackageName() + ".share";
    }

    private File baseDir() {
        File d = new File(getContext().getCacheDir(), "share");
        if (!d.exists()) d.mkdirs();
        return d;
    }

    /** 取路径最后一段作为文件名，禁止越过缓存目录 */
    private File fileOf(Uri uri) {
        String name = uri.getLastPathSegment();
        if (name == null || name.isEmpty()) return null;
        name = new File(name).getName();
        if (name.isEmpty() || ".".equals(name) || "..".equals(name)) return null;
        return new File(baseDir(), name);
    }

    @Override
    public boolean onCreate() {
        return true;
    }

    @Override
    public String getType(Uri uri) {
        String name = uri.getLastPathSegment();
        if (name == null) return "*/*";
        String l = name.toLowerCase();
        if (l.endsWith(".xls")) return "application/vnd.ms-excel";
        if (l.endsWith(".csv")) return "text/csv";
        if (l.endsWith(".txt")) return "text/plain";
        if (l.endsWith(".json")) return "application/json";
        return "application/octet-stream";
    }

    @Override
    public Cursor query(Uri uri, String[] projection, String selection,
                        String[] selectionArgs, String sortOrder) {
        // 微信 / QQ / 邮件会查询 _display_name 和 _size 来显示文件名与大小
        MatrixCursor c = new MatrixCursor(new String[]{
                OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE, "_data"});
        File f = fileOf(uri);
        if (f != null && f.exists() && f.isFile()) {
            c.addRow(new Object[]{f.getName(), f.length(), f.getAbsolutePath()});
        }
        return c;
    }

    @Override
    public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        File f = fileOf(uri);
        if (f == null || !f.exists() || !f.isFile()) throw new FileNotFoundException("share file not found");
        return ParcelFileDescriptor.open(f, ParcelFileDescriptor.MODE_READ_ONLY);
    }

    @Override
    public Uri insert(Uri uri, ContentValues values) {
        return null;
    }

    @Override
    public int delete(Uri uri, String selection, String[] selectionArgs) {
        return 0;
    }

    @Override
    public int update(Uri uri, ContentValues values, String selection, String[] selectionArgs) {
        return 0;
    }
}
