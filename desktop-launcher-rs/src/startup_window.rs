use std::mem::zeroed;
use std::ptr::null;

use windows_sys::Win32::Foundation::{HWND, RECT};
use windows_sys::Win32::Graphics::Gdi::{
    BeginPaint, CreateFontW, CreatePen, CreateSolidBrush, DeleteObject, DrawTextW, EndPaint,
    FillRect, InvalidateRect, RoundRect, SelectObject, SetBkMode, SetTextColor,
    CLEARTYPE_QUALITY, CLIP_DEFAULT_PRECIS, DEFAULT_CHARSET, DEFAULT_PITCH, DT_CENTER, DT_LEFT,
    DT_NOPREFIX, DT_RIGHT, DT_SINGLELINE, DT_VCENTER, DT_WORDBREAK, FW_BOLD, FW_NORMAL,
    FW_SEMIBOLD, OUT_DEFAULT_PRECIS, PAINTSTRUCT, PS_SOLID, TRANSPARENT,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    GetClientRect, GetSystemMetrics, SetWindowPos, ShowWindow, HWND_TOP, SM_CXSCREEN, SM_CYSCREEN,
    SWP_NOACTIVATE, SWP_NOSIZE, SW_HIDE, SW_SHOW,
};

use crate::win32_util::{to_wide_null, APP_TITLE};

pub const STARTUP_WIN_WIDTH: i32 = 460;
pub const STARTUP_WIN_HEIGHT: i32 = 232;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErrorButtonHit {
    Retry,
    OpenLogs,
    Quit,
}

