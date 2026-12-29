# JS 桥：@JavascriptInterface 方法名必须保留，否则 window.NativePrint.* 全部失效
-keepattributes *Annotation*
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}

# Activity 由 AndroidManifest 引用，保留生命周期与 WebView 装载逻辑
-keep class com.boming.glasses.MainActivity { *; }

# NativePrint 的类名允许被 R8 混淆（JS 侧注入名是字符串常量 "NativePrint"），
# 其 public 桥方法由上面的 @JavascriptInterface 规则保住。
-dontwarn com.boming.glasses.**
