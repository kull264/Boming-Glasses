cmake_minimum_required(VERSION 3.22.1)
project(bmguard LANGUAGES C CXX)

# libbmguard.so：AES 密钥 / IV / 完整性锚点全部下沉 native 层
add_library(bmguard SHARED bmguard.cpp)

target_compile_features(bmguard PRIVATE c_std_11 cxx_std_11)
# 隐藏符号、裁剪异常/RTTI、按段裁剪，减小体积并减少可静态分析的表面
target_compile_options(bmguard PRIVATE
        -O2
        -fvisibility=hidden
        -fno-exceptions
        -fno-rtti
        -ffunction-sections
        -fdata-sections)
target_link_options(bmguard PRIVATE
        -Wl,--gc-sections
        -Wl,--exclude-libs,ALL
        -Wl,-s)
target_link_libraries(bmguard log)
