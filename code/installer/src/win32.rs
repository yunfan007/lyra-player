#![allow(non_snake_case, dead_code)]

//! 极简 Win32 FFI 层。
//!
//! 安装器刻意不引入 `windows` / `windows-sys` crate：这里只声明真正用到的
//! user32、gdi32、shell32、advapi32、ole32 符号，既能控制体积，也能让
//! 每个系统调用在评审时一眼看到参数与返回类型。
//!
//! 约定：
//! - 窗口句柄/GDI 句柄统一用 `isize`，避免在 32/64 位之间引入额外泛型；
//! - 字符串一律走 `wide()` 转 UTF-16LE 并以 NUL 结尾；
//! - 所有 `unsafe` 调用都由上层保证句柄有效、缓冲区足够长。

use std::ffi::c_void;

// ---------------------------------------------------------------------------
// 基础句柄与标量
// ---------------------------------------------------------------------------
pub type HWND = isize;
pub type HINSTANCE = isize;
pub type HMENU = isize;
pub type HICON = isize;
pub type HCURSOR = isize;
pub type HBRUSH = isize;
pub type HPEN = isize;
pub type HFONT = isize;
pub type HGDIOBJ = isize;
pub type HDC = isize;
pub type HKEY = isize;
pub type WPARAM = usize;
pub type LPARAM = isize;
pub type LRESULT = isize;
pub type UINT = u32;
pub type DWORD = u32;
pub type BOOL = i32;

pub const SW_HIDE: i32 = 0;
pub const SW_SHOW: i32 = 5;
pub const SW_SHOWNORMAL: i32 = 1;
/// AttachConsole 的参数：附着到父进程（通常是启动我们的终端）已有的控制台
pub const ATTACH_PARENT_PROCESS: u32 = 0xFFFF_FFFF;

// ---------------------------------------------------------------------------
// 窗口消息：安装器只处理自己关心的少量消息，其余交给 DefWindowProcW。
// ---------------------------------------------------------------------------
pub const WM_CREATE: u32 = 0x0001;
pub const WM_DESTROY: u32 = 0x0002;
pub const WM_CLOSE: u32 = 0x0010;
pub const WM_PAINT: u32 = 0x000F;
pub const WM_ERASEBKGND: u32 = 0x0014;
pub const WM_SETCURSOR: u32 = 0x0020;
pub const WM_SETFONT: u32 = 0x0030;
pub const WM_DRAWITEM: u32 = 0x002B;
pub const WM_COMMAND: u32 = 0x0111;
pub const WM_TIMER: u32 = 0x0113;
pub const WM_KEYDOWN: u32 = 0x0100;
pub const WM_CTLCOLORBTN: u32 = 0x0135;
pub const WM_CTLCOLOREDIT: u32 = 0x0133;
pub const WM_CTLCOLORSTATIC: u32 = 0x0138;
pub const WM_DPICHANGED: u32 = 0x02E0;
pub const WM_GETMINMAXINFO: u32 = 0x0024;
pub const WM_APP: u32 = 0x8000;

// 窗口/控件样式：保留原生标题栏，只自绘内容区与按钮。
pub const WS_OVERLAPPED: u32 = 0x00000000;
pub const WS_CAPTION: u32 = 0x00C00000;
pub const WS_SYSMENU: u32 = 0x00080000;
pub const WS_MINIMIZEBOX: u32 = 0x00020000;
pub const WS_CHILD: u32 = 0x40000000;
pub const WS_VISIBLE: u32 = 0x10000000;
pub const WS_TABSTOP: u32 = 0x00010000;
pub const WS_BORDER: u32 = 0x00800000;
pub const WS_EX_APPWINDOW: u32 = 0x00040000;
pub const WS_EX_CLIENTEDGE: u32 = 0x00000200;
pub const WS_EX_NOPARENTNOTIFY: u32 = 0x00000004;

