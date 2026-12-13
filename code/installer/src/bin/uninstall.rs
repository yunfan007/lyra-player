#![windows_subsystem = "windows"]
// 卸载器：品牌化 Win32 窗口 + 可选删除曲库 + 注册表/快捷方式清理 + 退出后自清理。
//
// 关键难点：正在运行的 exe 不能被删除。做法是把自身复制成
// `%TEMP%\lyra-uninstall-worker.exe`，由它在新进程里等 1 秒、重试删除安装目录，
// 最后再用 cmd 延迟删除 worker 自己。复制失败时退回 cmd 轮询删除。
//
// 静默模式：`/S` 或 `--quiet` 不建窗口，只清程序文件/快捷方式/注册表，
// 默认保留 `%APPDATA%\lyra`（用户曲库与设置）。
use std::ffi::c_void;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use lyra_setup::install;
use lyra_setup::ui::{self, Fonts, Theme};
use lyra_setup::win32::*;

// 卸载器控件 ID 与安装器分开编号，避免日志/自动化混淆。
const ID_PRIMARY: u32 = 2001;
const ID_SECONDARY: u32 = 2002;
const ID_DATA: u32 = 2003;

/** 卸载窗口状态；比安装器简单，没有后台线程与定时器。 */
struct App {
    hwnd: HWND,
    dpi: u32,
    theme: Theme,
    fonts: Fonts,
    bg_brush: HBRUSH,
    white_brush: HBRUSH,
    checkbox: HWND,
    primary: HWND,
    secondary: HWND,
    error: String,
    install_dir: PathBuf,
}

impl App {
    /**
     * 安装目录默认取当前 exe 所在目录——卸载器由安装器复制进安装目录运行，
     * 因此不需要读注册表也能定位。取不到时退回 default_install_dir。
     */
    fn new() -> Self {
        Self {
            hwnd: 0,
            dpi: 96,
            theme: Theme::default(),
            fonts: Fonts {
                f11: 0,
                f12: 0,
                f13: 0,
                f15b: 0,
                f18b: 0,
                f24b: 0,
            },
            bg_brush: 0,
            white_brush: 0,
            checkbox: 0,
            primary: 0,
            secondary: 0,
            error: String::new(),
            install_dir: std::env::current_exe()
                .ok()
                .and_then(|p| p.parent().map(Path::to_path_buf))
                .unwrap_or_else(install::default_install_dir),
        }
    }

    fn scale(&self, value: i32) -> i32 {
        ((value as f32) * (self.dpi as f32) / 96.0).round() as i32
    }

    fn create_controls(&mut self) {
        unsafe {
            let instance = GetModuleHandleW(std::ptr::null());
            self.bg_brush = CreateSolidBrush(self.theme.bg);
            self.white_brush = CreateSolidBrush(self.theme.white);
            let button = wide("BUTTON");
            let check_style = WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_AUTOCHECKBOX;
            self.checkbox = CreateWindowExW(
                0,
                button.as_ptr(),
                wide("同时删除曲库、设置与缓存（不可恢复）").as_ptr(),
                check_style,
                0,
                0,
                10,
                10,
                self.hwnd,
                ID_DATA as HMENU,
                instance,
                std::ptr::null_mut(),
            );
            self.primary = CreateWindowExW(
                0,
                button.as_ptr(),
                wide("卸载").as_ptr(),
                WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_OWNERDRAW,
                0,
                0,
                10,
                10,
                self.hwnd,
                ID_PRIMARY as HMENU,
                instance,
                std::ptr::null_mut(),
            );
            self.secondary = CreateWindowExW(
                0,
                button.as_ptr(),
                wide("取消").as_ptr(),
                WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_OWNERDRAW,
                0,
                0,
                10,
                10,
                self.hwnd,
                ID_SECONDARY as HMENU,
                instance,
                std::ptr::null_mut(),
            );
            for control in [self.checkbox, self.primary, self.secondary] {
                if control != 0 {
                    SendMessageW(control, WM_SETFONT, self.fonts.f13 as WPARAM, 1);
                }
            }
        }
    }

