/**
 * 音频硬件信息子模块的导出声明。
 *
 * 与 sniff.cc 编译进同一个 lyra_sniff.node，不额外增加打包文件。
 */
#pragma once

#include <node_api.h>

/** 在模块初始化时挂上 `audioInfo()`。 */
void InitAudioInfo(napi_env env, napi_value exports);
