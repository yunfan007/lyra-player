#![windows_subsystem = "windows"]
// 安装器主程序：原生 Win32 窗口 + 四态状态机 + 后台安装线程 + 静默入口。
//
// 结构：
// - `App` 持有窗口、控件句柄、主题、字体和安装任务状态；
// - `wndproc` 只做消息分派，绘制/布局/校验都在 `App` 方法里；
// - 安装线程通过 `Arc<Mutex<JobState>>` 回报进度，UI 用 50ms 定时器轮询；
// - `/S`、`--silent`、`/D=`、`--dir=` 走无窗口的 `run_silent`；
// - `--version` / `--help` / `--pack ...` 走命令行分支，不创建窗口。
//
// 线程模型：所有 Win32 调用都在主线程；后台线程只做文件 IO，不碰 HWND。
// 资源模型：App 通过 WM_CREATE 的 lpCreateParams 传入，WM_DESTROY 时 Box::from_raw 收回；
// 字体/画刷在 Drop 里释放，避免 GDI 句柄泄漏。
use std::ffi::c_void;
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use lyra_setup::install::{self, InstallOptions, InstalledInfo, JobState, Phase};
use lyra_setup::ui::{self, Fonts, Theme};
use lyra_setup::win32::*;

// 控件 ID：WM_COMMAND 靠它区分按钮；数值一旦发布就不要改，避免旧自动化脚本失效。
const ID_PRIMARY: u32 = 1001;
const ID_SECONDARY: u32 = 1002;
const ID_BROWSE: u32 = 1003;
const ID_DESKTOP: u32 = 1004;
const ID_STARTMENU: u32 = 1005;
const ID_LAUNCH: u32 = 1006;
const ID_OPEN: u32 = 1007;
const ID_PATH: u32 = 1008;
const ID_SET_DEFAULT: u32 = 1009;
// 轮询安装线程的定时器 ID；50ms 足够顺滑，又不会让 UI 线程空转。
const TIMER_JOB: usize = 1;

/** 四个页面状态；Error 复用第 2 步的侧栏进度点，表示「安装阶段失败」。 */
#[derive(Clone, Copy, PartialEq, Eq)]
enum Step {
    Choose,
    Installing,
    Done,
    Error,
}

impl Step {
    fn index(self) -> i32 {
        match self {
            Step::Choose => 1,
            Step::Installing => 2,
            Step::Done => 3,
            Step::Error => 2,
        }
    }
}

/**
 * 窗口与安装任务的全部状态。
 * 控件句柄在 WM_CREATE 后有效；`job`/`cancel` 与后台线程共享，
 * 其余字段只在 UI 线程读写，因此不需要额外加锁。
 */
struct App {
    hwnd: HWND,
    dpi: u32,
    theme: Theme,
    fonts: Fonts,
    bg_brush: HBRUSH,
    white_brush: HBRUSH,
    step: Step,
    path_edit: HWND,
    browse: HWND,
    check_desktop: HWND,
    check_start: HWND,
    check_launch: HWND,
    primary: HWND,
    secondary: HWND,
    open_dir: HWND,
    set_default: HWND,
    form_error: String,
    error_text: String,
    result_dir: PathBuf,
    /// 启动时从注册表读到的旧安装信息，用于决定「升级 / 修复 / 降级」。
    installed: Option<InstalledInfo>,
    job: Arc<Mutex<JobState>>,
    cancel: Arc<AtomicBool>,
    timer_on: bool,
}

