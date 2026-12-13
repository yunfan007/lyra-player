/**
 * Lyra 的 C++ 原生模块入口。
 *
 * 模块里有两件互不依赖、但都只读的小事：
 * 1. sniff(path)：打开文件读前 512 字节，识别 NCM/QTag 加密容器与常见媒体容器；
 * 2. audioInfo()：通过 Windows Core Audio 读取默认输出设备的混音格式（见 audio_info.cc）。
 *
 * 用 Node-API 编写，不绑定具体 Electron/V8 ABI；加载失败时
 * src/main/services/native-sniff.ts 会回退到纯 TypeScript 实现。
 *
 * 为什么用 C++：文件头在扫描热路径上，读固定字节比 Node 打开流更轻；
 * 音频硬件信息没有现成的 Electron API，只能走 Win32 COM。
 */
#include <node_api.h>

#include "audio_info.h"

#include <cstddef>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <string>

namespace {

/** 嗅探结论：code 与 TS 侧约定一致，detail 是给用户看的容器名。 */
struct Verdict {
  int code;  // -1 读不了，0 未知，1 加密容器，2 已知媒体
  const char* detail;
};

/** 字节前缀匹配；size 不足时直接 false，不做越界读。 */
bool StartsWith(const char* data, std::size_t size, const char* magic, std::size_t magicSize) {
  return size >= magicSize && std::memcmp(data, magic, magicSize) == 0;
}

/**
 * 纯内存嗅探，便于单测/复用。
 * 加密格式放在最前面判断：它们的头部也可能伪装成普通媒体。
 */
Verdict SniffBytes(const char* data, std::size_t size) {
  // NCM：网易云加密容器；QTag：QQ 音乐 QMC 的标签头。
  if (StartsWith(data, size, "CTENFDAM", 8)) return {1, "ncm"};
  if (StartsWith(data, size, "QTag", 4)) return {1, "qtag"};

  // 常见媒体容器：ID3(MP3)、fLaC、OggS、RIFF(WAV/AVI)、FORM(AIFF)、
  // 以及文件头后 4 字节为 ftyp 的 MP4/M4A。
  if (StartsWith(data, size, "ID3", 3)) return {2, "media"};
  if (StartsWith(data, size, "fLaC", 4)) return {2, "media"};
  if (StartsWith(data, size, "OggS", 4)) return {2, "media"};
  if (StartsWith(data, size, "RIFF", 4)) return {2, "media"};
  if (StartsWith(data, size, "FORM", 4)) return {2, "media"};
  if (StartsWith(data, size, "FLAC", 4)) return {2, "media"};
  if (size >= 8 && std::memcmp(data + 4, "ftyp", 4) == 0) return {2, "media"};
  // EBML（Matroska/WebM）魔数 1A 45 DF A3。
  if (size >= 4 && static_cast<unsigned char>(data[0]) == 0x1a &&
      static_cast<unsigned char>(data[1]) == 0x45 &&
      static_cast<unsigned char>(data[2]) == 0xdf &&
      static_cast<unsigned char>(data[3]) == 0xa3) {
    return {2, "media"};
  }
  // MPEG 音频帧同步字：11 位全 1。
  if (size >= 2 && static_cast<unsigned char>(data[0]) == 0xff &&
      (static_cast<unsigned char>(data[1]) & 0xe0) == 0xe0) {
    return {2, "media"};
  }
  return {0, "unknown"};
}

/** 读文件头并嗅探。路径按 UTF-8 处理，Windows 中文路径也能打开。 */
Verdict SniffFile(const std::string& utf8Path) {
  try {
    std::ifstream file(std::filesystem::u8path(utf8Path), std::ios::binary);
    if (!file) return {-1, "unreadable"};
    char head[512] = {};
    file.read(head, sizeof(head));
    const std::streamsize read = file.gcount();
    if (read <= 0) return {0, "unknown"};
    return SniffBytes(head, static_cast<std::size_t>(read));
  } catch (...) {
    // 文件被占用/权限不足/路径异常都归为不可读，扫描层会记录为 unsupported。
    return {-1, "unreadable"};
  }
}

/** 把 Verdict 转成 JS 对象 `{ code, detail }`。任一 napi 调用失败返回 nullptr。 */
napi_value MakeResult(napi_env env, Verdict verdict) {
  napi_value object;
  napi_value code;
  napi_value detail;
  if (napi_create_object(env, &object) != napi_ok) return nullptr;
  if (napi_create_int32(env, verdict.code, &code) != napi_ok) return nullptr;
  if (napi_create_string_utf8(env, verdict.detail, NAPI_AUTO_LENGTH, &detail) != napi_ok) return nullptr;
  napi_set_named_property(env, object, "code", code);
  napi_set_named_property(env, object, "detail", detail);
  return object;
}

/**
 * JS 入口 `sniff(path)`。
 * 严格校验参数类型；先取长度再分配，避免固定缓冲区截断长路径。
 */
napi_value Sniff(napi_env env, napi_callback_info info) {
  std::size_t argc = 1;
  napi_value argv[1];
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc < 1) {
    napi_throw_type_error(env, nullptr, "sniff(path) requires a path");
    return nullptr;
  }

  napi_valuetype type;
  if (napi_typeof(env, argv[0], &type) != napi_ok || type != napi_string) {
    napi_throw_type_error(env, nullptr, "sniff(path) expects a string path");
    return nullptr;
  }

  std::size_t length = 0;
  if (napi_get_value_string_utf8(env, argv[0], nullptr, 0, &length) != napi_ok) {
    napi_throw_error(env, nullptr, "cannot read path");
    return nullptr;
  }

  std::string path(length + 1, '\0');
  if (napi_get_value_string_utf8(env, argv[0], path.data(), length + 1, &length) != napi_ok) {
    napi_throw_error(env, nullptr, "cannot read path");
    return nullptr;
  }
  path.resize(length);

  return MakeResult(env, SniffFile(path));
}

}  // namespace

/** Node-API 模块初始化：导出 sniff 与 audioInfo，保持攻击面最小。 */
NAPI_MODULE_INIT() {
  napi_value fn;
  if (napi_create_function(env, "sniff", NAPI_AUTO_LENGTH, Sniff, nullptr, &fn) != napi_ok) {
    return nullptr;
  }
  napi_set_named_property(env, exports, "sniff", fn);
  InitAudioInfo(env, exports);
  return exports;
}
