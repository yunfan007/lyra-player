/**
 * Lyra 的 Windows 音频硬件信息模块。
 *
 * 这不是播放链路的一部分：真正的解码与输出仍由 Web Audio / Chromium 负责。
 * 它只回答一个 Electron 没有暴露、但排障和设置页确实需要的问题——
 * 当前 Windows 默认输出设备是谁、混音格式是多少。
 *
 * 用 Core Audio（WASAPI）的 IMMDeviceEnumerator 读取默认渲染端点，再通过
 * IAudioClient::GetMixFormat 取共享模式的样本率、声道数和位深。整个过程只读，
 * 不改系统设置、不打开音频流，因此不会抢占设备，也不会影响正在播放的音乐。
 *
 * 设计约束：
 * - 任何一步失败都返回 available=false + error，绝不抛异常到 JS；
 * - COM 只在线程内初始化，若宿主已经初始化过就复用，不强行 CoUninitialize；
 * - 与 sniff.cc 共用 lyra_sniff.node，加载失败时设置页显示“不可用”即可。
 */
#include "audio_info.h"

#include <cstdio>
#include <string>

#ifdef _WIN32

#include <windows.h>

#include <propkeydef.h>
#include <functiondiscoverykeys_devpkey.h>

#include <audioclient.h>
#include <mmdeviceapi.h>
#include <propsys.h>
#include <propvarutil.h>
#include <wrl/client.h>

namespace {

using Microsoft::WRL::ComPtr;

/** 一次查询的结果；字符串统一用 UTF-8，跨 Node-API 边界不再转换。 */
struct AudioSnapshot {
  bool available = false;
  std::string name;
  std::string id;
  unsigned int channels = 0;
  unsigned int sample_rate = 0;
  unsigned int bits_per_sample = 0;
  std::string error;
};

/**
 * COM 初始化守卫。
 *
 * Node/Electron 可能已经在当前线程初始化过 COM：
 * - S_OK：本次初始化成功，析构时负责 CoUninitialize；
 * - S_FALSE：同模式已初始化，不能重复 Uninitialize；
 * - RPC_E_CHANGED_MODE：线程已是 STA，仍然可以创建 COM 对象，只是不负责释放。
 */
class ComApartment {
 public:
  ComApartment() {
    result_ = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    owns_ = result_ == S_OK;
  }

  ~ComApartment() {
    if (owns_) CoUninitialize();
  }

  ComApartment(const ComApartment&) = delete;
  ComApartment& operator=(const ComApartment&) = delete;

  bool usable() const {
    return SUCCEEDED(result_) || result_ == RPC_E_CHANGED_MODE;
  }

  HRESULT result() const { return result_; }

 private:
  HRESULT result_ = E_FAIL;
  bool owns_ = false;
};

/** HRESULT 转成便于粘贴到日志里的十六进制。 */
std::string HResultText(HRESULT hr) {
  char buffer[32] = {};
  std::snprintf(buffer, sizeof(buffer), "0x%08lX", static_cast<unsigned long>(hr));
  return buffer;
}

/** 宽字符转 UTF-8；转换失败返回空串，不让一个坏设备名毁掉整次查询。 */
std::string Utf8FromWide(const wchar_t* text) {
  if (!text || !*text) return {};
  const int needed = WideCharToMultiByte(CP_UTF8, 0, text, -1, nullptr, 0, nullptr, nullptr);
  if (needed <= 0) return {};
  std::string out(static_cast<std::size_t>(needed - 1), '\0');
  if (WideCharToMultiByte(CP_UTF8, 0, text, -1, out.data(), needed, nullptr, nullptr) <= 0) {
    return {};
  }
  return out;
}

/**
 * 读取默认输出设备。
 *
 * 顺序很重要：先拿设备，再读属性，最后取混音格式。
 * 属性或混音格式失败只影响对应字段，设备本身仍然算“可用”。
 */
AudioSnapshot ReadDefaultOutput() {
  AudioSnapshot snapshot;
  ComApartment com;
  if (!com.usable()) {
    snapshot.error = "COM 初始化失败（" + HResultText(com.result()) + "）";
    return snapshot;
  }

  ComPtr<IMMDeviceEnumerator> enumerator;
  HRESULT hr = CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL,
                                IID_PPV_ARGS(enumerator.GetAddressOf()));
  if (FAILED(hr)) {
    snapshot.error = "无法创建音频设备枚举器（" + HResultText(hr) + "）";
    return snapshot;
  }

  ComPtr<IMMDevice> device;
  hr = enumerator->GetDefaultAudioEndpoint(eRender, eConsole, device.GetAddressOf());
  if (FAILED(hr)) {
    snapshot.error = "没有找到默认输出设备（" + HResultText(hr) + "）";
    return snapshot;
  }
  snapshot.available = true;

  // 设备 ID 是稳定标识；换设备后设置页能据此判断“和上次不是同一个”。
  LPWSTR raw_id = nullptr;
  if (SUCCEEDED(device->GetId(&raw_id)) && raw_id) {
    snapshot.id = Utf8FromWide(raw_id);
    CoTaskMemFree(raw_id);
  }

