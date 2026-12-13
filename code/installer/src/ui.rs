/**
 * 安装器绘制工具：品牌色、字体阶梯、按钮/进度/步骤点/图标等 GDI 基础图元。
 *
 * 所有函数都是「拿到 HDC 画完就还资源」的无状态风格：画刷/画笔/字体选择后
 * 立刻 SelectObject 还原并 DeleteObject，避免 GDI 对象泄漏。
 * 颜色一律用 COLORREF（0x00BBGGRR），由 `rgb()` 生成。
 */
use crate::win32::*;

/** 安装器配色。数值来自品牌设计稿，改色时保持正文与背景对比度 ≥ 4.5:1。 */
#[derive(Clone, Copy)]
pub struct Theme {
    pub bg: u32,
    pub panel: u32,
    pub ink: u32,
    pub muted: u32,
    pub sidebar: u32,
    pub sidebar_muted: u32,
    pub amber: u32,
    pub amber_hover: u32,
    pub amber_pressed: u32,
    pub teal: u32,
    pub border: u32,
    pub border_strong: u32,
    pub error: u32,
    pub error_bg: u32,
    pub white: u32,
    pub soft: u32,
}

impl Default for Theme {
    fn default() -> Self {
        Self {
            bg: rgb(247, 243, 234),
            panel: rgb(255, 253, 248),
            ink: rgb(23, 26, 31),
            muted: rgb(111, 118, 130),
            sidebar: rgb(23, 26, 31),
            sidebar_muted: rgb(154, 148, 137),
            amber: rgb(200, 148, 46),
            amber_hover: rgb(216, 166, 68),
            amber_pressed: rgb(180, 127, 34),
            teal: rgb(47, 127, 130),
            border: rgb(217, 210, 195),
            border_strong: rgb(125, 120, 110),
            error: rgb(168, 77, 54),
            error_bg: rgb(248, 233, 228),
            white: rgb(255, 255, 255),
            soft: rgb(239, 232, 217),
        }
    }
}

/**
 * 安装器用到的六档字体。
 * `CreateFontW` 的高度传负值表示「字符高度」而不是「单元格高度」，
 * 这样 13px 就是视觉上的 13px，和设计稿一致。
 */
pub struct Fonts {
    pub f11: HFONT,
    pub f12: HFONT,
    pub f13: HFONT,
    pub f15b: HFONT,
    pub f18b: HFONT,
    pub f24b: HFONT,
}

impl Fonts {
    /** 按 DPI 创建字体；调用方负责在 DPI 变化/退出时 `delete()`。 */
    pub fn new(dpi: u32) -> Self {
        let scale = |px: i32| -> i32 { -((px as f32 * dpi as f32 / 96.0).round() as i32) };
        let face = wide("Microsoft YaHei UI");
        unsafe {
            Self {
                f11: CreateFontW(
                    scale(11),
                    0,
                    0,
                    0,
                    400,
                    0,
                    0,
                    0,
                    1,
                    0,
                    0,
                    5,
                    0,
                    face.as_ptr(),
                ),
                f12: CreateFontW(
                    scale(12),
                    0,
                    0,
                    0,
                    400,
                    0,
                    0,
                    0,
                    1,
                    0,
                    0,
                    5,
                    0,
                    face.as_ptr(),
                ),
                f13: CreateFontW(
                    scale(13),
                    0,
                    0,
                    0,
                    400,
                    0,
                    0,
                    0,
                    1,
                    0,
                    0,
                    5,
                    0,
                    face.as_ptr(),
                ),
                f15b: CreateFontW(
                    scale(15),
                    0,
                    0,
                    0,
                    600,
                    0,
                    0,
                    0,
                    1,
                    0,
                    0,
                    5,
                    0,
                    face.as_ptr(),
                ),
                f18b: CreateFontW(
                    scale(18),
                    0,
                    0,
                    0,
                    600,
                    0,
                    0,
                    0,
                    1,
                    0,
                    0,
                    5,
                    0,
                    face.as_ptr(),
                ),
                f24b: CreateFontW(
                    scale(24),
                    0,
                    0,
                    0,
                    600,
                    0,
                    0,
                    0,
                    1,
                    0,
                    0,
                    5,
                    0,
                    face.as_ptr(),
                ),
            }
        }
    }