    fn layout(&self) {
        let s = |v: i32| self.scale(v);
        let x = s(32);
        let w = s(496);
        let bh = s(32);
        let by = s(292);
        unsafe {
            if self.checkbox != 0 {
                SetWindowPos(
                    self.checkbox,
                    0,
                    x,
                    s(190),
                    w,
                    s(24),
                    SWP_NOZORDER | SWP_NOACTIVATE,
                );
            }
            if self.primary != 0 {
                SetWindowPos(
                    self.primary,
                    0,
                    x + w - s(88),
                    by,
                    s(88),
                    bh,
                    SWP_NOZORDER | SWP_NOACTIVATE,
                );
            }
            if self.secondary != 0 {
                SetWindowPos(
                    self.secondary,
                    0,
                    x + w - s(88) - s(16) - s(88),
                    by,
                    s(88),
                    bh,
                    SWP_NOZORDER | SWP_NOACTIVATE,
                );
            }
        }
    }

    fn draw(&self, hdc: HDC, client: RECT) {
        let s = |v: i32| self.scale(v);
        let t = &self.theme;
        ui::fill(hdc, client, t.bg);
        ui::fill(hdc, RECT::new(0, 0, client.right, s(84)), t.sidebar);
        ui::icon(hdc, s(32), s(20), s(40));
        ui::text_in(
            hdc,
            "卸载 Lyra",
            s(84),
            s(20),
            s(300),
            s(30),
            self.fonts.f24b,
            t.white,
            DT_LEFT | DT_SINGLELINE,
        );
        ui::text_in(
            hdc,
            "移除程序文件、快捷方式与卸载登记",
            s(84),
            s(52),
            s(380),
            s(20),
            self.fonts.f12,
            t.amber,
            DT_LEFT | DT_SINGLELINE,
        );

        let x = s(32);
        let w = s(496);
        ui::text_in(
            hdc,
            "将从以下位置卸载：",
            x,
            s(108),
            w,
            s(22),
            self.fonts.f13,
            t.ink,
            DT_LEFT | DT_SINGLELINE,
        );
        let path_rect = RECT::new(x, s(134), w, s(44));
        ui::round_rect(hdc, path_rect, 4, t.white, t.border, 1);
        ui::text_in(
            hdc,
            &self.install_dir.to_string_lossy(),
            x + s(12),
            s(144),
            w - s(24),
            s(24),
            self.fonts.f12,
            t.ink,
            DT_LEFT | DT_SINGLELINE | DT_END_ELLIPSIS,
        );

        ui::text_in(
            hdc,
            "默认保留曲库与设置，方便以后重新安装。",
            x,
            s(224),
            w,
            s(20),
            self.fonts.f12,
            t.muted,
            DT_LEFT | DT_SINGLELINE,
        );
        if !self.error.is_empty() {
            ui::text_in(
                hdc,
                &self.error,
                x,
                s(250),
                w,
                s(20),
                self.fonts.f12,
                t.error,
                DT_LEFT | DT_SINGLELINE | DT_END_ELLIPSIS,
            );
        }

        ui::line(hdc, x, s(270), x + w, s(270), t.border, 1);
        ui::text_in(
            hdc,
            &format!("Lyra {} · 卸载程序", install::VERSION),
            x,
            s(276),
            s(260),
            s(18),
            self.fonts.f11,
            t.muted,
            DT_LEFT | DT_SINGLELINE,
        );
    }