pub const BS_PUSHBUTTON: u32 = 0x00000000;
pub const BS_AUTOCHECKBOX: u32 = 0x00000003;
pub const BS_OWNERDRAW: u32 = 0x0000000B;
pub const ES_LEFT: u32 = 0x0000;
pub const ES_AUTOHSCROLL: u32 = 0x0080;

pub const SWP_NOSIZE: u32 = 0x0001;
pub const SWP_NOMOVE: u32 = 0x0002;
pub const SWP_NOZORDER: u32 = 0x0004;
pub const SWP_NOACTIVATE: u32 = 0x0010;

// 自绘与字体：按钮/进度条/步骤点都通过 GDI 直接落笔。
pub const GWLP_USERDATA: i32 = -21;
pub const SW_HIDE_I32: i32 = SW_HIDE;

pub const DT_LEFT: u32 = 0x0000;
pub const DT_CENTER: u32 = 0x0001;
pub const DT_RIGHT: u32 = 0x0002;
pub const DT_VCENTER: u32 = 0x0004;
pub const DT_SINGLELINE: u32 = 0x0020;
pub const DT_WORDBREAK: u32 = 0x0010;
pub const DT_NOPREFIX: u32 = 0x0800;
pub const DT_END_ELLIPSIS: u32 = 0x8000;

pub const TRANSPARENT: i32 = 1;
pub const PS_SOLID: i32 = 0;
pub const NULL_BRUSH: i32 = 5;
pub const NULL_PEN: i32 = 8;
pub const SRCCOPY: u32 = 0x00CC0020;
pub const DI_NORMAL: u32 = 0x0003;
pub const IMAGE_ICON: u32 = 1;
pub const LR_DEFAULTCOLOR: u32 = 0x00000000;
pub const LR_SHARED: u32 = 0x00008000;

pub const IDC_ARROW: usize = 32512;
pub const IDI_APPLICATION: usize = 32512;

pub const BM_GETCHECK: u32 = 0x00F0;
pub const BM_SETCHECK: u32 = 0x00F1;
pub const BST_CHECKED: usize = 1;
pub const BST_UNCHECKED: usize = 0;

pub const EM_SETMARGINS: u32 = 0x00D3;
pub const EC_LEFTMARGIN: usize = 0x0001;
pub const EC_RIGHTMARGIN: usize = 0x0002;

pub const MB_OK: u32 = 0x0000;
pub const MB_YESNO: u32 = 0x0004;
pub const MB_ICONERROR: u32 = 0x0010;
pub const MB_ICONQUESTION: u32 = 0x0020;
pub const MB_DEFBUTTON2: u32 = 0x0100;
pub const IDYES: i32 = 6;

pub const VK_RETURN: usize = 0x0D;
pub const VK_ESCAPE: usize = 0x1B;
pub const VK_TAB: usize = 0x09;

// ---------------------------------------------------------------------------
// 注册表、Shell 目录与 DPI
// 安装器只写 HKCU，不申请管理员权限；路径通过 SHGetFolderPathW 取，
// 这样 OneDrive 重定向后的桌面/开始菜单也能正确命中。
// ---------------------------------------------------------------------------
pub const HKEY_CURRENT_USER: HKEY = 0x80000001u32 as i32 as HKEY;
pub const KEY_READ: u32 = 0x20019;
pub const KEY_WRITE: u32 = 0x20006;
pub const REG_SZ: u32 = 1;
pub const REG_EXPAND_SZ: u32 = 2;
pub const REG_DWORD: u32 = 4;
pub const ERROR_SUCCESS: i32 = 0;
pub const ERROR_FILE_NOT_FOUND: i32 = 2;
pub const ERROR_MORE_DATA: i32 = 234;

pub const CSIDL_PROGRAMS: i32 = 0x0002;
pub const CSIDL_DESKTOPDIRECTORY: i32 = 0x0010;
pub const CSIDL_APPDATA: i32 = 0x001A;
pub const CSIDL_LOCAL_APPDATA: i32 = 0x001C;
pub const SHGFP_TYPE_CURRENT: u32 = 0;