    /** 释放全部字体句柄，并把字段清零，防止重复删除。 */
    pub fn delete(&mut self) {
        unsafe {
            for font in [
                self.f11, self.f12, self.f13, self.f15b, self.f18b, self.f24b,
            ] {
                if font != 0 {
                    DeleteObject(font);
                }
            }
        }
        self.f11 = 0;
        self.f12 = 0;
        self.f13 = 0;
        self.f15b = 0;
        self.f18b = 0;
        self.f24b = 0;
    }
}

/** 实心矩形：临时画刷画完立即删除。 */
pub fn fill(hdc: HDC, rect: RECT, color: u32) {
    unsafe {
        let brush = CreateSolidBrush(color);
        FillRect(hdc, &rect, brush);
        DeleteObject(brush);
    }
}

/**
 * 圆角矩形。
 * `radius` 是外圆角半径；GDI 的 RoundRect 需要「椭圆宽高」，所以传 `radius*2`。
 * `border_width=0` 时使用 NULL_PEN，只填充不描边。
 */
pub fn round_rect(
    hdc: HDC,
    rect: RECT,
    radius: i32,
    fill_color: u32,
    border: u32,
    border_width: i32,
) {
    unsafe {
        let brush = CreateSolidBrush(fill_color);
        let pen = if border_width > 0 {
            CreatePen(PS_SOLID, border_width, border)
        } else {
            GetStockObject(NULL_PEN) as HPEN
        };
        let old_brush = SelectObject(hdc, brush);
        let old_pen = SelectObject(hdc, pen);
        RoundRect(
            hdc,
            rect.left,
            rect.top,
            rect.right,
            rect.bottom,
            radius * 2,
            radius * 2,
        );
        SelectObject(hdc, old_pen);
        SelectObject(hdc, old_brush);
        DeleteObject(brush);
        if border_width > 0 {
            DeleteObject(pen);
        }
    }
}

/** 水平/垂直分隔线，线宽按 DPI 由调用方传入。 */
pub fn line(hdc: HDC, x1: i32, y1: i32, x2: i32, y2: i32, color: u32, width: i32) {
    unsafe {
        let pen = CreatePen(PS_SOLID, width, color);
        let old = SelectObject(hdc, pen);
        MoveToEx(hdc, x1, y1, std::ptr::null_mut());
        LineTo(hdc, x2, y2);
        SelectObject(hdc, old);
        DeleteObject(pen);
    }
}

/**
 * 单行/多行文本。`DT_NOPREFIX` 需要调用方自己加时再加；
 * 这里统一 TRANSPARENT 背景，文字不会带一块底色。
 */
pub fn text(hdc: HDC, value: &str, rect: RECT, font: HFONT, color: u32, flags: u32) {
    let value = wide(value);
    let mut rect = rect;
    unsafe {
        let old = SelectObject(hdc, font);
        SetBkMode(hdc, TRANSPARENT);
        SetTextColor(hdc, color);
        DrawTextW(hdc, value.as_ptr(), -1, &mut rect, flags);
        SelectObject(hdc, old);
    }
}

/** 以 x/y/w/h 指定文本区域，内部转成 RECT 调 `text`。 */
#[allow(clippy::too_many_arguments)]
pub fn text_in(
    hdc: HDC,
    value: &str,
    x: i32,
    y: i32,
    w: i32,
    h: i32,
    font: HFONT,
    color: u32,
    flags: u32,
) {
    text(hdc, value, RECT::new(x, y, w, h), font, color, flags);
}

/**
 * 从 exe 资源里画应用图标。
 * `LR_SHARED` 返回共享句柄，不能 DeleteObject；尺寸由调用方按 DPI 算好。
 */
pub fn icon(hdc: HDC, x: i32, y: i32, size: i32) {
    unsafe {
        let instance = GetModuleHandleW(std::ptr::null());
        let handle = LoadImageW(
            instance,
            make_int_resource(1),
            IMAGE_ICON,
            size,
            size,
            LR_DEFAULTCOLOR | LR_SHARED,
        );
        if handle != 0 {
            DrawIconEx(hdc, x, y, handle, size, size, 0, 0, DI_NORMAL);
        }
    }
}