    /**
     * 执行卸载。
     * 顺序：确认程序未运行 → 删快捷方式/注册表 →（可选）删数据目录 →
     * 删安装目录里除自身外的所有内容 → 启动 cleanup worker 处理自身和空目录。
     * 删除失败不弹错，只写日志：卸载应尽量走到最后一步。
     */
    fn uninstall(&mut self) {
        if install::is_app_locked(&self.install_dir) {
            self.error = "Lyra 正在运行，请先退出程序。".into();
            unsafe {
                InvalidateRect(self.hwnd, std::ptr::null(), 0);
            }
            return;
        }
        let delete_data = check_state(self.checkbox);
        let data = install::data_dir();
        install::remove_shortcuts();
        install::delete_registry_entries();
        if delete_data {
            install::safe_remove_dir(&data);
        }
        let exe = std::env::current_exe().ok();
        if let Ok(entries) = fs::read_dir(&self.install_dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if let Some(exe) = &exe {
                    if path == *exe {
                        continue;
                    }
                }
                if path.is_dir() {
                    let _ = fs::remove_dir_all(&path);
                } else {
                    let _ = fs::remove_file(&path);
                }
            }
        }
        schedule_cleanup(&self.install_dir);
        unsafe {
            DestroyWindow(self.hwnd);
        }
    }
}

impl Drop for App {
    fn drop(&mut self) {
        self.fonts.delete();
        unsafe {
            if self.bg_brush != 0 {
                DeleteObject(self.bg_brush);
            }
            if self.white_brush != 0 {
                DeleteObject(self.white_brush);
            }
        }
    }
}

/**
 * 启动自清理 worker。
 *
 * 先把当前 exe 复制到 TEMP（运行中的文件本身不能删），再以
 * `--cleanup-worker <安装目录>` 启动它；worker 不依赖安装目录里的任何文件，
 * 所以安装目录可以先被删空。
 */
fn schedule_cleanup(path: &Path) {
    let Ok(current) = std::env::current_exe() else {
        install::log_line("schedule cleanup: current_exe failed");
        return;
    };
    let worker = std::env::temp_dir().join("lyra-uninstall-worker.exe");
    let _ = fs::remove_file(&worker);
    if let Err(err) = fs::copy(&current, &worker) {
        install::log_line(&format!("copy cleanup worker failed: {err}"));
        fallback_cleanup(path);
        return;
    }
    match Command::new(&worker)
        .current_dir(std::env::temp_dir())
        .args(["--cleanup-worker", &path.to_string_lossy()])
        .spawn()
    {
        Ok(_) => install::log_line(&format!("cleanup worker started: {}", path.display())),
        Err(err) => {
            install::log_line(&format!("start cleanup worker failed: {err}"));
            fallback_cleanup(path);
        }
    }
}

/**
 * 兜底清理：worker 复制/启动失败时，用 cmd 循环 30 次尝试 rmdir。
 * `ping 127.0.0.1 -n 2` 是旧式 sleep（约 1 秒），比 timeout 更兼容无控制台环境。
 */
fn fallback_cleanup(path: &Path) {
    let script = format!(
        "for /L %i in (1,1,30) do @(rmdir /s /q \"{}\" 2>nul & if not exist \"{}\" exit /b 0 & ping 127.0.0.1 -n 2 >nul)",
        path.to_string_lossy(),
        path.to_string_lossy()
    );
    let _ = Command::new("cmd.exe")
        .current_dir(std::env::temp_dir())
        .args(["/C", &script])
        .spawn()
        .map_err(|e| install::log_line(&format!("fallback cleanup failed: {e}")));
}

/**
 * worker 主逻辑：等 1 秒让原卸载进程退出，然后最多重试 40 次（约 20 秒）删目录。
 * 杀软/索引器短暂占用文件很常见，所以失败后继续等，不立刻放弃。
 * 目录删完后再用 cmd 延迟 2 秒删除 worker 自己。
 */
fn cleanup_worker(path: &Path) {
    std::thread::sleep(Duration::from_secs(1));
    let mut removed = false;
    for _ in 0..40 {
        match fs::remove_dir_all(path) {
            Ok(()) => {
                removed = true;
                break;
            }
            Err(_) => {
                if !path.exists() {
                    removed = true;
                    break;
                }
                std::thread::sleep(Duration::from_millis(500));
            }
        }
    }
    install::log_line(&format!(
        "cleanup worker {}: {}",
        if removed { "done" } else { "failed" },
        path.display()
    ));
    if let Ok(current) = std::env::current_exe() {
        let script = format!(
            "ping 127.0.0.1 -n 3 >nul & del /f /q \"{}\"",
            current.to_string_lossy()
        );
        let _ = Command::new("cmd.exe")
            .current_dir(std::env::temp_dir())
            .args(["/C", &script])
            .spawn();
    }
}

