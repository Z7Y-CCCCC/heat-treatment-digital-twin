use std::mem::{size_of, zeroed};
use std::path::Path;
use std::ptr::{null, null_mut};

use windows_sys::Win32::Foundation::{HWND, POINT};
use windows_sys::Win32::UI::Shell::{
    Shell_NotifyIconW, NIF_ICON, NIF_INFO, NIF_MESSAGE, NIF_TIP, NIIF_INFO, NIM_ADD, NIM_DELETE,
    NIM_MODIFY, NOTIFYICONDATAW,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    AppendMenuW, CreatePopupMenu, DestroyIcon, DestroyMenu, GetCursorPos, LoadIconW, LoadImageW,
    PostMessageW, SetForegroundWindow, TrackPopupMenu, HICON, IDI_APPLICATION, IMAGE_ICON,
    LR_DEFAULTSIZE, LR_LOADFROMFILE, MF_SEPARATOR, MF_STRING, TPM_BOTTOMALIGN, TPM_LEFTALIGN,
    TPM_RIGHTBUTTON, WM_NULL,
};

use crate::win32_util::{copy_wide_fixed, to_wide_null, APP_TITLE};

pub const WM_APP_TRAY: u32 = 0x8000 + 101;
pub const CMD_SHOW_DASHBOARD: usize = 1001;
pub const CMD_SHOW_ADMIN: usize = 1002;
pub const CMD_RESTART_UNITY: usize = 1003;
pub const CMD_OPEN_LOGS: usize = 1004;
pub const CMD_QUIT: usize = 1099;

pub struct TrayIcon {
    hwnd: HWND,
    icon: HICON,
    owns_icon: bool,
    added: bool,
}

impl TrayIcon {
    pub fn create(hwnd: HWND, icon_path: Option<&Path>) -> Self {
        let (icon, owns_icon) = load_app_icon(icon_path);
        let mut nid: NOTIFYICONDATAW = unsafe { zeroed() };
        nid.cbSize = size_of::<NOTIFYICONDATAW>() as u32;
        nid.hWnd = hwnd;
        nid.uID = 1;
        nid.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP;
        nid.uCallbackMessage = WM_APP_TRAY;
        nid.hIcon = icon;
        copy_wide_fixed(&mut nid.szTip, APP_TITLE);

        let added = unsafe { Shell_NotifyIconW(NIM_ADD, &nid) != 0 };
        Self {
            hwnd,
            icon,
            owns_icon,
            added,
        }
    }

    pub fn update_tooltip(&self, text: &str) {
        if !self.added {
            return;
        }
        let mut nid: NOTIFYICONDATAW = unsafe { zeroed() };
        nid.cbSize = size_of::<NOTIFYICONDATAW>() as u32;
        nid.hWnd = self.hwnd;
        nid.uID = 1;
        nid.uFlags = NIF_TIP;
        copy_wide_fixed(&mut nid.szTip, text);
        unsafe {
            Shell_NotifyIconW(NIM_MODIFY, &nid);
        }
    }

    pub fn show_balloon(&self, title: &str, message: &str) {
        if !self.added {
            return;
        }
        let mut nid: NOTIFYICONDATAW = unsafe { zeroed() };
        nid.cbSize = size_of::<NOTIFYICONDATAW>() as u32;
        nid.hWnd = self.hwnd;
        nid.uID = 1;
        nid.uFlags = NIF_INFO;
        nid.dwInfoFlags = NIIF_INFO;
        copy_wide_fixed(&mut nid.szInfoTitle, title);
        copy_wide_fixed(&mut nid.szInfo, message);
        unsafe {
            Shell_NotifyIconW(NIM_MODIFY, &nid);
        }
    }

    pub fn show_context_menu(&self) {
        unsafe {
            let menu = CreatePopupMenu();
            if menu.is_null() {
                return;
            }
            let append = |id: usize, label: &str| {
                let wide = to_wide_null(label);
                AppendMenuW(menu, MF_STRING, id, wide.as_ptr());
            };
            append(CMD_SHOW_DASHBOARD, "显示实时大屏");
            append(CMD_SHOW_ADMIN, "打开后台管理");
            AppendMenuW(menu, MF_SEPARATOR, 0, null());
            append(CMD_RESTART_UNITY, "重启 3D 大屏");
            append(CMD_OPEN_LOGS, "打开运行日志目录");
            AppendMenuW(menu, MF_SEPARATOR, 0, null());
            append(CMD_QUIT, "安全退出");

            let mut pt = POINT { x: 0, y: 0 };
            GetCursorPos(&mut pt);
            SetForegroundWindow(self.hwnd);
            TrackPopupMenu(
                menu,
                TPM_RIGHTBUTTON | TPM_LEFTALIGN | TPM_BOTTOMALIGN,
                pt.x,
                pt.y,
                0,
                self.hwnd,
                null(),
            );
            PostMessageW(self.hwnd, WM_NULL, 0, 0);
            DestroyMenu(menu);
        }
    }
}

impl Drop for TrayIcon {
    fn drop(&mut self) {
        if self.added {
            let mut nid: NOTIFYICONDATAW = unsafe { zeroed() };
            nid.cbSize = size_of::<NOTIFYICONDATAW>() as u32;
            nid.hWnd = self.hwnd;
            nid.uID = 1;
            unsafe {
                Shell_NotifyIconW(NIM_DELETE, &nid);
            }
            self.added = false;
        }
        if self.owns_icon && !self.icon.is_null() {
            unsafe {
                DestroyIcon(self.icon);
            }
            self.icon = null_mut();
        }
    }
}

pub fn load_app_icon(icon_path: Option<&Path>) -> (HICON, bool) {
    if let Some(path) = icon_path {
        if path.exists() {
            let wide = to_wide_null(&path.to_string_lossy());
            let loaded = unsafe {
                LoadImageW(
                    null_mut(),
                    wide.as_ptr(),
                    IMAGE_ICON,
                    32,
                    32,
                    LR_LOADFROMFILE | LR_DEFAULTSIZE,
                ) as HICON
            };
            if !loaded.is_null() {
                return (loaded, true);
            }
        }
    }
    let fallback = unsafe { LoadIconW(null_mut(), IDI_APPLICATION) };
    (fallback, false)
}