/**
 * 自绘按钮（BS_OWNERDRAW 的 DRAWITEMSTRUCT 里调用）。
 * 三种视觉：主按钮琥珀底、次按钮白底描边、禁用灰底；
 * 键盘焦点用内缩 3px 的描边表示，不改变布局。
 */
pub fn button(
    hdc: HDC,
    rect: RECT,
    label: &str,
    primary: bool,
    state: u32,
    font: HFONT,
    theme: &Theme,
) {
    let disabled = state & ODS_DISABLED != 0;
    let pressed = state & ODS_SELECTED != 0;
    let (bg, fg, border) = if disabled {
        (theme.soft, theme.muted, theme.border)
    } else if primary {
        (
            if pressed {
                theme.amber_pressed
            } else {
                theme.amber
            },
            theme.sidebar,
            theme.amber_pressed,
        )
    } else {
        (theme.panel, theme.ink, theme.border_strong)
    };

    round_rect(hdc, rect, 4, bg, border, 1);
    if state & ODS_FOCUS != 0 && !disabled {
        let focus = RECT::new(
            rect.left + 3,
            rect.top + 3,
            rect.width() - 6,
            rect.height() - 6,
        );
        round_rect(hdc, focus, 3, bg, theme.ink, 1);
    }
    text(
        hdc,
        label,
        RECT::new(rect.left, rect.top, rect.width(), rect.height()),
        font,
        fg,
        DT_CENTER | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX,
    );
}

/**
 * 进度条：外框圆角，内部填充宽度按 percent 算。
 * 百分比先 clamp 到 0–100，避免越界时 RoundRect 画到框外。
 */
pub fn progress(hdc: HDC, rect: RECT, percent: i32, theme: &Theme) {
    round_rect(hdc, rect, 5, theme.soft, theme.border, 1);
    let inner = RECT::new(
        rect.left + 2,
        rect.top + 2,
        ((rect.width() - 4) as f32 * (percent.clamp(0, 100) as f32 / 100.0)) as i32,
        rect.height() - 4,
    );
    if inner.width() > 0 {
        round_rect(hdc, inner, 4, theme.amber, 0, 0);
    }
}

/**
 * 侧栏步骤点。
 * state：0=当前（琥珀实心数字）、1=已完成（青色对勾）、2=未开始（深色描边数字）。
 * 圆半径随 DPI 放大，最小 8px，防止高 DPI 下缩成小点。
 */
#[allow(clippy::too_many_arguments)]
pub fn step_dot(
    hdc: HDC,
    cx: i32,
    cy: i32,
    index: i32,
    state: i32,
    theme: &Theme,
    font: HFONT,
    dpi: u32,
) {
    let radius = ((11.0 * dpi as f32 / 96.0).round() as i32).max(8);
    let rect = RECT::new(cx - radius, cy - radius, radius * 2, radius * 2);
    let (fill, border, fg, label) = match state {
        0 => (theme.amber, theme.amber, theme.sidebar, index.to_string()),
        1 => (theme.teal, theme.teal, theme.white, "✓".to_string()),
        _ => (
            theme.sidebar,
            theme.sidebar_muted,
            theme.sidebar_muted,
            index.to_string(),
        ),
    };
    unsafe {
        let brush = CreateSolidBrush(fill);
        let pen = CreatePen(PS_SOLID, 1, border);
        let old_brush = SelectObject(hdc, brush);
        let old_pen = SelectObject(hdc, pen);
        Ellipse(hdc, rect.left, rect.top, rect.right, rect.bottom);
        SelectObject(hdc, old_pen);
        SelectObject(hdc, old_brush);
        DeleteObject(brush);
        DeleteObject(pen);
    }
    text(
        hdc,
        &label,
        RECT::new(
            cx - radius + 1,
            cy - radius + 2,
            radius * 2 - 2,
            radius * 2 - 3,
        ),
        font,
        fg,
        DT_CENTER | DT_VCENTER | DT_SINGLELINE,
    );
}