/// 通知 Shell 关联已变更：资源管理器/开始菜单会重新读取文件关联与图标。
pub const SHCNE_ASSOCCHANGED: i32 = 0x0800_0000;
pub const SHCNF_IDLIST: u32 = 0x0000;

pub const BIF_RETURNONLYFSDIRS: u32 = 0x0001;
pub const BIF_EDITBOX: u32 = 0x0010;
pub const BIF_NEWDIALOGSTYLE: u32 = 0x0040;

pub const COINIT_APARTMENTTHREADED: u32 = 0x2;
pub const RPC_E_CHANGED_MODE: i32 = 0x80010106u32 as i32;

pub const DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2: isize = -4;

pub const ODS_SELECTED: u32 = 0x0001;
pub const ODS_DISABLED: u32 = 0x0004;
pub const ODS_FOCUS: u32 = 0x0010;

// ---------------------------------------------------------------------------
// 与 Win32 ABI 对齐的结构体
// 这些布局必须与 Windows SDK 完全一致；字段顺序/宽度一旦改动，
// 传给系统 API 的指针就会读错内存。
// ---------------------------------------------------------------------------
#[repr(C)]
#[derive(Clone, Copy, Default)]
pub struct POINT {
    pub x: i32,
    pub y: i32,
}

/// `GetLocalTime` 的返回结构；安装日期与更新时间都从这里取，
/// 避免为了格式化日期引入 chrono 之类的时间库。
#[repr(C)]
#[derive(Clone, Copy, Default)]
pub struct SYSTEMTIME {
    pub year: u16,
    pub month: u16,
    pub day_of_week: u16,
    pub day: u16,
    pub hour: u16,
    pub minute: u16,
    pub second: u16,
    pub milliseconds: u16,
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
pub struct RECT {
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
}

impl RECT {
    pub fn new(x: i32, y: i32, w: i32, h: i32) -> Self {
        Self {
            left: x,
            top: y,
            right: x + w,
            bottom: y + h,
        }
    }
    pub fn width(&self) -> i32 {
        self.right - self.left
    }
    pub fn height(&self) -> i32 {
        self.bottom - self.top
    }
}

#[repr(C)]
pub struct MSG {
    pub hwnd: HWND,
    pub message: UINT,
    pub wParam: WPARAM,
    pub lParam: LPARAM,
    pub time: DWORD,
    pub pt: POINT,
}

#[repr(C)]
pub struct PAINTSTRUCT {
    pub hdc: HDC,
    pub fErase: BOOL,
    pub rcPaint: RECT,
    pub fRestore: BOOL,
    pub fIncUpdate: BOOL,
    pub rgbReserved: [u8; 32],
}

pub type WNDPROC = Option<unsafe extern "system" fn(HWND, UINT, WPARAM, LPARAM) -> LRESULT>;

#[repr(C)]
pub struct WNDCLASSEXW {
    pub cbSize: UINT,
    pub style: UINT,
    pub lpfnWndProc: WNDPROC,
    pub cbClsExtra: i32,
    pub cbWndExtra: i32,
    pub hInstance: HINSTANCE,
    pub hIcon: HICON,
    pub hCursor: HCURSOR,
    pub hbrBackground: HBRUSH,
    pub lpszMenuName: *const u16,
    pub lpszClassName: *const u16,
    pub hIconSm: HICON,
}

#[repr(C)]
pub struct CREATESTRUCTW {
    pub lpCreateParams: *mut c_void,
    pub hInstance: HINSTANCE,
    pub hMenu: HMENU,
    pub hwndParent: HWND,
    pub cy: i32,
    pub cx: i32,
    pub y: i32,
    pub x: i32,
    pub style: i32,
    pub lpszName: *const u16,
    pub lpszClass: *const u16,
    pub dwExStyle: DWORD,
}

#[repr(C)]
pub struct DRAWITEMSTRUCT {
    pub CtlType: UINT,
    pub CtlID: UINT,
    pub itemID: UINT,
    pub itemAction: UINT,
    pub itemState: UINT,
    pub hwndItem: HWND,
    pub hDC: HDC,
    pub rcItem: RECT,
    pub itemData: usize,
}

#[repr(C)]
pub struct BROWSEINFOW {
    pub hwndOwner: HWND,
    pub pidlRoot: *mut c_void,
    pub pszDisplayName: *mut u16,
    pub lpszTitle: *const u16,
    pub ulFlags: UINT,
    pub lpfn: *mut c_void,
    pub lParam: LPARAM,
    pub iImage: i32,
}

/// COM 的 16 字节 GUID 布局；手写它是因为安装器不依赖 windows-sys/windows crate，
/// 写快捷方式只需要 ShellLink 与 PersistFile 两个接口。
#[repr(C)]
pub struct GUID {
    pub data1: u32,
    pub data2: u16,
    pub data3: u16,
    pub data4: [u8; 8],
}

/// {00021401-0000-0000-C000-000000000046} — Shell Link 组件类。
pub const CLSID_SHELL_LINK: GUID = GUID {
    data1: 0x0002_1401,
    data2: 0,
    data3: 0,
    data4: [0xC0, 0, 0, 0, 0, 0, 0, 0x46],
};
/// {000214F9-0000-0000-C000-000000000046} — IShellLinkW（宽字符版本）。
pub const IID_ISHELL_LINK_W: GUID = GUID {
    data1: 0x0002_14F9,
    data2: 0,
    data3: 0,
    data4: [0xC0, 0, 0, 0, 0, 0, 0, 0x46],
};
/// {0000010B-0000-0000-C000-000000000046} — IPersistFile，用来把链接保存成 .lnk 文件。
pub const IID_IPERSIST_FILE: GUID = GUID {
    data1: 0x0000_010B,
    data2: 0,
    data3: 0,
    data4: [0xC0, 0, 0, 0, 0, 0, 0, 0x46],
};
/// CLSCTX_INPROC_SERVER：ShellLink 是进程内 COM 组件。
pub const CLSCTX_INPROC_SERVER: u32 = 0x1;

// ---------------------------------------------------------------------------
// 系统 DLL 绑定
// 每个 #[link] 都对应实际用到的符号；少一个就会在 MSVC 链接阶段报
// unresolved external，而不是运行时才暴露。
// ---------------------------------------------------------------------------
#[link(name = "user32")]
#[link(name = "gdi32")]
#[link(name = "shell32")]
#[link(name = "advapi32")]
#[link(name = "ole32")]
#[link(name = "kernel32")]
unsafe extern "system" {
    pub fn GetModuleHandleW(name: *const u16) -> HINSTANCE;
    pub fn AttachConsole(dwProcessId: u32) -> BOOL;
    pub fn GetLastError() -> u32;
    pub fn GetLocalTime(time: *mut SYSTEMTIME);

    pub fn RegisterClassExW(class: *const WNDCLASSEXW) -> u16;
    pub fn CreateWindowExW(
        ex_style: DWORD,
        class_name: *const u16,
        window_name: *const u16,
        style: DWORD,
        x: i32,
        y: i32,
        width: i32,
        height: i32,
        parent: HWND,
        menu: HMENU,
        instance: HINSTANCE,
        param: *mut c_void,
    ) -> HWND;
    pub fn DefWindowProcW(hwnd: HWND, msg: UINT, wparam: WPARAM, lparam: LPARAM) -> LRESULT;
    pub fn DestroyWindow(hwnd: HWND) -> BOOL;
    pub fn ShowWindow(hwnd: HWND, cmd: i32) -> BOOL;
    pub fn UpdateWindow(hwnd: HWND) -> BOOL;
    pub fn GetMessageW(msg: *mut MSG, hwnd: HWND, min: UINT, max: UINT) -> BOOL;
    pub fn TranslateMessage(msg: *const MSG) -> BOOL;
    pub fn DispatchMessageW(msg: *const MSG) -> LRESULT;
    pub fn PostQuitMessage(code: i32);
    pub fn SetWindowLongPtrW(hwnd: HWND, index: i32, value: isize) -> isize;
    pub fn GetWindowLongPtrW(hwnd: HWND, index: i32) -> isize;
    pub fn SetWindowTextW(hwnd: HWND, text: *const u16) -> BOOL;
    pub fn GetWindowTextW(hwnd: HWND, text: *mut u16, max: i32) -> i32;
    pub fn GetWindowTextLengthW(hwnd: HWND) -> i32;
    pub fn SendMessageW(hwnd: HWND, msg: UINT, wparam: WPARAM, lparam: LPARAM) -> LRESULT;
    pub fn EnableWindow(hwnd: HWND, enable: BOOL) -> BOOL;
    pub fn SetFocus(hwnd: HWND) -> HWND;
    pub fn SetWindowPos(
        hwnd: HWND,
        insert_after: HWND,
        x: i32,
        y: i32,
        cx: i32,
        cy: i32,
        flags: UINT,
    ) -> BOOL;
    pub fn GetClientRect(hwnd: HWND, rect: *mut RECT) -> BOOL;
    pub fn InvalidateRect(hwnd: HWND, rect: *const RECT, erase: BOOL) -> BOOL;
    pub fn BeginPaint(hwnd: HWND, paint: *mut PAINTSTRUCT) -> HDC;
    pub fn EndPaint(hwnd: HWND, paint: *const PAINTSTRUCT) -> BOOL;
    pub fn SetTimer(hwnd: HWND, id: usize, elapse: UINT, func: *mut c_void) -> usize;
    pub fn KillTimer(hwnd: HWND, id: usize) -> BOOL;
    pub fn PostMessageW(hwnd: HWND, msg: UINT, wparam: WPARAM, lparam: LPARAM) -> BOOL;
    pub fn MessageBoxW(hwnd: HWND, text: *const u16, caption: *const u16, flags: UINT) -> i32;
    pub fn LoadIconW(instance: HINSTANCE, name: *const u16) -> HICON;
    pub fn LoadCursorW(instance: HINSTANCE, name: *const u16) -> HCURSOR;
    pub fn LoadImageW(
        instance: HINSTANCE,
        name: *const u16,
        kind: UINT,
        cx: i32,
        cy: i32,
        flags: UINT,
    ) -> isize;
    pub fn DrawIconEx(
        hdc: HDC,
        x: i32,
        y: i32,
        icon: HICON,
        cx: i32,
        cy: i32,
        step: UINT,
        brush: HBRUSH,
        flags: UINT,
    ) -> BOOL;
    pub fn FillRect(hdc: HDC, rect: *const RECT, brush: HBRUSH) -> i32;
    pub fn DrawTextW(hdc: HDC, text: *const u16, len: i32, rect: *mut RECT, flags: UINT) -> i32;
    pub fn SetBkMode(hdc: HDC, mode: i32) -> i32;
    pub fn SetBkColor(hdc: HDC, color: u32) -> u32;
    pub fn SetTextColor(hdc: HDC, color: u32) -> u32;
    pub fn CreateSolidBrush(color: u32) -> HBRUSH;
    pub fn CreatePen(style: i32, width: i32, color: u32) -> HPEN;
    pub fn SelectObject(hdc: HDC, obj: HGDIOBJ) -> HGDIOBJ;
    pub fn DeleteObject(obj: HGDIOBJ) -> BOOL;
    pub fn GetStockObject(index: i32) -> HGDIOBJ;
    pub fn CreateCompatibleDC(hdc: HDC) -> HDC;
    pub fn CreateCompatibleBitmap(hdc: HDC, width: i32, height: i32) -> isize;
    pub fn DeleteDC(hdc: HDC) -> BOOL;
    pub fn BitBlt(
        dest: HDC,
        x: i32,
        y: i32,
        width: i32,
        height: i32,
        src: HDC,
        sx: i32,
        sy: i32,
        rop: u32,
    ) -> BOOL;
    pub fn Rectangle(hdc: HDC, left: i32, top: i32, right: i32, bottom: i32) -> BOOL;
    pub fn RoundRect(
        hdc: HDC,
        left: i32,
        top: i32,
        right: i32,
        bottom: i32,
        width: i32,
        height: i32,
    ) -> BOOL;
    pub fn Ellipse(hdc: HDC, left: i32, top: i32, right: i32, bottom: i32) -> BOOL;
    pub fn MoveToEx(hdc: HDC, x: i32, y: i32, old: *mut POINT) -> BOOL;
    pub fn LineTo(hdc: HDC, x: i32, y: i32) -> BOOL;
    pub fn CreateFontW(
        height: i32,
        width: i32,
        escapement: i32,
        orientation: i32,
        weight: i32,
        italic: u32,
        underline: u32,
        strike_out: u32,
        charset: u32,
        out_precision: u32,
        clip_precision: u32,
        quality: u32,
        pitch_and_family: u32,
        face: *const u16,
    ) -> HFONT;
    pub fn GetDpiForWindow(hwnd: HWND) -> u32;
    pub fn GetDpiForSystem() -> u32;
    pub fn GetDC(hwnd: HWND) -> HDC;
    pub fn ReleaseDC(hwnd: HWND, hdc: HDC) -> i32;
    pub fn GetDeviceCaps(hdc: HDC, index: i32) -> i32;
    pub fn AdjustWindowRectExForDpi(
        rect: *mut RECT,
        style: DWORD,
        menu: BOOL,
        ex_style: DWORD,
        dpi: u32,
    ) -> BOOL;
    pub fn SetProcessDpiAwarenessContext(context: isize) -> BOOL;
    pub fn SetProcessDPIAware() -> BOOL;
    pub fn SystemParametersInfoW(
        action: UINT,
        param: UINT,
        data: *mut c_void,
        win_ini: UINT,
    ) -> BOOL;

    pub fn ShellExecuteW(
        hwnd: HWND,
        operation: *const u16,
        file: *const u16,
        params: *const u16,
        directory: *const u16,
        show: i32,
    ) -> isize;
    pub fn SHGetFolderPathW(
        hwnd: HWND,
        csidl: i32,
        token: isize,
        flags: u32,
        path: *mut u16,
    ) -> i32;
    pub fn SHBrowseForFolderW(info: *mut BROWSEINFOW) -> *mut c_void;
    pub fn SHGetPathFromIDListW(pidl: *const c_void, path: *mut u16) -> BOOL;
    pub fn CoInitializeEx(reserved: *mut c_void, coinit: u32) -> i32;
    pub fn CoUninitialize();
    pub fn CoTaskMemFree(ptr: *mut c_void);
    pub fn CoCreateInstance(
        rclsid: *const GUID,
        outer: *mut c_void,
        cls_context: u32,
        riid: *const GUID,
        out: *mut *mut c_void,
    ) -> i32;

    pub fn GetDiskFreeSpaceExW(
        directory: *const u16,
        free_to_caller: *mut u64,
        total: *mut u64,
        total_free: *mut u64,
    ) -> BOOL;

    pub fn RegCreateKeyExW(
        key: HKEY,
        sub_key: *const u16,
        reserved: u32,
        class: *const u16,
        options: u32,
        desired: u32,
        security: *mut c_void,
        result: *mut HKEY,
        disposition: *mut u32,
    ) -> i32;
    pub fn RegOpenKeyExW(
        key: HKEY,
        sub_key: *const u16,
        options: u32,
        desired: u32,
        result: *mut HKEY,
    ) -> i32;
    pub fn RegQueryValueExW(
        key: HKEY,
        value_name: *const u16,
        reserved: *mut u32,
        kind: *mut u32,
        data: *mut u8,
        bytes: *mut u32,
    ) -> i32;
    pub fn RegSetValueExW(
        key: HKEY,
        value_name: *const u16,
        reserved: u32,
        kind: u32,
        data: *const u8,
        bytes: u32,
    ) -> i32;
    pub fn RegDeleteTreeW(key: HKEY, sub_key: *const u16) -> i32;
    pub fn RegDeleteKeyW(key: HKEY, sub_key: *const u16) -> i32;
    pub fn RegDeleteValueW(key: HKEY, value_name: *const u16) -> i32;
    pub fn RegCloseKey(key: HKEY) -> i32;
    pub fn SHChangeNotify(event: i32, flags: u32, item1: *const c_void, item2: *const c_void);
}

// ---------------------------------------------------------------------------
// 轻量辅助函数
// 把容易写错的 UTF-16、资源 ID、LOWORD/HIWORD 和控件状态封装起来，
// 上层 UI 代码只处理 Rust 字符串与 bool。
// ---------------------------------------------------------------------------
pub fn loword(value: usize) -> u32 {
    (value & 0xFFFF) as u32
}

pub fn hiword(value: usize) -> u32 {
    ((value >> 16) & 0xFFFF) as u32
}

/// GDI 的 COLORREF 是 0x00BBGGRR（注意不是 RGB 字节序）。
pub fn rgb(r: u8, g: u8, b: u8) -> u32 {
    r as u32 | ((g as u32) << 8) | ((b as u32) << 16)
}

/// 转成 Windows 需要的 UTF-16LE 字符串，并补 NUL 终止符。
/// 调用方必须保证返回值活到系统 API 调用结束（通常绑定到局部变量）。
pub fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}