impl App {
    fn new() -> Self {
        // 注册表里有旧安装且目录仍然存在时，默认装回原位置；
        // 这样用户双击新安装包就是「升级」，不会莫名其妙多出一份程序。
        let installed = install::installed_info();
        let result_dir = installed
            .as_ref()
            .filter(|info| info.location_exists)
            .map(|info| info.location.clone())
            .unwrap_or_else(install::default_install_dir);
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
            step: Step::Choose,
            path_edit: 0,
            browse: 0,
            check_desktop: 0,
            check_start: 0,
            check_launch: 0,
            primary: 0,
            secondary: 0,
            open_dir: 0,
            set_default: 0,
            form_error: String::new(),
            error_text: String::new(),
            result_dir,
            installed,
            job: Arc::new(Mutex::new(JobState::default())),
            cancel: Arc::new(AtomicBool::new(false)),
            timer_on: false,
        }
    }

    /// 选择位置页顶部的一句话说明：告诉用户这次是全新安装、升级还是修复。
    fn install_hint(&self) -> String {
        let Some(info) = &self.installed else {
            return "把本地音乐库放到这台电脑上。安装过程不会上传任何文件。".into();
        };
        if !info.location_exists {
            return "检测到旧的安装记录，但程序目录不存在，将按全新安装处理。".into();
        }
        match install::compare_versions(&info.version, install::VERSION) {
            std::cmp::Ordering::Less => format!(
                "检测到 Lyra {}，将升级到 {}，曲库与设置保留。",
                info.version,
                install::VERSION
            ),
            std::cmp::Ordering::Equal => {
                format!("已安装 Lyra {}，将覆盖程序文件并修复安装。", info.version)
            }
            std::cmp::Ordering::Greater => {
                format!("已安装 Lyra {}，高于当前安装包，请先卸载。", info.version)
            }
        }
    }

    fn install_hint_color(&self) -> u32 {
        let Some(info) = &self.installed else {
            return self.theme.muted;
        };
        if info.location_exists
            && install::compare_versions(&info.version, install::VERSION)
                == std::cmp::Ordering::Greater
        {
            self.theme.error
        } else {
            self.theme.teal
        }
    }

    /// 完成页的说明文字：升级和修复不说成「第一次安装」。
    fn done_lead(&self) -> String {
        let Some(info) = &self.installed else {
            return "程序文件已经就位，可以开始整理你的本地音乐了。".into();
        };
        if !info.location_exists {
            return "程序文件已经就位，可以开始整理你的本地音乐了。".into();
        }
        match install::compare_versions(&info.version, install::VERSION) {
            std::cmp::Ordering::Less => format!(
                "已从 {} 升级到 {}，曲库与设置保持不变。",
                info.version,
                install::VERSION
            ),
            std::cmp::Ordering::Equal => "程序文件已覆盖，安装已修复。".into(),
            std::cmp::Ordering::Greater => "程序文件已经就位，可以开始整理你的本地音乐了。".into(),
        }
    }

    fn scale(&self, value: i32) -> i32 {
        ((value as f32) * (self.dpi as f32) / 96.0).round() as i32
    }

    /**
     * 一次性创建所有控件。
     * 坐标先随便给，真正位置由 `layout()` 按当前步骤和 DPI 计算；
     * 所有按钮用 BS_OWNERDRAW，绘制交给 ui::button，保证和自绘主题一致。
     */
    fn create_controls(&mut self) {
        unsafe {
            let instance = GetModuleHandleW(std::ptr::null());
            self.bg_brush = CreateSolidBrush(self.theme.bg);
            self.white_brush = CreateSolidBrush(self.theme.white);

            let edit_class = wide("EDIT");
            self.path_edit = CreateWindowExW(
                0,
                edit_class.as_ptr(),
                wide(&self.result_dir.to_string_lossy()).as_ptr(),
                WS_CHILD | WS_VISIBLE | WS_TABSTOP | ES_LEFT | ES_AUTOHSCROLL,
                0,
                0,
                10,
                10,
                self.hwnd,
                ID_PATH as HMENU,
                instance,
                std::ptr::null_mut(),
            );

            let button_class = wide("BUTTON");
            let check_style = WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_AUTOCHECKBOX;
            self.browse = CreateWindowExW(
                0,
                button_class.as_ptr(),
                wide("浏览…").as_ptr(),
                WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_OWNERDRAW,
                0,
                0,
                10,
                10,
                self.hwnd,
                ID_BROWSE as HMENU,
                instance,
                std::ptr::null_mut(),
            );
            self.check_desktop = CreateWindowExW(
                0,
                button_class.as_ptr(),
                wide("创建桌面快捷方式").as_ptr(),
                check_style,
                0,
                0,
                10,
                10,
                self.hwnd,
                ID_DESKTOP as HMENU,
                instance,
                std::ptr::null_mut(),
            );
            self.check_start = CreateWindowExW(
                0,
                button_class.as_ptr(),
                wide("创建开始菜单快捷方式").as_ptr(),
                check_style,
                0,
                0,
                10,
                10,
                self.hwnd,
                ID_STARTMENU as HMENU,
                instance,
                std::ptr::null_mut(),
            );
            self.check_launch = CreateWindowExW(
                0,
                button_class.as_ptr(),
                wide("安装完成后启动 Lyra").as_ptr(),
                check_style,
                0,
                0,
                10,
                10,
                self.hwnd,
                ID_LAUNCH as HMENU,
                instance,
                std::ptr::null_mut(),
            );
            self.primary = CreateWindowExW(
                0,
                button_class.as_ptr(),
                wide("安装").as_ptr(),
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
                button_class.as_ptr(),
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
            self.open_dir = CreateWindowExW(
                0,
                button_class.as_ptr(),
                wide("打开安装目录").as_ptr(),
                WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_OWNERDRAW,
                0,
                0,
                10,
                10,
                self.hwnd,
                ID_OPEN as HMENU,
                instance,
                std::ptr::null_mut(),
            );
            self.set_default = CreateWindowExW(
                0,
                button_class.as_ptr(),
                wide("设为默认播放器").as_ptr(),
                WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_OWNERDRAW,
                0,
                0,
                10,
                10,
                self.hwnd,
                ID_SET_DEFAULT as HMENU,
                instance,
                std::ptr::null_mut(),
            );

            for control in [
                self.path_edit,
                self.browse,
                self.check_desktop,
                self.check_start,
                self.check_launch,
                self.primary,
                self.secondary,
                self.open_dir,
                self.set_default,
            ] {
                if control != 0 {
                    SendMessageW(control, WM_SETFONT, self.fonts.f13 as WPARAM, 1);
                }
            }
            if self.path_edit != 0 {
                SendMessageW(
                    self.path_edit,
                    EM_SETMARGINS,
                    (EC_LEFTMARGIN | EC_RIGHTMARGIN) as WPARAM,
                    (8usize | (8usize << 16)) as LPARAM,
                );
            }

            set_check(self.check_desktop, true);
            set_check(self.check_start, true);
            set_check(self.check_launch, true);
        }
    }

    fn apply_fonts(&self) {
        unsafe {
            for control in [
                self.path_edit,
                self.browse,
                self.check_desktop,
                self.check_start,
                self.check_launch,
                self.primary,
                self.secondary,
                self.open_dir,
                self.set_default,
            ] {
                if control != 0 {
                    SendMessageW(control, WM_SETFONT, self.fonts.f13 as WPARAM, 1);
                }
            }
        }
    }

    /** 每次切页先全部隐藏，再按步骤显示需要的控件；避免上一页的按钮残留在新页面上。 */
    fn hide_all(&self) {
        unsafe {
            for control in [
                self.path_edit,
                self.browse,
                self.check_desktop,
                self.check_start,
                self.check_launch,
                self.primary,
                self.secondary,
                self.open_dir,
                self.set_default,
            ] {
                if control != 0 {
                    ShowWindow(control, SW_HIDE);
                }
            }
        }
    }

    /**
     * 按当前步骤摆放控件。
     * 右侧内容区固定从 x=232、宽 504（96DPI 基准），所有尺寸经 `scale()` 乘 DPI；
     * 按钮统一底部对齐（by=456），主按钮靠右，次按钮在它左边。
     */
    fn layout(&self) {
        let s = |v: i32| self.scale(v);
        let x = s(232);
        let w = s(504);
        let bh = s(32);
        let by = s(456);
        let primary_w = s(104);
        let secondary_w = s(88);
        let primary_x = x + w - primary_w;
        let secondary_x = primary_x - s(16) - secondary_w;

        unsafe {
            self.hide_all();
            let show = |control: HWND| {
                if control != 0 {
                    ShowWindow(control, SW_SHOW);
                }
            };
            let place = |control: HWND, x: i32, y: i32, w: i32, h: i32| {
                if control != 0 {
                    SetWindowPos(control, 0, x, y, w, h, SWP_NOZORDER | SWP_NOACTIVATE);
                }
            };

            match self.step {
                Step::Choose => {
                    show(self.path_edit);
                    show(self.browse);
                    show(self.check_desktop);
                    show(self.check_start);
                    show(self.check_launch);
                    show(self.primary);
                    show(self.secondary);
                    place(self.path_edit, x, s(148), s(392), bh);
                    place(self.browse, s(640), s(148), s(96), bh);
                    place(self.check_desktop, x, s(224), w, s(24));
                    place(self.check_start, x, s(252), w, s(24));
                    place(self.check_launch, x, s(280), w, s(24));
                    place(self.primary, primary_x, by, primary_w, bh);
                    place(self.secondary, secondary_x, by, secondary_w, bh);
                    set_text(self.primary, "安装");
                    set_text(self.secondary, "取消");
                    set_text(self.check_launch, "安装完成后启动 Lyra");
                }
                Step::Installing => {
                    show(self.secondary);
                    place(self.secondary, x + w - secondary_w, by, secondary_w, bh);
                    set_text(self.secondary, "取消");
                    EnableWindow(self.secondary, 1);
                }
                Step::Done => {
                    show(self.check_launch);
                    show(self.open_dir);
                    show(self.set_default);
                    show(self.primary);
                    place(self.check_launch, x, s(224), w, s(24));
                    let finish_w = s(80);
                    let open_w = s(128);
                    let default_w = s(128);
                    let finish_x = x + w - finish_w;
                    let open_x = finish_x - s(16) - open_w;
                    let default_x = open_x - s(16) - default_w;
                    place(self.set_default, default_x, by, default_w, bh);
                    place(self.open_dir, open_x, by, open_w, bh);
                    place(self.primary, finish_x, by, finish_w, bh);
                    set_text(self.check_launch, "立即启动 Lyra");
                    set_text(self.set_default, "设为默认播放器");
                    set_text(self.primary, "完成");
                }
                Step::Error => {
                    show(self.primary);
                    show(self.secondary);
                    let retry_w = s(80);
                    let close_w = s(80);
                    let retry_x = x + w - retry_w;
                    let close_x = retry_x - s(16) - close_w;
                    place(self.secondary, close_x, by, close_w, bh);
                    place(self.primary, retry_x, by, retry_w, bh);
                    set_text(self.primary, "重试");
                    set_text(self.secondary, "关闭");
                }
            }
        }
        self.invalidate();
    }

    fn invalidate(&self) {
        unsafe {
            InvalidateRect(self.hwnd, std::ptr::null(), 0);
        }
    }

    /**
     * 整窗绘制入口（在内存 DC 上画，WM_PAINT 再 BitBlt，防止闪烁）。
     * 左侧固定炭黑步骤栏，右侧按步骤画内容。
     */
    fn draw(&self, hdc: HDC, client: RECT) {
        let s = |v: i32| self.scale(v);
        let t = &self.theme;
        ui::fill(hdc, client, t.bg);
        ui::fill(hdc, RECT::new(0, 0, s(208), client.bottom), t.sidebar);
        self.draw_sidebar(hdc);
        match self.step {
            Step::Choose => self.draw_choose(hdc),
            Step::Installing => self.draw_installing(hdc),
            Step::Done => self.draw_done(hdc),
            Step::Error => self.draw_error(hdc),
        }
    }

    /**
     * 左侧品牌栏：图标、名称、三步进度点、版本与本机安装说明。
     * `state`：0 当前、1 已完成、2 未开始；完成步骤的连线用强调色。
     */
    fn draw_sidebar(&self, hdc: HDC) {
        let s = |v: i32| self.scale(v);
        let t = &self.theme;
        ui::icon(hdc, s(24), s(24), s(40));
        ui::text_in(
            hdc,
            "LYRA",
            s(76),
            s(22),
            s(110),
            s(28),
            self.fonts.f18b,
            t.white,
            DT_LEFT | DT_VCENTER | DT_SINGLELINE,
        );
        ui::text_in(
            hdc,
            "天琴 · 本地音乐",
            s(76),
            s(50),
            s(120),
            s(20),
            self.fonts.f12,
            t.amber,
            DT_LEFT | DT_SINGLELINE,
        );

        let labels = ["选择位置", "安装", "完成"];
        let current = self.step.index();
        for (i, label) in labels.iter().enumerate() {
            let index = i as i32 + 1;
            let y = s(168 + i as i32 * 52);
            let state = if index < current {
                1
            } else if index == current {
                0
            } else {
                2
            };
            ui::step_dot(hdc, s(36), y, index, state, t, self.fonts.f11, self.dpi);
            let color = if index <= current {
                t.white
            } else {
                t.sidebar_muted
            };
            ui::text_in(
                hdc,
                label,
                s(60),
                y - s(10),
                s(130),
                s(22),
                self.fonts.f13,
                color,
                DT_LEFT | DT_VCENTER | DT_SINGLELINE,
            );
            if i < 2 {
                let line_color = if index < current {
                    t.teal
                } else {
                    t.sidebar_muted
                };
                ui::line(hdc, s(36), y + s(11), s(36), y + s(41), line_color, 1);
            }
        }

        ui::line(hdc, s(24), s(414), s(184), s(414), t.sidebar_muted, 1);
        ui::text_in(
            hdc,
            &format!("Lyra {}", install::VERSION),
            s(24),
            s(428),
            s(160),
            s(20),
            self.fonts.f12,
            t.white,
            DT_LEFT | DT_SINGLELINE,
        );
        ui::text_in(
            hdc,
            "本地 · 离线安装",
            s(24),
            s(450),
            s(160),
            s(20),
            self.fonts.f12,
            t.sidebar_muted,
            DT_LEFT | DT_SINGLELINE,
        );
    }

    /**
     * 选择位置页：路径输入、浏览、三个快捷方式勾选，以及数据目录/空间提示。
     * 输入框边框是自绘的，Edit 控件本身透明叠在上面。
     */
    fn draw_choose(&self, hdc: HDC) {
        let s = |v: i32| self.scale(v);
        let t = &self.theme;
        let x = s(232);
        let w = s(504);
        ui::text_in(
            hdc,
            "安装 Lyra",
            x,
            s(30),
            w,
            s(38),
            self.fonts.f24b,
            t.ink,
            DT_LEFT | DT_SINGLELINE,
        );
        let hint = self.install_hint();
        ui::text_in(
            hdc,
            &hint,
            x,
            s(72),
            w,
            s(24),
            self.fonts.f13,
            self.install_hint_color(),
            DT_LEFT | DT_SINGLELINE | DT_END_ELLIPSIS,
        );
        ui::text_in(
            hdc,
            "安装位置",
            x,
            s(122),
            s(160),
            s(20),
            self.fonts.f13,
            t.ink,
            DT_LEFT | DT_SINGLELINE,
        );

        let edit = RECT::new(x - 1, s(147), s(394), s(34));
        ui::round_rect(hdc, edit, 4, t.white, t.border, 1);

        if self.form_error.is_empty() {
            ui::text_in(
                hdc,
                "建议使用默认位置。安装包约 420 MB，安装后约 700 MB。",
                x,
                s(190),
                w,
                s(20),
                self.fonts.f12,
                t.muted,
                DT_LEFT | DT_SINGLELINE | DT_END_ELLIPSIS,
            );
        } else {
            ui::text_in(
                hdc,
                &self.form_error,
                x,
                s(190),
                w,
                s(20),
                self.fonts.f12,
                t.error,
                DT_LEFT | DT_SINGLELINE | DT_END_ELLIPSIS,
            );
        }

        let box_rect = RECT::new(x, s(320), w, s(80));
        ui::round_rect(hdc, box_rect, 4, t.soft, t.border, 1);
        ui::text_in(
            hdc,
            "数据与空间",
            x + s(12),
            s(330),
            w - s(24),
            s(20),
            self.fonts.f13,
            t.ink,
            DT_LEFT | DT_SINGLELINE,
        );
        let data = install::data_dir();
        ui::text_in(
            hdc,
            &format!("数据目录：{}", data.to_string_lossy()),
            x + s(12),
            s(350),
            w - s(24),
            s(18),
            self.fonts.f12,
            t.muted,
            DT_LEFT | DT_SINGLELINE | DT_END_ELLIPSIS,
        );
        ui::text_in(
            hdc,
            "卸载时默认保留曲库与设置；安装需要约 700 MB 可用空间。",
            x + s(12),
            s(370),
            w - s(24),
            s(18),
            self.fonts.f12,
            t.muted,
            DT_LEFT | DT_SINGLELINE,
        );

        ui::line(hdc, x, s(432), x + w, s(432), t.border, 1);
        ui::text_in(
            hdc,
            &format!("Lyra {} · Windows 10/11 · x64", install::VERSION),
            x,
            s(438),
            s(260),
            s(18),
            self.fonts.f11,
            t.muted,
            DT_LEFT | DT_SINGLELINE,
        );
    }

    /**
     * 安装中页：状态文案、百分比、进度条、当前写入文件。
     * 这里每次都 lock 一次 JobState 并 clone，锁只覆盖拷贝，不覆盖绘制。
     */
    fn draw_installing(&self, hdc: HDC) {
        let s = |v: i32| self.scale(v);
        let t = &self.theme;
        let x = s(232);
        let w = s(504);
        let job = self.job.lock().unwrap().clone();

        ui::text_in(
            hdc,
            "正在安装",
            x,
            s(30),
            w,
            s(38),
            self.fonts.f24b,
            t.ink,
            DT_LEFT | DT_SINGLELINE,
        );
        ui::text_in(
            hdc,
            "请保持此窗口打开。安装期间可以继续使用电脑。",
            x,
            s(72),
            w,
            s(24),
            self.fonts.f13,
            t.muted,
            DT_LEFT | DT_SINGLELINE,
        );
        ui::text_in(
            hdc,
            &job.status,
            x,
            s(160),
            s(360),
            s(26),
            self.fonts.f15b,
            t.ink,
            DT_LEFT | DT_SINGLELINE | DT_END_ELLIPSIS,
        );
        ui::text_in(
            hdc,
            &format!("{}%", job.percent.clamp(0, 100)),
            x + w - s(80),
            s(158),
            s(80),
            s(28),
            self.fonts.f18b,
            t.amber,
            DT_RIGHT | DT_SINGLELINE,
        );
        ui::progress(hdc, RECT::new(x, s(196), w, s(10)), job.percent, t);
        ui::text_in(
            hdc,
            &job.detail,
            x,
            s(218),
            w,
            s(20),
            self.fonts.f12,
            t.muted,
            DT_LEFT | DT_SINGLELINE | DT_END_ELLIPSIS,
        );

        let box_rect = RECT::new(x, s(272), w, s(80));
        ui::round_rect(hdc, box_rect, 4, t.soft, t.border, 1);
        ui::text_in(
            hdc,
            "正在写入：",
            x + s(12),
            s(282),
            s(90),
            s(20),
            self.fonts.f12,
            t.muted,
            DT_LEFT | DT_SINGLELINE,
        );
        ui::text_in(
            hdc,
            &job.install_dir.to_string_lossy(),
            x + s(96),
            s(282),
            w - s(108),
            s(20),
            self.fonts.f12,
            t.ink,
            DT_LEFT | DT_SINGLELINE | DT_END_ELLIPSIS,
        );
        ui::text_in(
            hdc,
            "安装完成后会登记卸载信息，并创建你勾选的快捷方式。",
            x + s(12),
            s(308),
            w - s(24),
            s(20),
            self.fonts.f12,
            t.muted,
            DT_LEFT | DT_SINGLELINE,
        );

        ui::line(hdc, x, s(432), x + w, s(432), t.border, 1);
        ui::text_in(
            hdc,
            "取消安装会回滚到安装前的状态。",
            x,
            s(438),
            s(300),
            s(18),
            self.fonts.f11,
            t.muted,
            DT_LEFT | DT_SINGLELINE,
        );
    }

    /** 完成页：成功标记、安装目录、曲库数据位置说明。 */
    fn draw_done(&self, hdc: HDC) {
        let s = |v: i32| self.scale(v);
        let t = &self.theme;
        let x = s(232);
        let w = s(504);
        let circle = RECT::new(x, s(106), s(48), s(48));
        ui::round_rect(hdc, circle, s(24), t.teal, t.teal, 0);
        ui::text_in(
            hdc,
            "✓",
            x,
            s(106),
            s(48),
            s(48),
            self.fonts.f24b,
            t.white,
            DT_CENTER | DT_VCENTER | DT_SINGLELINE,
        );
        ui::text_in(
            hdc,
            "Lyra 已安装",
            x + s(64),
            s(108),
            w - s(64),
            s(32),
            self.fonts.f24b,
            t.ink,
            DT_LEFT | DT_SINGLELINE,
        );
        let lead = self.done_lead();
        ui::text_in(
            hdc,
            &lead,
            x + s(64),
            s(144),
            w - s(64),
            s(24),
            self.fonts.f13,
            t.muted,
            DT_LEFT | DT_SINGLELINE | DT_END_ELLIPSIS,
        );

        ui::text_in(
            hdc,
            "安装目录",
            x,
            s(186),
            s(120),
            s(20),
            self.fonts.f12,
            t.muted,
            DT_LEFT | DT_SINGLELINE,
        );
        ui::text_in(
            hdc,
            &self.result_dir.to_string_lossy(),
            x,
            s(206),
            w,
            s(22),
            self.fonts.f12,
            t.ink,
            DT_LEFT | DT_SINGLELINE | DT_END_ELLIPSIS,
        );

        ui::text_in(
            hdc,
            "已登记 11 种音频格式。Windows 会保留以前选过的默认播放器；需要的话点「设为默认播放器」确认一次。",
            x,
            s(254),
            w,
            s(20),
            self.fonts.f11,
            t.muted,
            DT_LEFT | DT_SINGLELINE | DT_END_ELLIPSIS,
        );

        let box_rect = RECT::new(x, s(286), w, s(92));
        ui::round_rect(hdc, box_rect, 4, t.soft, t.border, 1);
        ui::text_in(
            hdc,
            "曲库数据",
            x + s(12),
            s(296),
            s(120),
            s(20),
            self.fonts.f13,
            t.ink,
            DT_LEFT | DT_SINGLELINE,
        );
        let data = install::data_dir();
        ui::text_in(
            hdc,
            &format!(
                "保存在 {}。卸载程序会保留这里的内容；如需彻底删除，请手动删除该文件夹。",
                data.to_string_lossy()
            ),
            x + s(12),
            s(318),
            w - s(24),
            s(48),
            self.fonts.f12,
            t.muted,
            DT_LEFT | DT_WORDBREAK | DT_END_ELLIPSIS,
        );

        ui::line(hdc, x, s(432), x + w, s(432), t.border, 1);
        ui::text_in(
            hdc,
            &format!("Lyra {} · 安装完成", install::VERSION),
            x,
            s(438),
            s(260),
            s(18),
            self.fonts.f11,
            t.muted,
            DT_LEFT | DT_SINGLELINE,
        );
    }

    /** 错误页：错误详情 + 日志位置；不展示原始堆栈，只给人能读的句子。 */
    fn draw_error(&self, hdc: HDC) {
        let s = |v: i32| self.scale(v);
        let t = &self.theme;
        let x = s(232);
        let w = s(504);
        let circle = RECT::new(x, s(106), s(48), s(48));
        ui::round_rect(hdc, circle, s(24), t.error, t.error, 0);
        ui::text_in(
            hdc,
            "!",
            x,
            s(106),
            s(48),
            s(48),
            self.fonts.f24b,
            t.white,
            DT_CENTER | DT_VCENTER | DT_SINGLELINE,
        );
        ui::text_in(
            hdc,
            "安装未完成",
            x + s(64),
            s(108),
            w - s(64),
            s(32),
            self.fonts.f24b,
            t.ink,
            DT_LEFT | DT_SINGLELINE,
        );
        ui::text_in(
            hdc,
            "没有留下半成品，旧版本已尽力恢复。",
            x + s(64),
            s(144),
            w - s(64),
            s(24),
            self.fonts.f13,
            t.muted,
            DT_LEFT | DT_SINGLELINE,
        );

        let box_rect = RECT::new(x, s(186), w, s(150));
        ui::round_rect(hdc, box_rect, 4, t.error_bg, t.error, 1);
        ui::text_in(
            hdc,
            &self.error_text,
            x + s(14),
            s(200),
            w - s(28),
            s(120),
            self.fonts.f13,
            t.error,
            DT_LEFT | DT_WORDBREAK | DT_END_ELLIPSIS,
        );

        ui::text_in(
            hdc,
            "详细信息写入 %TEMP%\\LyraSetup.log。",
            x,
            s(350),
            w,
            s(20),
            self.fonts.f12,
            t.muted,
            DT_LEFT | DT_SINGLELINE,
        );

        ui::line(hdc, x, s(432), x + w, s(432), t.border, 1);
        ui::text_in(
            hdc,
            &format!("Lyra {} · 安装失败", install::VERSION),
            x,
            s(438),
            s(260),
            s(18),
            self.fonts.f11,
            t.muted,
            DT_LEFT | DT_SINGLELINE,
        );
    }

    /**
     * 点击「安装」：先做同步校验（空路径/非法目录/程序占用），
     * 通过后切到安装页并启动后台线程；定时器只建一次。
     */
    fn begin_install(&mut self) {
        let raw = get_text(self.path_edit);
        let raw = raw.trim().trim_matches('"').trim();
        if raw.is_empty() {
            self.form_error = "请填写安装位置。".into();
            self.invalidate();
            return;
        }
        let target = PathBuf::from(raw);
        if let Some(info) = &self.installed {
            if info.location_exists
                && install::compare_versions(&info.version, install::VERSION)
                    == std::cmp::Ordering::Greater
            {
                self.form_error = format!(
                    "已安装更高版本 Lyra {}，不能降级到 {}。请先卸载旧版本。",
                    info.version,
                    install::VERSION
                );
                self.invalidate();
                return;
            }
        }
        if let Err(err) = install::validate_target(&target) {
            self.form_error = err;
            self.invalidate();
            return;
        }
        if install::install_dir_has_app(&target) && install::is_app_locked(&target) {
            self.form_error = "Lyra 正在运行，请先退出程序再安装。".into();
            self.invalidate();
            return;
        }
        let desktop = check_state(self.check_desktop);
        let start_menu = check_state(self.check_start);
        self.form_error.clear();
        self.error_text.clear();
        self.cancel.store(false, Ordering::SeqCst);
        self.result_dir = target.clone();
        self.step = Step::Installing;
        self.layout();
        let options = InstallOptions {
            target,
            desktop_shortcut: desktop,
            start_menu_shortcut: start_menu,
        };
        install::start_install(options, self.job.clone(), self.cancel.clone());
        unsafe {
            if !self.timer_on {
                if SetTimer(self.hwnd, TIMER_JOB, 50, std::ptr::null_mut()) != 0 {
                    self.timer_on = true;
                } else {
                    self.poll_job();
                }
            }
        }
    }

    /**
     * 定时器轮询安装线程状态。
     * Done/Error/Cancelled 三种终态都会停表并重排控件；其余阶段只重绘，
     * 因此安装线程不需要向 UI 线程 PostMessage。
     */
    fn poll_job(&mut self) {
        let snapshot = self.job.lock().unwrap().clone();
        match snapshot.phase {
            Phase::Done => {
                self.result_dir = snapshot.install_dir.clone();
                self.step = Step::Done;
                self.stop_timer();
                self.layout();
            }
            Phase::Error => {
                self.error_text = snapshot
                    .error
                    .unwrap_or_else(|| "安装过程中发生未知错误。".into());
                self.step = Step::Error;
                self.stop_timer();
                self.layout();
            }
            Phase::Cancelled => {
                self.error_text = "安装已取消，程序文件已回滚。".into();
                self.step = Step::Error;
                self.stop_timer();
                self.layout();
            }
            _ => unsafe {
                InvalidateRect(self.hwnd, std::ptr::null(), 0);
            },
        }
    }

    fn stop_timer(&mut self) {
        if self.timer_on {
            unsafe {
                KillTimer(self.hwnd, TIMER_JOB);
            }
            self.timer_on = false;
        }
    }

    /** 把取消标志置位；后台线程在解压/复制循环里检查它并回滚。 */
    fn cancel_install(&mut self) {
        self.cancel.store(true, Ordering::SeqCst);
        if let Ok(mut job) = self.job.lock() {
            job.status = "正在取消…".into();
        }
        self.invalidate();
    }

    /** 完成页的「完成」：按勾选决定是否启动 Lyra，然后关窗。 */
    fn finish(&mut self) {
        if check_state(self.check_launch) {
            if let Err(err) = install::launch_app(&self.result_dir) {
                install::log_line(&format!("launch failed: {err}"));
            }
        }
        unsafe {
            DestroyWindow(self.hwnd);
        }
    }

    /**
     * 选择目录对话框。`BIF_NEWDIALOGSTYLE | BIF_EDITBOX` 允许直接输入路径；
     * 返回的 PIDL 必须 CoTaskMemFree，否则每次浏览泄漏一小块 COM 内存。
     */
    fn browse(&mut self) {
        let mut display = [0u16; 260];
        let title = wide("选择 Lyra 的安装位置");
        let mut info = BROWSEINFOW {
            hwndOwner: self.hwnd,
            pidlRoot: std::ptr::null_mut(),
            pszDisplayName: display.as_mut_ptr(),
            lpszTitle: title.as_ptr(),
            ulFlags: BIF_RETURNONLYFSDIRS | BIF_NEWDIALOGSTYLE | BIF_EDITBOX,
            lpfn: std::ptr::null_mut(),
            lParam: 0,
            iImage: 0,
        };
        let pidl = unsafe { SHBrowseForFolderW(&mut info) };
        if pidl.is_null() {
            return;
        }
        let mut path = [0u16; 260];
        let ok = unsafe { SHGetPathFromIDListW(pidl, path.as_mut_ptr()) };
        unsafe {
            CoTaskMemFree(pidl);
        }
        if ok != 0 {
            let end = path.iter().position(|&c| c == 0).unwrap_or(path.len());
            set_text(self.path_edit, &String::from_utf16_lossy(&path[..end]));
        }
    }
}

