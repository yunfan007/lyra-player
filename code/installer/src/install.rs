use std::ffi::c_void;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use crate::archive::{self, Payload};
use crate::win32::*;

// 安装业务编排层。
//
// 这里负责把「一个 exe + 末尾 zip 负载」变成一次可回滚的安装：
// 1. 校验目标目录与磁盘空间；
// 2. 把负载复制到临时 zip；
// 3. 旧目录改名备份，解压新目录；
// 4. 写卸载登记、桌面/开始菜单快捷方式；
// 5. 成功删备份，失败/取消则回滚。
//
// 所有写操作都只落在当前用户范围（HKCU、%LOCALAPPDATA%、%APPDATA%），
// 不要求管理员权限，也不碰系统级目录。

pub const VERSION: &str = env!("CARGO_PKG_VERSION");
pub const UNINSTALL_KEY: &str = "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Lyra";
/// Lyra 自己的产品状态键：记录版本、安装位置、上一版本和更新时间。
/// 与卸载键分开，卸载键面向「应用和功能」，这里面向安装器自己的更新判断。
pub const PRODUCT_KEY: &str = "Software\\Lyra\\Lyra";
/// 卸载时如果产品键已空，顺手把这个父级空壳也删掉。
pub const PRODUCT_PARENT_KEY: &str = "Software\\Lyra";
/// 让 `Win+R`、`where Lyra.exe` 以及部分启动器能直接找到程序。
pub const APP_PATH_KEY: &str = "Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\Lyra.exe";

/// 音频文件关联：所有内置支持的音频后缀共用同一个 ProgID。
/// 安装时写入 HKCU\Software\Classes，不需要管理员权限；卸载时按需清理。
pub const PROGID_AUDIO: &str = "Lyra.AudioFile";
pub const AUDIO_FILE_EXTENSIONS: [&str; 11] = [
    "mp3", "flac", "m4a", "aac", "ogg", "oga", "opus", "wav", "aiff", "aif", "alac",
];
const CAPABILITIES_KEY: &str = "Software\\Lyra\\Capabilities";
const REGISTERED_APPS_KEY: &str = "Software\\RegisteredApplications";
const APPLICATIONS_KEY: &str = "Software\\Classes\\Applications\\Lyra.exe";
/// 资源管理器的「打开方式」还额外读取 FileExts 下的候选项；同步写一份，
/// 避免已有默认程序（UserChoice）的机器上右键看不到 Lyra。
const FILE_EXTS_KEY: &str = "Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts";

/// 安装任务对外暴露的粗粒度阶段；UI 只根据它切换页面。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Phase {
    Idle,
    Preparing,
    Extracting,
    Finalizing,
    Done,
    Error,
    Cancelled,
}

#[derive(Clone, Debug)]
pub struct JobState {
    pub phase: Phase,
    pub percent: i32,
    pub status: String,
    pub detail: String,
    pub error: Option<String>,
    pub install_dir: PathBuf,
    pub files: u64,
    pub bytes: u64,
}

impl Default for JobState {
    fn default() -> Self {
        Self {
            phase: Phase::Idle,
            percent: 0,
            status: String::new(),
            detail: String::new(),
            error: None,
            install_dir: PathBuf::new(),
            files: 0,
            bytes: 0,
        }
    }
}

/// 用户在「选择位置」页勾选的项。`launch_after` 不在这里：
/// 是否启动由完成页的复选框决定，安装线程不直接拉起应用。
#[derive(Clone, Debug)]
pub struct InstallOptions {
    pub target: PathBuf,
    pub desktop_shortcut: bool,
    pub start_menu_shortcut: bool,
}

/// 默认装到当前用户的 LOCALAPPDATA，避免 UAC；失败时退回 C:\ 只是为了拿到一个绝对路径，
/// 真正的权限错误会在创建目录时明确报出来。
pub fn default_install_dir() -> PathBuf {
    folder_path(CSIDL_LOCAL_APPDATA)
        .unwrap_or_else(|| PathBuf::from("C:\\"))
        .join("Programs")
        .join("Lyra")
}

/// 曲库/设置/封面统一放 APPDATA；卸载默认保留这里，只有用户勾选才会删除。
pub fn data_dir() -> PathBuf {
    folder_path(CSIDL_APPDATA)
        .unwrap_or_else(|| PathBuf::from("C:\\"))
        .join("lyra")
}

/// 桌面快捷方式走 CSIDL，尊重 OneDrive/组策略重定向后的真实桌面。
pub fn desktop_shortcut() -> Option<PathBuf> {
    folder_path(CSIDL_DESKTOPDIRECTORY).map(|p| p.join("Lyra.lnk"))
}

/// 开始菜单快捷方式放在 Programs\Lyra 下，卸载时连空目录一起收走。
pub fn start_menu_shortcut() -> Option<PathBuf> {
    folder_path(CSIDL_PROGRAMS).map(|p| p.join("Lyra").join("Lyra.lnk"))
}

/// 判断目录里是否已有 Lyra 主程序；用于「升级安装」与「非空目录保护」。
pub fn install_dir_has_app(target: &Path) -> bool {
    target.join("Lyra.exe").is_file()
}

/// 判断 Lyra.exe 是否正在运行。
///
/// Windows 不允许对已映射为映像的文件写打开；反过来，写打开成功基本可以
/// 断定没有进程在跑。杀软扫描/索引器可能短暂持有句柄，所以失败后重试
/// 5 次（约 1 秒），避免把「刚装完还在扫」误判成「正在运行」。
pub fn is_app_locked(target: &Path) -> bool {
    let exe = target.join("Lyra.exe");
    if !exe.is_file() {
        return false;
    }
    for attempt in 0..5 {
        match OpenOptions::new().write(true).open(&exe) {
            Ok(_) => return false,
            Err(_) if attempt < 4 => {
                std::thread::sleep(std::time::Duration::from_millis(200));
            }
            Err(_) => return true,
        }
    }
    true
}