  ComPtr<IPropertyStore> properties;
  if (SUCCEEDED(device->OpenPropertyStore(STGM_READ, properties.GetAddressOf()))) {
    PROPVARIANT value;
    PropVariantInit(&value);
    if (SUCCEEDED(properties->GetValue(PKEY_Device_FriendlyName, &value)) &&
        value.vt == VT_LPWSTR && value.pwszVal) {
      snapshot.name = Utf8FromWide(value.pwszVal);
    }
    PropVariantClear(&value);
  }

  // 共享模式混音格式：这就是系统混音器实际使用的采样率/位深。
  ComPtr<IAudioClient> client;
  hr = device->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr,
                        reinterpret_cast<void**>(client.GetAddressOf()));
  if (SUCCEEDED(hr)) {
    WAVEFORMATEX* format = nullptr;
    if (SUCCEEDED(client->GetMixFormat(&format)) && format) {
      snapshot.channels = format->nChannels;
      snapshot.sample_rate = format->nSamplesPerSec;
      snapshot.bits_per_sample = format->wBitsPerSample;
      CoTaskMemFree(format);
    }
  }

  return snapshot;
}

/** 向 JS 对象写字符串属性；失败时静默跳过，最终由调用方检查对象是否创建成功。 */
void SetString(napi_env env, napi_value object, const char* key, const std::string& value) {
  napi_value text;
  if (napi_create_string_utf8(env, value.c_str(), value.size(), &text) == napi_ok) {
    napi_set_named_property(env, object, key, text);
  }
}

/** 向 JS 对象写无符号整数属性。 */
void SetUint32(napi_env env, napi_value object, const char* key, unsigned int value) {
  napi_value number;
  if (napi_create_uint32(env, value, &number) == napi_ok) {
    napi_set_named_property(env, object, key, number);
  }
}

/** 把 AudioSnapshot 转成 `{ available, name, id, channels, sampleRate, bitsPerSample, error }`。 */
napi_value MakeObject(napi_env env, const AudioSnapshot& snapshot) {
  napi_value object;
  napi_value available;
  if (napi_create_object(env, &object) != napi_ok) return nullptr;
  if (napi_get_boolean(env, snapshot.available, &available) != napi_ok) return nullptr;
  napi_set_named_property(env, object, "available", available);
  SetString(env, object, "name", snapshot.name);
  SetString(env, object, "id", snapshot.id);
  SetUint32(env, object, "channels", snapshot.channels);
  SetUint32(env, object, "sampleRate", snapshot.sample_rate);
  SetUint32(env, object, "bitsPerSample", snapshot.bits_per_sample);
  SetString(env, object, "error", snapshot.error);
  return object;
}

/** JS 入口 `audioInfo()`；无参数、无副作用，每次调用都读当前默认设备。 */
napi_value AudioInfo(napi_env env, napi_callback_info /*info*/) {
  return MakeObject(env, ReadDefaultOutput());
}

}  // namespace

void InitAudioInfo(napi_env env, napi_value exports) {
  napi_value fn;
  if (napi_create_function(env, "audioInfo", NAPI_AUTO_LENGTH, AudioInfo, nullptr, &fn) != napi_ok) {
    return;
  }
  napi_set_named_property(env, exports, "audioInfo", fn);
}

#else

namespace {

/** 非 Windows 平台返回统一结构，主进程不需要写平台分支判断“字段存不存在”。 */
napi_value AudioInfo(napi_env env, napi_callback_info /*info*/) {
  napi_value object;
  napi_value available;
  napi_value channels;
  napi_value rate;
  napi_value bits;
  if (napi_create_object(env, &object) != napi_ok) return nullptr;
  if (napi_get_boolean(env, false, &available) != napi_ok) return nullptr;
  if (napi_create_uint32(env, 0, &channels) != napi_ok) return nullptr;
  if (napi_create_uint32(env, 0, &rate) != napi_ok) return nullptr;
  if (napi_create_uint32(env, 0, &bits) != napi_ok) return nullptr;
  napi_set_named_property(env, object, "available", available);
  napi_set_named_property(env, object, "channels", channels);
  napi_set_named_property(env, object, "sampleRate", rate);
  napi_set_named_property(env, object, "bitsPerSample", bits);

  const char* message = "audioInfo() is only implemented on Windows";
  napi_value text;
  if (napi_create_string_utf8(env, message, NAPI_AUTO_LENGTH, &text) == napi_ok) {
    napi_set_named_property(env, object, "error", text);
  }
  return object;
}

}  // namespace

void InitAudioInfo(napi_env env, napi_value exports) {
  napi_value fn;
  if (napi_create_function(env, "audioInfo", NAPI_AUTO_LENGTH, AudioInfo, nullptr, &fn) != napi_ok) {
    return;
  }
  napi_set_named_property(env, exports, "audioInfo", fn);
}

#endif