/** 释放 GDI 资源；字体对象由 ui::Fonts 自己管理。 */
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
 * 主窗口过程。
 *
 * WM_CREATE 之前 `App` 指针只存在于 CREATESTRUCT；创建后存进 GWLP_USERDATA，
 * 后续消息从那里取回。WM_DESTROY 必须 `Box::from_raw` 收回所有权，
 * 否则 App 里的画刷/字体全部泄漏；收回前先清空 GWLP_USERDATA，防止重入。
 */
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

    let app_ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut App;
    let app = if app_ptr.is_null() {
        return DefWindowProcW(hwnd, msg, wparam, lparam);
    } else {
        &mut *app_ptr
    };

    match msg {
        WM_PAINT => {
            // 双缓冲：先画到内存 DC，再一次性 BitBlt 到窗口，消除自绘控件的闪烁。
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
        // 背景完全由 WM_PAINT 自绘，告诉系统不要再擦一遍，避免闪白。
        WM_ERASEBKGND => 1,
        WM_CTLCOLOREDIT => {
            let hdc = wparam as HDC;
            let t = &app.theme;
            SetTextColor(hdc, t.ink);
            SetBkColor(hdc, t.white);
            app.white_brush
        }
        WM_CTLCOLORBTN | WM_CTLCOLORSTATIC => {
            let hdc = wparam as HDC;
            let t = &app.theme;
            SetTextColor(hdc, t.ink);
            SetBkColor(hdc, t.bg);
            app.bg_brush
        }
        WM_DRAWITEM => {
            let item = &*(lparam as *const DRAWITEMSTRUCT);
            let id = item.CtlID;
            let label = get_text(item.hwndItem);
            let primary = id == ID_PRIMARY;
            ui::button(
                item.hDC,
                item.rcItem,
                &label,
                primary,
                item.itemState,
                app.fonts.f13,
                &app.theme,
            );
            1
        }
        WM_COMMAND => {
            // 只处理按钮点击（通知码 0）；编辑框的 EN_CHANGE 等一律忽略。
            if hiword(wparam) != 0 {
                return 0;
            }
            let id = loword(wparam);
            match id {
                ID_BROWSE => app.browse(),
                ID_PRIMARY => match app.step {
                    Step::Choose => app.begin_install(),
                    Step::Done => app.finish(),
                    Step::Error => {
                        app.cancel.store(false, Ordering::SeqCst);
                        app.begin_install();
                    }
                    Step::Installing => {}
                },
                ID_SECONDARY => match app.step {
                    Step::Installing => app.cancel_install(),
                    Step::Error => unsafe {
                        DestroyWindow(hwnd);
                    },
                    Step::Choose => unsafe {
                        DestroyWindow(hwnd);
                    },
                    Step::Done => {}
                },
                ID_OPEN => {
                    if let Err(err) = install::open_folder(&app.result_dir) {
                        install::log_line(&format!("open folder failed: {err}"));
                    }
                }
                ID_SET_DEFAULT => {
                    if let Err(err) = install::open_default_apps() {
                        install::log_line(&format!("open default apps failed: {err}"));
                    }
                }
                _ => {}
            }
            0
        }
        WM_TIMER => {
            if wparam == TIMER_JOB {
                app.poll_job();
            }
            0
        }
        WM_KEYDOWN => {
            // 回车 = 当前页主按钮；Esc = 取消安装或关窗。安装中不允许回车重入。
            if wparam == VK_RETURN {
                if app.step != Step::Installing {
                    unsafe {
                        SendMessageW(hwnd, WM_COMMAND, ID_PRIMARY as WPARAM, 0);
                    }
                }
            } else if wparam == VK_ESCAPE {
                match app.step {
                    Step::Installing => app.cancel_install(),
                    _ => unsafe {
                        DestroyWindow(hwnd);
                    },
                }
            }
            0
        }
        WM_DPICHANGED => {
            // 跨屏/改缩放：按系统建议的新矩形重排，并重建字体（字号随 DPI 变）。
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
            app.apply_fonts();
            app.layout();
            0
        }
        WM_CLOSE => {
            // 安装中关窗 = 取消：先置取消标志，等后台线程回滚完再真正退出。
            if app.step == Step::Installing {
                app.cancel_install();
                return 0;
            }
            DestroyWindow(hwnd);
            0
        }
        WM_DESTROY => {
            app.stop_timer();
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
            drop(Box::from_raw(app_ptr));
            PostQuitMessage(0);
            0
        }
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}

/**
 * 进程入口。
 *
 * 先识别静默参数：`/S`、`--silent`、`/D=...`、`--dir=...`。只要出现就完全
 * 不建窗口，直接跑安装并写日志——CI/企业部署依赖这个行为。
 * GUI 分支：COM 单线程套间（Shell 对话框需要）→ 按 DPI 调整窗口尺寸 →
 * 注册窗口类 → 创建窗口 → 标准消息循环。
 */
/** 命令行模式下尽量附着到父终端：GUI 子系统程序默认没有控制台，直接 println 会写不出去 */
fn attach_parent_console() {
    // 在重定向/管道场景下可能本来就有有效标准输出句柄，AttachConsole 失败也无妨
    unsafe {
        AttachConsole(ATTACH_PARENT_PROCESS);
    }
}

fn setup_help() -> String {
    format!(
        "Lyra Setup {}\n\
\n\
用法：\n\
  Lyra-{}-Setup.exe                         打开图形安装界面\n\
  Lyra-{}-Setup.exe /S /D=<目录>            静默安装到指定目录（--silent、--dir= 等价）\n\
  Lyra-{}-Setup.exe --version              打印版本号后退出\n\
  Lyra-{}-Setup.exe --help                 显示本帮助\n\
  Lyra-{}-Setup.exe --pack --base <setup.exe> --payload <应用目录> --uninstaller <uninstall.exe> --output <输出.exe>\n\
                                           把应用目录打进安装器负载（与 lyra-pack 参数相同）\n\
\n\
静默安装日志写入 %TEMP%\\LyraSetup.log；失败退出码为 1。",
        env!("CARGO_PKG_VERSION"),
        env!("CARGO_PKG_VERSION"),
        env!("CARGO_PKG_VERSION"),
        env!("CARGO_PKG_VERSION"),
        env!("CARGO_PKG_VERSION"),
        env!("CARGO_PKG_VERSION"),
    )
}

/**
 * 处理不进入 GUI 的命令行入口。
 * - `--version` / `-V`：输出 `Lyra Setup <版本>` 后退出；
 * - `--help` / `-h`：输出用法后退出；
 * - `--pack ...`：复用库里的打包实现，与独立 `lyra-pack.exe` 完全同参。
 * 返回 true 表示已经处理完，应当直接结束进程。
 */
fn handle_cli(args: &[String]) -> bool {
    let Some(first) = args.get(1) else {
        return false;
    };
    let cmd = first.to_ascii_lowercase();
    match cmd.as_str() {
        "--version" | "-v" => {
            attach_parent_console();
            let _ = writeln!(std::io::stdout(), "Lyra Setup {}", env!("CARGO_PKG_VERSION"));
            true
        }
        "--help" | "-h" => {
            attach_parent_console();
            let _ = write!(std::io::stdout(), "{}", setup_help());
            true
        }
        "--pack" => {
            attach_parent_console();
            let rest: Vec<String> = args.iter().skip(2).cloned().collect();
            if let Err(err) = lyra_setup::pack::run_from(rest) {
                let _ = writeln!(std::io::stderr(), "lyra-setup --pack: {err}");
                std::process::exit(1);
            }
            true
        }
        _ => false,
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    // 先处理纯命令行参数：绝不能因为 --version / --help 弹出一个安装窗口
    if handle_cli(&args) {
        return;
    }

    unsafe {
        CoInitializeEx(std::ptr::null_mut(), COINIT_APARTMENTTHREADED);
    }

    let silent = args.iter().any(|arg| {
        arg.eq_ignore_ascii_case("/S")
            || arg.eq_ignore_ascii_case("--silent")
            || arg.to_ascii_lowercase().starts_with("/d=")
            || arg.to_ascii_lowercase().starts_with("--dir=")
    });
    if silent {
        run_silent(&args);
        return;
    }

    unsafe {
        if SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) == 0 {
            SetProcessDPIAware();
        }
        let dpi = GetDpiForSystem().max(96);
        let style = WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU | WS_MINIMIZEBOX;
        let mut rect = RECT::new(
            0,
            0,
            ((760.0 * dpi as f32 / 96.0).round()) as i32,
            ((520.0 * dpi as f32 / 96.0).round()) as i32,
        );
        AdjustWindowRectExForDpi(&mut rect, style, 0, 0, dpi);
        let class_name = wide("LyraSetupWindow");
        let window_name = wide("Lyra 安装程序");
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
            install::log_line("RegisterClassExW failed");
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
            install::log_line("CreateWindowExW failed");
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

/**
 * 静默安装：解析 `/D=` 或 `--dir=`，默认目录；不创建快捷方式（企业部署不想要）。
 * 结果只写日志，成功 exit 0，失败 exit 1，方便脚本判断。
 */
fn run_silent(args: &[String]) {
    let mut target = install::installed_info()
        .filter(|info| info.location_exists)
        .map(|info| info.location)
        .unwrap_or_else(install::default_install_dir);
    for arg in args {
        let arg = arg.trim_matches('"');
        let lower = arg.to_ascii_lowercase();
        if let Some(value) = lower
            .strip_prefix("/d=")
            .or_else(|| lower.strip_prefix("--dir="))
        {
            let value = &arg[arg.len() - value.len()..];
            if !value.is_empty() {
                target = PathBuf::from(value.trim_matches('"'));
            }
        }
    }
    let options = InstallOptions {
        target: target.clone(),
        desktop_shortcut: false,
        start_menu_shortcut: false,
    };
    let state = Arc::new(Mutex::new(JobState::default()));
    let cancel = Arc::new(AtomicBool::new(false));
    match install::install_blocking(&options, &state, &cancel) {
        Ok((files, bytes)) => {
            install::log_line(&format!(
                "silent install ok: {} files, {} bytes -> {}",
                files,
                bytes,
                target.display()
            ));
        }
        Err(err) => {
            install::log_line(&format!("silent install failed: {err}"));
            std::process::exit(1);
        }
    }
}