pub fn error_button_rects() -> [(ErrorButtonHit, RECT, &'static str, bool); 3] {
    let top = STARTUP_WIN_HEIGHT - 48;
    let bottom = STARTUP_WIN_HEIGHT - 16;
    [
        (
            ErrorButtonHit::OpenLogs,
            RECT { left: 28, top, right: 128, bottom },
            "打开日志",
            false,
        ),
        (
            ErrorButtonHit::Retry,
            RECT { left: 238, top, right: 332, bottom },
            "重试启动",
            true,
        ),
        (
            ErrorButtonHit::Quit,
            RECT { left: 344, top, right: STARTUP_WIN_WIDTH - 28, bottom },
            "退出",
            false,
        ),
    ]
}

pub fn hit_test_error_button(x: i32, y: i32, is_error: bool) -> Option<ErrorButtonHit> {
    if !is_error {
        return None;
    }
    for (kind, r, _, _) in error_button_rects() {
        if x >= r.left && x <= r.right && y >= r.top && y <= r.bottom {
            return Some(kind);
        }
    }
    None
}

#[derive(Debug, Clone)]
pub struct StartupUiState {
    pub visible: bool,
    pub progress: u8,
    pub title: String,
    pub detail: String,
    pub is_error: bool,
}

impl Default for StartupUiState {
    fn default() -> Self {
        Self {
            visible: true,
            progress: 8,
            title: "正在启动热处理数字孪生大屏".into(),
            detail: "正在初始化本地运行环境…".into(),
            is_error: false,
        }
    }
}

pub fn center_window(hwnd: HWND, width: i32, height: i32) {
    unsafe {
        let sx = GetSystemMetrics(SM_CXSCREEN);
        let sy = GetSystemMetrics(SM_CYSCREEN);
        let x = ((sx - width) / 2).max(0);
        let y = ((sy - height) / 2).max(0);
        SetWindowPos(hwnd, HWND_TOP, x, y, width, height, SWP_NOSIZE | SWP_NOACTIVATE);
    }
}

pub fn apply_visibility(hwnd: HWND, visible: bool) {
    unsafe {
        ShowWindow(hwnd, if visible { SW_SHOW } else { SW_HIDE });
        if visible {
            InvalidateRect(hwnd, null(), 0);
        }
    }
}

pub fn repaint(hwnd: HWND) {
    unsafe {
        InvalidateRect(hwnd, null(), 0);
    }
}

fn rgb(r: u8, g: u8, b: u8) -> u32 {
    (r as u32) | ((g as u32) << 8) | ((b as u32) << 16)
}

pub fn paint_startup_window(hwnd: HWND, state: &StartupUiState) {
    unsafe {
        let mut ps: PAINTSTRUCT = zeroed();
        let hdc = BeginPaint(hwnd, &mut ps);
        if hdc.is_null() {
            return;
        }
        let mut rect: RECT = zeroed();
        GetClientRect(hwnd, &mut rect);

        // Background: crisp white card with subtle light blue-gray border
        let bg_brush = CreateSolidBrush(rgb(255, 255, 255));
        FillRect(hdc, &rect, bg_brush);
        DeleteObject(bg_brush);

        let border_pen = CreatePen(PS_SOLID, 1, rgb(219, 228, 240));
        let card_brush = CreateSolidBrush(rgb(255, 255, 255));
        let old_pen = SelectObject(hdc, border_pen);
        let old_brush = SelectObject(hdc, card_brush);
        RoundRect(hdc, 0, 0, rect.right, rect.bottom, 12, 12);
        SelectObject(hdc, old_pen);
        SelectObject(hdc, old_brush);
        DeleteObject(border_pen);
        DeleteObject(card_brush);

        // Top accent bar
        let accent_color = if state.is_error {
            rgb(209, 59, 59)
        } else {
            rgb(37, 99, 235)
        };
        let accent_brush = CreateSolidBrush(accent_color);
        let accent_rect = RECT {
            left: 0,
            top: 0,
            right: rect.right,
            bottom: 4,
        };
        FillRect(hdc, &accent_rect, accent_brush);
        DeleteObject(accent_brush);

        SetBkMode(hdc, TRANSPARENT as i32);

        let font_family = to_wide_null("Microsoft YaHei UI");
        let make_font = |height: i32, weight: i32| {
            CreateFontW(
                -height,
                0,
                0,
                0,
                weight,
                0,
                0,
                0,
                DEFAULT_CHARSET as u32,
                OUT_DEFAULT_PRECIS as u32,
                CLIP_DEFAULT_PRECIS as u32,
                CLEARTYPE_QUALITY as u32,
                DEFAULT_PITCH as u32,
                font_family.as_ptr(),
            )
        };

        let brand_font = make_font(12, FW_SEMIBOLD as i32);
        let title_font = make_font(18, FW_BOLD as i32);
        let detail_font = make_font(13, FW_NORMAL as i32);

        // Brand subtitle
        let old_font = SelectObject(hdc, brand_font);
        SetTextColor(hdc, rgb(100, 116, 139));
        let brand = to_wide_null(APP_TITLE);
        let mut brand_rect = RECT {
            left: 28,
            top: 22,
            right: rect.right - 28,
            bottom: 42,
        };
        DrawTextW(
            hdc,
            brand.as_ptr(),
            -1,
            &mut brand_rect,
            DT_LEFT | DT_SINGLELINE | DT_NOPREFIX,
        );

        // Main status title
        SelectObject(hdc, title_font);
        SetTextColor(
            hdc,
            if state.is_error {
                rgb(180, 35, 24)
            } else {
                rgb(15, 23, 42)
            },
        );
        let title = to_wide_null(&state.title);
        let mut title_rect = RECT {
            left: 28,
            top: 48,
            right: rect.right - 90,
            bottom: 78,
        };
        DrawTextW(
            hdc,
            title.as_ptr(),
            -1,
            &mut title_rect,
            DT_LEFT | DT_SINGLELINE | DT_NOPREFIX,
        );

        // Percentage on top right
        if !state.is_error {
            SetTextColor(hdc, rgb(37, 99, 235));
            let pct_text = to_wide_null(&format!("{}%", state.progress.min(100)));
            let mut pct_rect = RECT {
                left: rect.right - 88,
                top: 50,
                right: rect.right - 28,
                bottom: 78,
            };
            DrawTextW(
                hdc,
                pct_text.as_ptr(),
                -1,
                &mut pct_rect,
                DT_RIGHT | DT_SINGLELINE | DT_NOPREFIX,
            );
        }

        // Progress bar track + fill
        let track_left = 28;
        let track_right = rect.right - 28;
        let track_top = 92;
        let track_bottom = 100;
        let track_brush = CreateSolidBrush(if state.is_error {
            rgb(254, 226, 226)
        } else {
            rgb(226, 235, 247)
        });
        let track_pen = CreatePen(PS_SOLID, 1, rgb(226, 235, 247));
        let p_old = SelectObject(hdc, track_pen);
        let b_old = SelectObject(hdc, track_brush);
        RoundRect(hdc, track_left, track_top, track_right, track_bottom, 8, 8);
        SelectObject(hdc, p_old);
        SelectObject(hdc, b_old);
        DeleteObject(track_pen);
        DeleteObject(track_brush);

        let pct = if state.is_error {
            100
        } else {
            state.progress.clamp(4, 100) as i32
        };
        let fill_w = ((track_right - track_left) * pct) / 100;
        if fill_w > 4 {
            let fill_brush = CreateSolidBrush(accent_color);
            let fill_pen = CreatePen(PS_SOLID, 1, accent_color);
            let fp_old = SelectObject(hdc, fill_pen);
            let fb_old = SelectObject(hdc, fill_brush);
            RoundRect(
                hdc,
                track_left,
                track_top,
                track_left + fill_w,
                track_bottom,
                8,
                8,
            );
            SelectObject(hdc, fp_old);
            SelectObject(hdc, fb_old);
            DeleteObject(fill_pen);
            DeleteObject(fill_brush);
        }

        // Detail message
        SelectObject(hdc, detail_font);
        SetTextColor(hdc, rgb(71, 85, 105));
        let detail = to_wide_null(&state.detail);
        let mut detail_rect = RECT {
            left: 28,
            top: 114,
            right: rect.right - 28,
            bottom: if state.is_error { rect.bottom - 58 } else { rect.bottom - 18 },
        };
        DrawTextW(
            hdc,
            detail.as_ptr(),
            -1,
            &mut detail_rect,
            DT_LEFT | DT_WORDBREAK | DT_NOPREFIX,
        );

        // Actionable buttons in error state
        if state.is_error {
            let btn_font = make_font(12, FW_SEMIBOLD as i32);
            SelectObject(hdc, btn_font);
            for (_, r, label, primary) in error_button_rects() {
                let (bg, border, fg) = if primary {
                    (rgb(37, 99, 235), rgb(37, 99, 235), rgb(255, 255, 255))
                } else {
                    (rgb(248, 250, 253), rgb(208, 219, 233), rgb(51, 65, 85))
                };
                let b_pen = CreatePen(PS_SOLID, 1, border);
                let b_brush = CreateSolidBrush(bg);
                let op = SelectObject(hdc, b_pen);
                let ob = SelectObject(hdc, b_brush);
                RoundRect(hdc, r.left, r.top, r.right, r.bottom, 8, 8);
                SelectObject(hdc, op);
                SelectObject(hdc, ob);
                DeleteObject(b_pen);
                DeleteObject(b_brush);

                SetTextColor(hdc, fg);
                let mut text_rect = r;
                let wlabel = to_wide_null(label);
                DrawTextW(
                    hdc,
                    wlabel.as_ptr(),
                    -1,
                    &mut text_rect,
                    DT_CENTER | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX,
                );
            }
            DeleteObject(btn_font);
        }

        SelectObject(hdc, old_font);
        DeleteObject(brand_font);
        DeleteObject(title_font);
        DeleteObject(detail_font);
        EndPaint(hwnd, &ps);
    }
}