/** 与安装器同构的窗口过程：WM_CREATE 接管 App，WM_DESTROY 收回所有权。 */
unsafe extern "system" fn wndproc(
    hwnd: HWND,
    msg: UINT,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    if msg == WM_CREATE {
        let create = &*(lparam as *const CREATESTRUCTW);
        let app = &mut *(create.lpCreateParams as *mut App);
        app.hwnd = hwnd;
        SetWindowLongPtrW(hwnd, GWLP_USERDATA, create.lpCreateParams as isize);
        let dpi = GetDpiForWindow(hwnd);
        app.dpi = if dpi >= 72 { dpi } else { 96 };
        app.fonts = Fonts::new(app.dpi);
        app.create_controls();
        app.layout();
        return 0;
    }

    let ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut App;
    if ptr.is_null() {
        return DefWindowProcW(hwnd, msg, wparam, lparam);
    }
    let app = &mut *ptr;

    match msg {
        WM_PAINT => {
            let mut ps = PAINTSTRUCT {
                hdc: 0,
                fErase: 0,
                rcPaint: RECT::default(),
                fRestore: 0,
                fIncUpdate: 0,
                rgbReserved: [0; 32],
            };
            let hdc = BeginPaint(hwnd, &mut ps);
            let mut client = RECT::default();
            GetClientRect(hwnd, &mut client);
            if client.width() <= 0 || client.height() <= 0 {
                EndPaint(hwnd, &ps);
                return 0;
            }
            let mem = CreateCompatibleDC(hdc);
            let bitmap = CreateCompatibleBitmap(hdc, client.width(), client.height());
            let old = SelectObject(mem, bitmap);
            app.draw(mem, client);
            BitBlt(
                hdc,
                0,
                0,
                client.width(),
                client.height(),
                mem,
                0,
                0,
                SRCCOPY,
            );
            SelectObject(mem, old);
            DeleteObject(bitmap);
            DeleteDC(mem);
            EndPaint(hwnd, &ps);
            0
        }
        WM_ERASEBKGND => 1,
        WM_CTLCOLORBTN | WM_CTLCOLORSTATIC => {
            let hdc = wparam as HDC;
            SetTextColor(hdc, app.theme.ink);
            SetBkColor(hdc, app.theme.bg);
            app.bg_brush
        }
        WM_DRAWITEM => {
            let item = &*(lparam as *const DRAWITEMSTRUCT);
            let label = get_text(item.hwndItem);
            ui::button(
                item.hDC,
                item.rcItem,
                &label,
                item.CtlID == ID_PRIMARY,
                item.itemState,
                app.fonts.f13,
                &app.theme,
            );
            1
        }
        WM_COMMAND => {
            if hiword(wparam) != 0 {
                return 0;
            }
            match loword(wparam) {
                ID_PRIMARY => app.uninstall(),
                ID_SECONDARY => {
                    DestroyWindow(hwnd);
                }
                _ => {}
            }
            0
        }
        WM_KEYDOWN => {
            if wparam == VK_RETURN {
                SendMessageW(hwnd, WM_COMMAND, ID_PRIMARY as WPARAM, 0);
            } else if wparam == VK_ESCAPE {
                DestroyWindow(hwnd);
            }
            0
        }
        WM_DPICHANGED => {
            let dpi = hiword(wparam);
            if dpi >= 72 {
                app.dpi = dpi;
            }
            let suggested = &*(lparam as *const RECT);
            SetWindowPos(
                hwnd,
                0,
                suggested.left,
                suggested.top,
                suggested.width(),
                suggested.height(),
                SWP_NOZORDER | SWP_NOACTIVATE,
            );
            app.fonts.delete();
            app.fonts = Fonts::new(app.dpi);
            for control in [app.checkbox, app.primary, app.secondary] {
                if control != 0 {
                    SendMessageW(control, WM_SETFONT, app.fonts.f13 as WPARAM, 1);
                }
            }
            app.layout();
            InvalidateRect(hwnd, std::ptr::null(), 0);
            0
        }
        WM_CLOSE => {
            DestroyWindow(hwnd);
            0
        }
        WM_DESTROY => {
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
            drop(Box::from_raw(ptr));
            PostQuitMessage(0);
            0
        }
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}

/**
 * 入口分三种：
 * 1. `--cleanup-worker <dir>`：worker 模式，不建窗口，删完即退；
 * 2. `/S` 或 `--quiet`：静默卸载，保留用户数据；
 * 3. 默认：建窗口让用户确认，可选勾选删除曲库。
 */
fn main() {
    let args: Vec<String> = std::env::args().collect();
    if let Some(pos) = args.iter().position(|arg| arg == "--cleanup-worker") {
        if let Some(dir) = args.get(pos + 1) {
            cleanup_worker(Path::new(dir));
        }
        return;
    }
    let quiet = args
        .iter()
        .any(|arg| arg.eq_ignore_ascii_case("/S") || arg.eq_ignore_ascii_case("--quiet"));
    let install_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf))
        .unwrap_or_else(install::default_install_dir);

    if quiet {
        if install::is_app_locked(&install_dir) {
            install::log_line("quiet uninstall blocked: Lyra.exe is running");
            std::process::exit(2);
        }
        install::remove_shortcuts();
        install::delete_registry_entries();
        let exe = std::env::current_exe().ok();
        if let Ok(entries) = fs::read_dir(&install_dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if let Some(exe) = &exe {
                    if path == *exe {
                        continue;
                    }
                }
                if path.is_dir() {
                    let _ = fs::remove_dir_all(&path);
                } else {
                    let _ = fs::remove_file(&path);
                }
            }
        }
        schedule_cleanup(&install_dir);
        return;
    }

    unsafe {
        if SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) == 0 {
            SetProcessDPIAware();
        }
        let dpi = GetDpiForSystem().max(96);
        let style = WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU;
        let mut rect = RECT::new(
            0,
            0,
            ((560.0 * dpi as f32 / 96.0).round()) as i32,
            ((360.0 * dpi as f32 / 96.0).round()) as i32,
        );
        AdjustWindowRectExForDpi(&mut rect, style, 0, 0, dpi);
        let class_name = wide("LyraUninstallWindow");
        let window_name = wide("卸载 Lyra");
        let instance = GetModuleHandleW(std::ptr::null());
        let cursor = LoadCursorW(0, IDC_ARROW as *const u16);
        let icon = LoadIconW(instance, make_int_resource(1));
        let class = WNDCLASSEXW {
            cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
            style: 0,
            lpfnWndProc: Some(wndproc),
            cbClsExtra: 0,
            cbWndExtra: 0,
            hInstance: instance,
            hIcon: icon,
            hCursor: cursor,
            hbrBackground: 0,
            lpszMenuName: std::ptr::null(),
            lpszClassName: class_name.as_ptr(),
            hIconSm: icon,
        };
        if RegisterClassExW(&class) == 0 {
            install::log_line("uninstall RegisterClassExW failed");
            return;
        }
        let app = Box::new(App::new());
        let app_ptr = Box::into_raw(app);
        let hwnd = CreateWindowExW(
            WS_EX_APPWINDOW,
            class_name.as_ptr(),
            window_name.as_ptr(),
            style,
            0x80000000u32 as i32,
            0x80000000u32 as i32,
            rect.width(),
            rect.height(),
            0,
            0,
            instance,
            app_ptr as *mut c_void,
        );
        if hwnd == 0 {
            drop(Box::from_raw(app_ptr));
            return;
        }
        ShowWindow(hwnd, SW_SHOWNORMAL);
        UpdateWindow(hwnd);
        let mut msg = std::mem::zeroed::<MSG>();
        while GetMessageW(&mut msg, 0, 0, 0) > 0 {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }
}
