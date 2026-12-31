# JS 桥：@JavascriptInterface 方法名必须保留，否则 window.NativePrint.* 全部失效
-keepattributes *Annotation*
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}

# Activity 由 AndroidManifest 引用，保留生命周期与 WebView 装载逻辑
-keep class com.boming.glasses.MainActivity { *; }

# AssetCrypto 的 native 方法名必须与 JNI 注册名（Java_com_boming_glasses_AssetCrypto_nDecode）一致
-keep class com.boming.glasses.AssetCrypto { *; }

# NativePrint 的类名允许被 R8 混淆（JS 侧注入名是字符串常量 "NativePrint"），
# 其 public 桥方法由上面的 @JavascriptInterface 规则保住。
-dontwarn com.boming.glasses.**