/// 把整数资源 ID 编码成 `MAKEINTRESOURCE` 指针；不要解引用。
pub fn make_int_resource(id: usize) -> *const u16 {
    id as *const u16
}

pub fn get_env(name: &str) -> Option<String> {
    std::env::var_os(name).and_then(|v| v.into_string().ok())
}

/// 读取 CSIDL 对应的当前用户目录（桌面、开始菜单、AppData 等）。
/// 使用 `SHGFP_TYPE_CURRENT` 才能尊重 OneDrive/组策略重定向。
pub fn folder_path(csidl: i32) -> Option<std::path::PathBuf> {
    let mut buffer = [0u16; 260];
    let hr = unsafe { SHGetFolderPathW(0, csidl, 0, SHGFP_TYPE_CURRENT, buffer.as_mut_ptr()) };
    if hr != 0 {
        return None;
    }
    let end = buffer.iter().position(|&c| c == 0).unwrap_or(buffer.len());
    Some(std::path::PathBuf::from(String::from_utf16_lossy(
        &buffer[..end],
    )))
}

pub fn message_box(hwnd: HWND, text: &str, caption: &str, flags: u32) -> i32 {
    let text = wide(text);
    let caption = wide(caption);
    unsafe { MessageBoxW(hwnd, text.as_ptr(), caption.as_ptr(), flags) }
}

pub fn set_text(hwnd: HWND, text: &str) {
    let text = wide(text);
    unsafe {
        SetWindowTextW(hwnd, text.as_ptr());
    }
}

/// 读取控件文本。先取长度再分配，避免固定缓冲区截断长路径。
pub fn get_text(hwnd: HWND) -> String {
    let len = unsafe { GetWindowTextLengthW(hwnd) };
    let mut buffer = vec![0u16; (len.max(0) + 1) as usize];
    let read = unsafe { GetWindowTextW(hwnd, buffer.as_mut_ptr(), buffer.len() as i32) };
    if read <= 0 {
        return String::new();
    }
    String::from_utf16_lossy(&buffer[..read as usize])
}

pub fn check_state(hwnd: HWND) -> bool {
    unsafe { SendMessageW(hwnd, BM_GETCHECK, 0, 0) as usize == BST_CHECKED }
}

pub fn set_check(hwnd: HWND, checked: bool) {
    unsafe {
        SendMessageW(
            hwnd,
            BM_SETCHECK,
            if checked { BST_CHECKED } else { BST_UNCHECKED },
            0,
        );
    }
}