/// 目标目录的准入门槛：
/// - 必须是绝对路径，至少两级（不能直接装到 `D:\`）；
/// - 已存在的非空目录里必须有 Lyra.exe，否则拒绝，避免把别的东西当安装目录覆盖。
pub fn validate_target(target: &Path) -> Result<(), String> {
    if !target.is_absolute() {
        return Err("安装位置必须是绝对路径。".into());
    }
    let count = target.components().count();
    if count < 2 {
        return Err("请选择具体的安装文件夹，不能直接装到盘符根目录。".into());
    }
    if let Some(name) = target.file_name() {
        let name = name.to_string_lossy();
        if name.is_empty() {
            return Err("安装位置无效。".into());
        }
    } else {
        return Err("安装位置无效。".into());
    }
    if target.exists() {
        let mut entries = fs::read_dir(target)
            .map_err(|e| format!("无法读取安装位置：{e}"))?
            .flatten();
        let has_any = entries.next().is_some();
        if has_any && !install_dir_has_app(target) {
            return Err(
                "目标文件夹不是空的，并且看起来不是 Lyra 安装目录。请换一个空文件夹。".into(),
            );
        }
    }
    Ok(())
}

/// 目标盘剩余空间。目标目录可能还不存在，所以向上找第一个存在的祖先；
/// 盘符都不存在时返回 None，让后续创建目录给出更准确的错误。
pub fn free_space(target: &Path) -> Option<u64> {
    let existing = target.ancestors().find(|path| path.exists())?;
    let root = wide(&existing.to_string_lossy());
    let mut free = 0u64;
    let ok = unsafe {
        GetDiskFreeSpaceExW(
            root.as_ptr(),
            &mut free,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    if ok != 0 {
        Some(free)
    } else {
        None
    }
}

/// GUI 入口：把安装放到后台线程，窗口线程继续跑消息循环与进度条。
/// `state`/`cancel` 用 Arc 共享；线程结束前一定调用 `finish_state`，
/// 否则界面会永远停在「正在安装」。
pub fn start_install(
    options: InstallOptions,
    state: Arc<Mutex<JobState>>,
    cancel: Arc<AtomicBool>,
) {
    std::thread::spawn(move || {
        prepare_state(&options, &state);
        let result = run_install(&options, &state, &cancel);
        finish_state(result, &state, &cancel);
    });
}

/// 静默入口（`/S`）使用：不创建窗口，直接在当前线程完成安装并返回统计。
pub fn install_blocking(
    options: &InstallOptions,
    state: &Arc<Mutex<JobState>>,
    cancel: &Arc<AtomicBool>,
) -> Result<(u64, u64), String> {
    prepare_state(options, state);
    let result = run_install(options, state, cancel);
    finish_state(result.clone(), state, cancel);
    result
}

fn prepare_state(options: &InstallOptions, state: &Arc<Mutex<JobState>>) {
    let mut s = state.lock().unwrap();
    s.phase = Phase::Preparing;
    s.percent = 0;
    s.status = "正在准备安装…".into();
    s.detail = options.target.to_string_lossy().to_string();
    s.error = None;
    s.install_dir = options.target.clone();
}

fn finish_state(
    result: Result<(u64, u64), String>,
    state: &Arc<Mutex<JobState>>,
    cancel: &Arc<AtomicBool>,
) {
    let mut s = state.lock().unwrap();
    match result {
        Ok((files, bytes)) => {
            s.phase = Phase::Done;
            s.percent = 100;
            s.status = "安装完成".into();
            s.files = files;
            s.bytes = bytes;
            s.error = None;
        }
        Err(err) => {
            if cancel.load(Ordering::Relaxed) {
                s.phase = Phase::Cancelled;
                s.status = "安装已取消".into();
                s.error = None;
            } else {
                s.phase = Phase::Error;
                s.status = "安装失败".into();
                s.error = Some(err);
            }
        }
    }
}

fn set_progress(state: &Arc<Mutex<JobState>>, phase: Phase, percent: i32, status: &str) {
    let mut s = state.lock().unwrap();
    s.phase = phase;
    s.percent = percent.clamp(0, 100);
    if !status.is_empty() {
        s.status = status.to_string();
    }
}

/// 真正执行安装的同步流程。调用者负责 UI/日志，这里只返回 (文件数, 解压字节数)。
///
/// 回滚策略：
/// - 旧版本先改名为 `Lyra.lyra-old-<pid>`，不直接删；
/// - 新目录解压失败/用户取消 → 删新目录、把备份改回来；
/// - 全部成功后才删备份。这样最坏情况是回到安装前，而不是留下半个程序。
fn run_install(
    options: &InstallOptions,
    state: &Arc<Mutex<JobState>>,
    cancel: &Arc<AtomicBool>,
) -> Result<(u64, u64), String> {
    let target = &options.target;
    validate_target(target)?;
    if install_dir_has_app(target) && is_app_locked(target) {
        return Err("Lyra 正在运行。请先退出程序，再重新安装。".into());
    }
    // 注册表里可能记录着更高版本；静默安装也要挡住降级，避免旧安装包覆盖新文件。
    if let Some(info) = installed_info() {
        if info.location_exists
            && compare_versions(&info.version, VERSION) == std::cmp::Ordering::Greater
        {
            return Err(format!(
                "已安装更高版本 Lyra {}，不能降级到 {}。请先卸载，或使用更新版本的安装包。",
                info.version, VERSION
            ));
        }
    }

    if let Some(free) = free_space(target) {
        let required = 700u64 * 1024 * 1024;
        if free < required {
            return Err(format!(
                "磁盘剩余空间不足。至少需要 {} MB，当前可用 {} MB。",
                required / 1024 / 1024,
                free / 1024 / 1024
            ));
        }
    }

    let current_exe = std::env::current_exe().map_err(|e| format!("定位安装器失败：{e}"))?;
    // 负载就在当前 exe 末尾；先复制到临时 zip，避免解压时长期占用安装器自身。
    let payload =
        archive::read_payload(&current_exe).map_err(|e| format!("读取安装器内置负载失败：{e}"))?;
    let payload_tmp = archive::payload_file_name();

    set_progress(state, Phase::Preparing, 1, "正在展开安装负载…");
    if let Err(err) = archive::copy_payload(&current_exe, payload, &payload_tmp, |done, total| {
        let pct = 1 + ((done as f64 / total.max(1) as f64) * 7.0) as i32;
        set_progress(state, Phase::Preparing, pct, "");
    }) {
        let _ = fs::remove_file(&payload_tmp);
        return Err(format!("展开安装负载失败：{err}"));
    }

    // 备份名带 pid：同一台机器上偶发残留的旧备份不会挡住这次安装。
    let backup = target.with_file_name(format!(
        "{}.lyra-old-{}",
        target
            .file_name()
            .map(|v| v.to_string_lossy().to_string())
            .unwrap_or_else(|| "Lyra".into()),
        std::process::id()
    ));
    let had_app = install_dir_has_app(target);
    if had_app {
        if backup.exists() {
            let _ = fs::remove_dir_all(&backup);
        }
        fs::rename(target, &backup)
            .map_err(|e| format!("无法替换旧版本（文件可能被占用）：{e}"))?;
    }

    if let Err(err) = fs::create_dir_all(target) {
        if had_app {
            let _ = fs::rename(&backup, target);
        }
        let _ = fs::remove_file(&payload_tmp);
        return Err(format!("创建安装目录失败：{err}"));
    }

    set_progress(state, Phase::Extracting, 8, "正在复制程序文件…");
    let extract = archive::extract_payload(&payload_tmp, target, cancel, |name, done, total| {
        let pct = 8 + ((done as f64 / total.max(1) as f64) * 77.0) as i32;
        let mut s = state.lock().unwrap();
        s.phase = Phase::Extracting;
        s.percent = pct.clamp(8, 85);
        s.status = "正在复制程序文件…".into();
        s.detail = name.to_string();
    });

    let _ = fs::remove_file(&payload_tmp);

    let summary = match extract {
        Ok(summary) => summary,
        Err(err) => {
            let _ = fs::remove_dir_all(target);
            if had_app {
                let _ = fs::rename(&backup, target);
            }
            return Err(err);
        }
    };

    if cancel.load(Ordering::Relaxed) {
        let _ = fs::remove_dir_all(target);
        if had_app {
            let _ = fs::rename(&backup, target);
        }
        return Err("安装已取消".into());
    }

    set_progress(state, Phase::Finalizing, 88, "正在写入系统信息…");
    // 注册表/快捷方式失败不回滚程序文件：Lyra.exe 与 uninstall.exe 已经完整落盘，
    // 用户仍可手动运行；失败原因写日志，不把一次可用安装变成失败页。
    if let Err(err) = write_registry(target, summary.bytes) {
        log_line(&format!("write registry entries failed: {err}"));
    }
    if options.desktop_shortcut {
        if let Some(path) = desktop_shortcut() {
            if let Err(err) = create_shortcut(&path, target) {
                log_line(&format!("desktop shortcut failed: {err}"));
            }
        }
    } else if let Some(path) = desktop_shortcut() {
        let _ = fs::remove_file(path);
    }
    if options.start_menu_shortcut {
        if let Some(path) = start_menu_shortcut() {
            if let Err(err) = create_shortcut(&path, target) {
                log_line(&format!("start menu shortcut failed: {err}"));
            }
        }
    } else if let Some(path) = start_menu_shortcut() {
        let _ = fs::remove_file(path);
    }

    if had_app {
        let _ = fs::remove_dir_all(&backup);
    }

    set_progress(state, Phase::Finalizing, 100, "安装完成");
    Ok((summary.files, summary.bytes))
}

pub fn launch_app(target: &Path) -> Result<(), String> {
    let exe = target.join("Lyra.exe");
    if !exe.is_file() {
        return Err("找不到 Lyra.exe。".into());
    }
    let file = wide(&exe.to_string_lossy());
    let dir = wide(&target.to_string_lossy());
    let operation = wide("open");
    let result = unsafe {
        ShellExecuteW(
            0,
            operation.as_ptr(),
            file.as_ptr(),
            std::ptr::null(),
            dir.as_ptr(),
            SW_SHOWNORMAL,
        )
    };
    if result as usize <= 32 {
        Err("启动 Lyra 失败。".into())
    } else {
        Ok(())
    }
}

/// 打开 Windows「默认应用」设置页并定位到 Lyra。
/// Windows 10/11 禁止程序直接改写已有 UserChoice，这是系统允许的唯一可靠入口：
/// 用户点一次「设为默认值」后，系统会为全部已登记的音频后缀写入合法选择。
pub fn open_default_apps() -> Result<(), String> {
    let operation = wide("open");
    let uri = wide("ms-settings:defaultapps?registeredAppUser=Lyra");
    let result = unsafe {
        ShellExecuteW(
            0,
            operation.as_ptr(),
            uri.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        )
    };
    if result as usize <= 32 {
        Err("打开 Windows 默认应用设置失败。".into())
    } else {
        Ok(())
    }
}

pub fn open_folder(path: &Path) -> Result<(), String> {
    if !path.exists() {
        return Err("安装目录不存在。".into());
    }
    let file = wide(&path.to_string_lossy());
    let operation = wide("open");
    let result = unsafe {
        ShellExecuteW(
            0,
            operation.as_ptr(),
            file.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        )
    };
    if result as usize <= 32 {
        Err("打开文件夹失败。".into())
    } else {
        Ok(())
    }
}

/// ShellLink 的虚表布局（IUnknown + IShellLinkW 的 18 个方法）。
/// 只声明实际会调用的槽位，其余保留 `usize` 占位以保持偏移正确。
#[repr(C)]
struct IShellLinkWVtbl {
    query_interface:
        unsafe extern "system" fn(*mut c_void, *const GUID, *mut *mut c_void) -> i32,
    add_ref: usize,
    release: unsafe extern "system" fn(*mut c_void) -> u32,
    get_path: usize,
    get_id_list: usize,
    set_id_list: usize,
    get_description: usize,
    set_description: unsafe extern "system" fn(*mut c_void, *const u16) -> i32,
    get_working_directory: usize,
    set_working_directory: unsafe extern "system" fn(*mut c_void, *const u16) -> i32,
    get_arguments: usize,
    set_arguments: usize,
    get_hotkey: usize,
    set_hotkey: usize,
    get_show_cmd: usize,
    set_show_cmd: usize,
    get_icon_location: usize,
    set_icon_location: unsafe extern "system" fn(*mut c_void, *const u16, i32) -> i32,
    set_relative_path: usize,
    resolve: usize,
    set_path: unsafe extern "system" fn(*mut c_void, *const u16) -> i32,
}

/// IPersistFile 的虚表布局：只用到 QueryInterface / Release / Save。
#[repr(C)]
struct IPersistFileVtbl {
    query_interface:
        unsafe extern "system" fn(*mut c_void, *const GUID, *mut *mut c_void) -> i32,
    add_ref: usize,
    release: unsafe extern "system" fn(*mut c_void) -> u32,
    get_class_id: usize,
    is_dirty: usize,
    load: usize,
    save: unsafe extern "system" fn(*mut c_void, *const u16, i32) -> i32,
    save_completed: usize,
    get_cur_file: usize,
}

/// 直接用系统自带的 ShellLink COM 组件写 .lnk，不依赖 PowerShell / WScript。
///
/// 之前用 `powershell.exe` 调 `WScript.Shell.CreateShortcut`；部分精简系统、
/// 受限环境或禁用脚本宿主的机器上没有 PowerShell（或执行策略拦截），会让
/// 快捷方式静默失败。这里改成进程内 COM：`CoInitializeEx` → `CoCreateInstance`，
/// 设置目标/工作目录/图标/描述后通过 `IPersistFile::Save` 落盘。
fn create_shortcut(lnk: &Path, target: &Path) -> Result<(), String> {
    if let Some(parent) = lnk.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建快捷方式目录失败：{e}"))?;
    }
    let exe = target.join("Lyra.exe");
    let exe_wide = wide(&exe.to_string_lossy());
    let work_wide = wide(&target.to_string_lossy());
    let desc_wide = wide("Lyra 本地音乐库");
    let lnk_wide = wide(&lnk.to_string_lossy());

    unsafe {
        let init = CoInitializeEx(std::ptr::null_mut(), COINIT_APARTMENTTHREADED);
        // RPC_E_CHANGED_MODE 表示调用线程已经用另一种套间初始化过 COM，仍可继续创建进程内组件。
        let changed_mode = init == RPC_E_CHANGED_MODE;
        if init < 0 && !changed_mode {
            return Err(format!("初始化 COM 失败：0x{:08X}", init as u32));
        }
        let need_uninit = init == 0 || init == 1;

        let mut outcome: Result<(), String> = Ok(());
        let mut link: *mut c_void = std::ptr::null_mut();
        let hr = CoCreateInstance(
            &CLSID_SHELL_LINK,
            std::ptr::null_mut(),
            CLSCTX_INPROC_SERVER,
            &IID_ISHELL_LINK_W,
            &mut link,
        );
        if hr < 0 || link.is_null() {
            outcome = Err(format!("创建 ShellLink 失败：0x{:08X}", hr as u32));
        } else {
            let vtbl = *(link as *mut *const IShellLinkWVtbl);
            let mut step = ((*vtbl).set_path)(link, exe_wide.as_ptr());
            if step >= 0 {
                step = ((*vtbl).set_working_directory)(link, work_wide.as_ptr());
            }
            if step >= 0 {
                step = ((*vtbl).set_icon_location)(link, exe_wide.as_ptr(), 0);
            }
            if step >= 0 {
                step = ((*vtbl).set_description)(link, desc_wide.as_ptr());
            }
            if step < 0 {
                outcome = Err(format!("写入快捷方式属性失败：0x{:08X}", step as u32));
            } else {
                let mut persist: *mut c_void = std::ptr::null_mut();
                let hr = ((*vtbl).query_interface)(link, &IID_IPERSIST_FILE, &mut persist);
                if hr < 0 || persist.is_null() {
                    outcome = Err(format!("获取 IPersistFile 失败：0x{:08X}", hr as u32));
                } else {
                    let pvtbl = *(persist as *mut *const IPersistFileVtbl);
                    let save = ((*pvtbl).save)(persist, lnk_wide.as_ptr(), 1);
                    if save < 0 {
                        outcome = Err(format!("保存快捷方式失败：0x{:08X}", save as u32));
                    }
                    ((*pvtbl).release)(persist);
                }
            }
            ((*vtbl).release)(link);
        }

        if need_uninit {
            CoUninitialize();
        }
        outcome
    }
}

/// 写一个 UTF-16 的 REG_SZ。`bytes` 必须包含结尾 NUL，否则控制面板会读到乱码。
fn set_reg_string(key: HKEY, name: &str, value: &str) -> Result<(), String> {
    let name = wide(name);
    let data: Vec<u16> = value.encode_utf16().chain(std::iter::once(0)).collect();
    let bytes = (data.len() * 2) as u32;
    let rc = unsafe {
        RegSetValueExW(
            key,
            name.as_ptr(),
            0,
            REG_SZ,
            data.as_ptr() as *const u8,
            bytes,
        )
    };
    if rc != 0 {
        return Err(format!("RegSetValueExW({name:?}) = {rc}"));
    }
    Ok(())
}

fn set_reg_dword(key: HKEY, name: &str, value: u32) -> Result<(), String> {
    let name = wide(name);
    let rc = unsafe {
        RegSetValueExW(
            key,
            name.as_ptr(),
            0,
            REG_DWORD,
            &value as *const u32 as *const u8,
            4,
        )
    };
    if rc != 0 {
        return Err(format!("RegSetValueExW({name:?}) = {rc}"));
    }
    Ok(())
}

/// 打开一个 HKCU 子键；不存在返回 `Ok(None)`，权限/格式错误才返回 `Err`。
fn open_reg_key(path: &str) -> Result<Option<HKEY>, String> {
    let sub_key = wide(path);
    let mut key: HKEY = 0;
    let rc = unsafe { RegOpenKeyExW(HKEY_CURRENT_USER, sub_key.as_ptr(), 0, KEY_READ, &mut key) };
    if rc == ERROR_FILE_NOT_FOUND {
        Ok(None)
    } else if rc != 0 {
        Err(format!("RegOpenKeyExW({path}) = {rc}"))
    } else {
        Ok(Some(key))
    }
}

/// 创建/打开一个 HKCU 子键。调用方负责 `RegCloseKey`。
fn create_reg_key(path: &str) -> Result<HKEY, String> {
    let sub_key = wide(path);
    let mut key: HKEY = 0;
    let rc = unsafe {
        RegCreateKeyExW(
            HKEY_CURRENT_USER,
            sub_key.as_ptr(),
            0,
            std::ptr::null(),
            0,
            KEY_WRITE,
            std::ptr::null_mut(),
            &mut key,
            std::ptr::null_mut(),
        )
    };
    if rc != 0 {
        Err(format!("RegCreateKeyExW({path}) = {rc}"))
    } else {
        Ok(key)
    }
}

/// 读取 REG_SZ / REG_EXPAND_SZ。先问长度再分配缓冲区，路径长度不受固定数组限制。
fn query_reg_string(key: HKEY, name: &str) -> Result<Option<String>, String> {
    let value_name = wide(name);
    let mut kind = 0u32;
    let mut bytes = 0u32;
    let rc = unsafe {
        RegQueryValueExW(
            key,
            value_name.as_ptr(),
            std::ptr::null_mut(),
            &mut kind,
            std::ptr::null_mut(),
            &mut bytes,
        )
    };
    if rc == ERROR_FILE_NOT_FOUND {
        return Ok(None);
    }
    if rc != 0 {
        return Err(format!("RegQueryValueExW({name}) = {rc}"));
    }
    if bytes == 0 {
        return Ok(Some(String::new()));
    }
    if kind != REG_SZ && kind != REG_EXPAND_SZ {
        return Ok(None);
    }

    // 多留 2 字节，容忍某些旧安装器写入了没有结尾 NUL 的值。
    let mut buffer = vec![0u8; bytes as usize + 2];
    let mut actual = bytes;
    let rc = unsafe {
        RegQueryValueExW(
            key,
            value_name.as_ptr(),
            std::ptr::null_mut(),
            &mut kind,
            buffer.as_mut_ptr(),
            &mut actual,
        )
    };
    if rc != 0 {
        return Err(format!("RegQueryValueExW({name}) = {rc}"));
    }

    let units: Vec<u16> = buffer[..actual as usize]
        .chunks_exact(2)
        .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
        .collect();
    Ok(Some(
        String::from_utf16_lossy(&units)
            .trim_end_matches('\0')
            .to_string(),
    ))
}

fn query_reg_dword(key: HKEY, name: &str) -> Result<Option<u32>, String> {
    let value_name = wide(name);
    let mut kind = 0u32;
    let mut value = 0u32;
    let mut bytes = 4u32;
    let rc = unsafe {
        RegQueryValueExW(
            key,
            value_name.as_ptr(),
            std::ptr::null_mut(),
            &mut kind,
            &mut value as *mut u32 as *mut u8,
            &mut bytes,
        )
    };
    if rc == ERROR_FILE_NOT_FOUND {
        return Ok(None);
    }
    if rc != 0 {
        return Err(format!("RegQueryValueExW({name}) = {rc}"));
    }
    if kind != REG_DWORD || bytes != 4 {
        return Ok(None);
    }
    Ok(Some(value))
}

fn read_reg_string(path: &str, name: &str) -> Result<Option<String>, String> {
    match open_reg_key(path)? {
        Some(key) => {
            let result = query_reg_string(key, name);
            unsafe {
                RegCloseKey(key);
            }
            result
        }
        None => Ok(None),
    }
}

fn read_reg_dword(path: &str, name: &str) -> Result<Option<u32>, String> {
    match open_reg_key(path)? {
        Some(key) => {
            let result = query_reg_dword(key, name);
            unsafe {
                RegCloseKey(key);
            }
            result
        }
        None => Ok(None),
    }
}

/// 注册表里记录的已安装版本。安装器用它判断「全新安装 / 升级 / 修复 / 降级」，
/// 不依赖文件时间或安装包文件名。
#[derive(Clone, Debug)]
pub struct InstalledInfo {
    pub version: String,
    pub location: PathBuf,
    /// 注册表可能残留，但程序目录已经被手动删除；这种情况按全新安装处理。
    pub location_exists: bool,
}

/// 读取当前用户的 Lyra 安装信息。
///
/// 优先读产品键 `HKCU\Software\Lyra\Lyra`（新版本写入，字段更完整），
/// 再回退到「应用和功能」的卸载键，保证能识别旧版本安装。
pub fn installed_info() -> Option<InstalledInfo> {
    let mut version = read_reg_string(PRODUCT_KEY, "Version").ok().flatten();
    let mut location = read_reg_string(PRODUCT_KEY, "InstallLocation")
        .ok()
        .flatten();

    if version.is_none() || location.is_none() {
        if let Some(value) = read_reg_string(UNINSTALL_KEY, "DisplayVersion")
            .ok()
            .flatten()
        {
            version = Some(value);
        }
        if let Some(value) = read_reg_string(UNINSTALL_KEY, "InstallLocation")
            .ok()
            .flatten()
        {
            location = Some(value);
        }
    }

    let version = version?.trim().to_string();
    if version.is_empty() {
        return None;
    }
    let location = location
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(default_install_dir);
    let location_exists = location.join("Lyra.exe").is_file();
    Some(InstalledInfo {
        version,
        location,
        location_exists,
    })
}

/// 把 `1.2.0` 这类版本拆成可比较的数字段；解析失败时退回字符串比较。
fn version_parts(value: &str) -> Option<[u64; 4]> {
    let trimmed = value.trim().trim_start_matches(['v', 'V']);
    let mut parts = [0u64; 4];
    let mut count = 0usize;
    for (index, part) in trimmed.split('.').take(4).enumerate() {
        let digits: String = part.chars().take_while(|ch| ch.is_ascii_digit()).collect();
        if digits.is_empty() {
            break;
        }
        parts[index] = digits.parse().ok()?;
        count += 1;
    }
    if count == 0 {
        None
    } else {
        Some(parts)
    }
}

/// 比较两个版本号。只关心数字段，忽略 `v` 前缀和 `-beta` 之类的后缀。
pub fn compare_versions(left: &str, right: &str) -> std::cmp::Ordering {
    match (version_parts(left), version_parts(right)) {
        (Some(a), Some(b)) => a.cmp(&b),
        _ => left.cmp(right),
    }
}

/// 从任意日期字符串里提取 `YYYYMMDD`；失败返回 None。
fn date_compact(value: &str) -> Option<String> {
    let digits: String = value.chars().filter(|ch| ch.is_ascii_digit()).collect();
    (digits.len() >= 8).then(|| digits[..8].to_string())
}

/// 从 `YYYYMMDD` 或 `YYYY-MM-DD ...` 提取 `YYYY-MM-DD`。
fn date_iso(value: &str) -> Option<String> {
    let digits = date_compact(value)?;
    Some(format!(
        "{}-{}-{}",
        &digits[..4],
        &digits[4..6],
        &digits[6..8]
    ))
}

/// 取本地时间，返回 (日期, 紧凑日期, 完整时间)。
fn local_now() -> (String, String, String) {
    let mut time = SYSTEMTIME::default();
    unsafe {
        GetLocalTime(&mut time);
    }
    let iso = format!("{:04}-{:02}-{:02}", time.year, time.month, time.day);
    let compact = format!("{:04}{:02}{:02}", time.year, time.month, time.day);
    let full = format!(
        "{iso} {:02}:{:02}:{:02}",
        time.hour, time.minute, time.second
    );
    (iso, compact, full)
}

/// 写入安装/更新所需的全部注册表信息。
///
/// 这是安装器的「更新语义」入口：
/// - 先从注册表读取旧版本，决定本次是 install / update / repair / downgrade；
/// - 保留首次安装日期，只刷新 `LastUpdated`；
/// - 把当前版本、安装位置、上一版本、更新次数写入产品键；
/// - 同时维护「应用和功能」卸载项与 `App Paths`，让系统能正确识别新版本。
pub fn write_registry(target: &Path, bytes: u64) -> Result<(), String> {
    let previous = installed_info().filter(|info| info.location_exists);
    let previous_version = previous
        .as_ref()
        .map(|info| info.version.clone())
        .unwrap_or_default();
    let install_kind = match previous.as_ref() {
        None => "install",
        Some(info) => match compare_versions(&info.version, VERSION) {
            std::cmp::Ordering::Less => "update",
            std::cmp::Ordering::Equal => "repair",
            std::cmp::Ordering::Greater => "downgrade",
        },
    };

    let old_product_date = read_reg_string(PRODUCT_KEY, "InstallDate").ok().flatten();
    let old_uninstall_date = read_reg_string(UNINSTALL_KEY, "InstallDate").ok().flatten();
    let (now_iso, now_compact, now_full) = local_now();
    let install_iso = old_product_date
        .as_deref()
        .and_then(date_iso)
        .or_else(|| old_uninstall_date.as_deref().and_then(date_iso))
        .unwrap_or(now_iso);
    let install_compact = old_uninstall_date
        .as_deref()
        .and_then(date_compact)
        .or_else(|| old_product_date.as_deref().and_then(date_compact))
        .unwrap_or(now_compact);
    let previous_count = read_reg_dword(PRODUCT_KEY, "UpdateCount")
        .ok()
        .flatten()
        .unwrap_or(0);
    // 只有真正的跨版本升级才增加 UpdateCount；同版本覆盖是修复，不算更新。
    let update_count = if install_kind == "update" {
        previous_count.saturating_add(1)
    } else if previous.is_some() {
        previous_count
    } else {
        0
    };
    let (version_major, version_minor) = version_parts(VERSION)
        .map(|parts| (parts[0], parts[1]))
        .unwrap_or((0, 0));

    let current_exe = std::env::current_exe()
        .map(|path| path.to_string_lossy().to_string())
        .unwrap_or_default();
    let exe = target.join("Lyra.exe");
    let uninstall = target.join("uninstall.exe");

    let uninstall_key = create_reg_key(UNINSTALL_KEY)?;
    let uninstall_result = (|| {
        set_reg_string(uninstall_key, "DisplayName", "Lyra")?;
        set_reg_string(uninstall_key, "DisplayVersion", VERSION)?;
        set_reg_string(uninstall_key, "Publisher", "Dfrisc 俱乐部科技工作团")?;
        set_reg_string(uninstall_key, "InstallLocation", &target.to_string_lossy())?;
        set_reg_string(
            uninstall_key,
            "DisplayIcon",
            &format!("{},0", exe.to_string_lossy()),
        )?;
        set_reg_string(
            uninstall_key,
            "UninstallString",
            &format!("\"{}\"", uninstall.to_string_lossy()),
        )?;
        set_reg_string(
            uninstall_key,
            "QuietUninstallString",
            &format!("\"{}\" /S", uninstall.to_string_lossy()),
        )?;
        set_reg_string(uninstall_key, "InstallDate", &install_compact)?;
        set_reg_string(
            uninstall_key,
            "URLInfoAbout",
            "https://github.com/yunfan007/lyra-player",
        )?;
        set_reg_string(
            uninstall_key,
            "HelpLink",
            "https://github.com/yunfan007/lyra-player/issues",
        )?;
        set_reg_string(uninstall_key, "Comments", "本地优先的离线音乐库")?;
        set_reg_dword(
            uninstall_key,
            "VersionMajor",
            version_major.min(u32::MAX as u64) as u32,
        )?;
        set_reg_dword(
            uninstall_key,
            "VersionMinor",
            version_minor.min(u32::MAX as u64) as u32,
        )?;
        set_reg_dword(uninstall_key, "Language", 0x0804)?;
        set_reg_dword(uninstall_key, "NoModify", 1)?;
        set_reg_dword(uninstall_key, "NoRepair", 1)?;
        set_reg_dword(
            uninstall_key,
            "EstimatedSize",
            (bytes / 1024).min(u32::MAX as u64) as u32,
        )?;
        Ok::<(), String>(())
    })();
    unsafe {
        RegCloseKey(uninstall_key);
    }
    uninstall_result?;

    let product_key = create_reg_key(PRODUCT_KEY)?;
    let product_result = (|| {
        set_reg_string(product_key, "Version", VERSION)?;
        set_reg_string(product_key, "InstallLocation", &target.to_string_lossy())?;
        set_reg_string(product_key, "PreviousVersion", &previous_version)?;
        set_reg_string(product_key, "InstallKind", install_kind)?;
        set_reg_string(product_key, "InstallDate", &install_iso)?;
        set_reg_string(product_key, "LastUpdated", &now_full)?;
        set_reg_string(product_key, "InstallerVersion", VERSION)?;
        set_reg_string(product_key, "Installer", &current_exe)?;
        set_reg_string(product_key, "UpdateChannel", "stable")?;
        set_reg_string(
            product_key,
            "ProjectUrl",
            "https://github.com/yunfan007/lyra-player",
        )?;
        set_reg_dword(product_key, "UpdateCount", update_count)?;
        Ok::<(), String>(())
    })();
    unsafe {
        RegCloseKey(product_key);
    }
    product_result?;

    let app_path_key = create_reg_key(APP_PATH_KEY)?;
    let app_path_result = (|| {
        // App Paths 的默认值（空名称）就是可执行文件路径，`Path` 是工作目录。
        set_reg_string(app_path_key, "", &exe.to_string_lossy())?;
        set_reg_string(app_path_key, "Path", &target.to_string_lossy())?;
        Ok::<(), String>(())
    })();
    unsafe {
        RegCloseKey(app_path_key);
    }
    app_path_result?;

    write_file_associations(target)
}

/// 把内置音频后缀绑定到 Lyra：ProgID、`Applications\Lyra.exe`、默认应用能力与逐后缀登记。
/// 只写 HKCU；写完后广播 `SHCNE_ASSOCCHANGED` 让资源管理器立即刷新图标。
fn write_file_associations(target: &Path) -> Result<(), String> {
    let exe = target.join("Lyra.exe");
    let exe_str = exe.to_string_lossy().to_string();
    let icon = format!("{exe_str},0");
    let command = format!("\"{exe_str}\" \"%1\"");

    // ProgID：双击音频文件时 Shell 按这个键决定图标与打开命令
    let progid_key = format!("Software\\Classes\\{PROGID_AUDIO}");
    set_key_value(&progid_key, "", "Lyra 音频文件")?;
    set_key_value(&format!("{progid_key}\\DefaultIcon"), "", &icon)?;
    set_key_value(&format!("{progid_key}\\shell\\open\\command"), "", &command)?;

    // 让「打开方式」和 `start` 能找到 Lyra，并声明支持的音频类型
    set_key_value(
        &format!("{APPLICATIONS_KEY}\\shell\\open\\command"),
        "",
        &command,
    )?;
    set_key_value(APPLICATIONS_KEY, "FriendlyAppName", "Lyra")?;
    set_key_value(
        &format!("{APPLICATIONS_KEY}\\DefaultIcon"),
        "",
        &icon,
    )?;
    let supported = format!("{APPLICATIONS_KEY}\\SupportedTypes");
    for ext in AUDIO_FILE_EXTENSIONS {
        set_key_value(&supported, &format!(".{ext}"), "")?;
    }

    // 逐后缀写入默认值与「用 Lyra 打开」候选；只动当前用户范围。
    // 注意：Windows 10/11 的 UserChoice 优先级高于这里的默认值，且受哈希保护，
    // 安装器不能伪造；如果用户以前选过别的默认播放器，需要用户到系统设置里确认一次，
    // 这里会登记好候选与能力，并在界面提供「设为默认播放器」入口。
    for ext in AUDIO_FILE_EXTENSIONS {
        let cls = format!("Software\\Classes\\.{ext}");
        set_key_value(&cls, "", PROGID_AUDIO)?;
        set_key_value(&format!("{cls}\\OpenWithProgids"), PROGID_AUDIO, "")?;
        let file_exts = format!("{FILE_EXTS_KEY}\\.{ext}\\OpenWithProgids");
        set_key_value(&file_exts, PROGID_AUDIO, "")?;
    }

    // 默认应用（设置 → 应用 → 默认应用）里显示 Lyra 及其能力
    set_key_value(CAPABILITIES_KEY, "ApplicationName", "Lyra")?;
    set_key_value(
        CAPABILITIES_KEY,
        "ApplicationDescription",
        "本地优先的离线音乐播放器",
    )?;
    set_key_value(CAPABILITIES_KEY, "ApplicationIcon", &icon)?;
    let caps_files = format!("{CAPABILITIES_KEY}\\FileAssociations");
    for ext in AUDIO_FILE_EXTENSIONS {
        set_key_value(&caps_files, &format!(".{ext}"), PROGID_AUDIO)?;
    }
    set_key_value(REGISTERED_APPS_KEY, "Lyra", CAPABILITIES_KEY)?;

    notify_association_changed();
    Ok(())
}

/// 创建/打开一个 HKCU 子键并写一个字符串值，写完立刻关闭句柄。
fn set_key_value(path: &str, name: &str, value: &str) -> Result<(), String> {
    let key = create_reg_key(path)?;
    let result = set_reg_string(key, name, value);
    unsafe {
        RegCloseKey(key);
    }
    result
}

/// 打开一个可写的 HKCU 子键；不存在返回 `Ok(None)`。
fn open_reg_key_write(path: &str) -> Result<Option<HKEY>, String> {
    let sub_key = wide(path);
    let mut key: HKEY = 0;
    let rc = unsafe { RegOpenKeyExW(HKEY_CURRENT_USER, sub_key.as_ptr(), 0, KEY_WRITE, &mut key) };
    if rc == ERROR_FILE_NOT_FOUND {
        Ok(None)
    } else if rc != 0 {
        Err(format!("RegOpenKeyExW({path}) = {rc}"))
    } else {
        Ok(Some(key))
    }
}

/// 删掉某个键下的指定值；键或值不存在时静默忽略。
fn delete_reg_value(path: &str, name: &str) {
    if let Ok(Some(key)) = open_reg_key_write(path) {
        let value_name = wide(name);
        unsafe {
            RegDeleteValueW(key, value_name.as_ptr());
            RegCloseKey(key);
        }
    }
}

/// 广播关联变更，让资源管理器/桌面重新读取文件图标与「打开方式」。
fn notify_association_changed() {
    unsafe {
        SHChangeNotify(
            SHCNE_ASSOCCHANGED,
            SHCNF_IDLIST,
            std::ptr::null(),
            std::ptr::null(),
        );
    }
}

/// 清理安装时写入的音频关联：
/// - 每个后缀只删我们加的 `OpenWithProgids\Lyra.AudioFile` 与默认值（仅当它仍指向我们）；
/// - 删掉 ProgID、`Applications\Lyra.exe`、Capabilities 与 RegisteredApplications 登记。
fn unregister_file_associations() {
    for ext in AUDIO_FILE_EXTENSIONS {
        let cls = format!("Software\\Classes\\.{ext}");
        delete_reg_value(&format!("{cls}\\OpenWithProgids"), PROGID_AUDIO);
        delete_reg_value(
            &format!("{FILE_EXTS_KEY}\\.{ext}\\OpenWithProgids"),
            PROGID_AUDIO,
        );
        // 只有默认值仍指向 Lyra 时才清掉，避免误伤用户后来改成别的默认程序
        if let Ok(Some(current)) = read_reg_string(&cls, "") {
            if current.eq_ignore_ascii_case(PROGID_AUDIO) {
                delete_reg_value(&cls, "");
            }
        }
        let cls_wide = wide(&cls);
        unsafe {
            // 仅当键下已无子键/值时才真正删除，失败说明还有别的程序在用，保留
            RegDeleteKeyW(HKEY_CURRENT_USER, cls_wide.as_ptr());
        }
    }
    for path in [
        format!("Software\\Classes\\{PROGID_AUDIO}"),
        APPLICATIONS_KEY.to_string(),
        CAPABILITIES_KEY.to_string(),
    ] {
        let sub_key = wide(&path);
        unsafe {
            RegDeleteTreeW(HKEY_CURRENT_USER, sub_key.as_ptr());
        }
    }
    delete_reg_value(REGISTERED_APPS_KEY, "Lyra");
    notify_association_changed();
}

/// 删除安装器写入的全部注册表项：卸载项、产品状态、App Paths 与音频文件关联。
/// 卸载时只动 HKCU，用户不需要管理员权限。
pub fn delete_registry_entries() {
    unregister_file_associations();
    for path in [UNINSTALL_KEY, PRODUCT_KEY, APP_PATH_KEY] {
        let sub_key = wide(path);
        unsafe {
            RegDeleteTreeW(HKEY_CURRENT_USER, sub_key.as_ptr());
        }
    }
    // 只删空父键：如果将来 `Software\Lyra` 下还有别的组件，不会误伤。
    let parent = wide(PRODUCT_PARENT_KEY);
    unsafe {
        RegDeleteKeyW(HKEY_CURRENT_USER, parent.as_ptr());
    }
}

/// 兼容旧调用名：只删卸载项，保留给早期脚本使用。
pub fn delete_uninstall_entry() {
    delete_registry_entries();
}

/// 清理桌面与开始菜单快捷方式；开始菜单的空文件夹也一并删除，失败忽略。
pub fn remove_shortcuts() {
    if let Some(path) = desktop_shortcut() {
        let _ = fs::remove_file(path);
    }
    if let Some(path) = start_menu_shortcut() {
        let _ = fs::remove_file(&path);
        if let Some(parent) = path.parent() {
            let _ = fs::remove_dir(parent);
        }
    }
}

/// 把错误追加到临时目录的 `LyraSetup.log`。安装器可能没有控制台，
/// 日志是用户反馈问题时唯一能拿到的现场。日志追加失败直接忽略，不能因此让安装失败。
pub fn log_line(message: &str) {
    let path = std::env::temp_dir().join("LyraSetup.log");
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(path) {
        let secs = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let _ = writeln!(file, "[{secs}] {message}");
    }
}

pub fn payload_size_hint() -> u64 {
    // Only used for the preflight copy; the exact value comes from the zip.
    700 * 1024 * 1024
}

pub fn safe_remove_dir(path: &Path) {
    if path.exists() {
        if let Err(err) = fs::remove_dir_all(path) {
            log_line(&format!("remove {} failed: {err}", path.display()));
        }
    }
}

pub fn payload_path() -> PathBuf {
    archive::payload_file_name()
}

pub fn read_local_payload() -> Result<Payload, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    archive::read_payload(&exe).map_err(|e| e.to_string())
}

