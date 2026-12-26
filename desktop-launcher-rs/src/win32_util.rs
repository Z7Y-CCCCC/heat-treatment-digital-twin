use std::path::Path;
use std::ptr::{null, null_mut};

use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS, HANDLE, HWND};
use windows_sys::Win32::System::Power::{
    SetThreadExecutionState, ES_CONTINUOUS, ES_DISPLAY_REQUIRED, ES_SYSTEM_REQUIRED,
};
use windows_sys::Win32::System::Registry::{
    RegCloseKey, RegDeleteValueW, RegOpenKeyExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER,
    KEY_SET_VALUE, REG_SZ,
};
use windows_sys::Win32::System::Threading::CreateMutexW;
use windows_sys::Win32::UI::Shell::ShellExecuteW;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    FindWindowW, MessageBoxW, PostMessageW, MB_ICONERROR, MB_ICONINFORMATION, MB_OK,
    MB_SETFOREGROUND, MB_TOPMOST, SW_SHOWNORMAL,
};

pub const APP_TITLE: &str = "热处理数字孪生大屏";
pub const WINDOW_CLASS_NAME: &str = "HeatTreatmentDigitalTwinRustLauncherClass";
pub const MUTEX_NAME: &str = "Local\\HeatTreatmentDigitalTwinLauncher_v1";
pub const WM_APP_WAKE_EXISTING: u32 = 0x8000 + 201;

pub fn to_wide_null(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

pub fn copy_wide_fixed<const N: usize>(dest: &mut [u16; N], text: &str) {
    dest.fill(0);
    for (slot, code_unit) in dest.iter_mut().take(N.saturating_sub(1)).zip(text.encode_utf16()) {
        *slot = code_unit;
    }
}

pub struct SingleInstanceGuard {
    handle: HANDLE,
}

impl SingleInstanceGuard {
    /// Acquires the single-instance mutex. Returns `Ok(None)` if another instance is already running
    /// (after posting a wake message with `wake_code` to route the action to the live instance).
    pub fn acquire_or_wake(wake_code: usize) -> Result<Option<Self>, String> {
        let name = to_wide_null(MUTEX_NAME);
        unsafe {
            let handle = CreateMutexW(null(), 1, name.as_ptr());
            if handle.is_null() {
                return Err("CreateMutexW failed".into());
            }
            if GetLastError() == ERROR_ALREADY_EXISTS {
                CloseHandle(handle);
                wake_existing_instance(wake_code);
                return Ok(None);
            }
            Ok(Some(Self { handle }))
        }
    }
}

impl Drop for SingleInstanceGuard {
    fn drop(&mut self) {
        if !self.handle.is_null() {
            unsafe {
                CloseHandle(self.handle);
            }
            self.handle = null_mut();
        }
    }
}

pub fn wake_existing_instance(wake_code: usize) {
    let class_name = to_wide_null(WINDOW_CLASS_NAME);
    unsafe {
        let hwnd: HWND = FindWindowW(class_name.as_ptr(), null());
        if !hwnd.is_null() {
            PostMessageW(hwnd, WM_APP_WAKE_EXISTING, wake_code, 0);
        }
    }
}

pub fn prevent_display_sleep() {
    unsafe {
        SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED);
    }
}

pub fn allow_display_sleep() {
    unsafe {
        SetThreadExecutionState(ES_CONTINUOUS);
    }
}

pub fn open_shell_path(target: &str) {
    let op = to_wide_null("open");
    let file = to_wide_null(target);
    unsafe {
        ShellExecuteW(
            null_mut(),
            op.as_ptr(),
            file.as_ptr(),
            null(),
            null(),
            SW_SHOWNORMAL,
        );
    }
}

pub fn show_message_box(title: &str, message: &str, is_error: bool) {
    let title_wide = to_wide_null(if title.is_empty() { APP_TITLE } else { title });
    let msg_wide = to_wide_null(message);
    let icon = if is_error {
        MB_ICONERROR
    } else {
        MB_ICONINFORMATION
    };
    unsafe {
        MessageBoxW(
            null_mut(),
            msg_wide.as_ptr(),
            title_wide.as_ptr(),
            MB_OK | icon | MB_TOPMOST | MB_SETFOREGROUND,
        );
    }
}

pub fn set_windows_auto_start(enabled: bool, exe_path: &Path) -> Result<(), String> {
    let subkey = to_wide_null("Software\\Microsoft\\Windows\\CurrentVersion\\Run");
    let value_name = to_wide_null("HeatTreatmentDigitalTwin");
    unsafe {
        let mut hkey: HKEY = null_mut();
        let status = RegOpenKeyExW(
            HKEY_CURRENT_USER,
            subkey.as_ptr(),
            0,
            KEY_SET_VALUE,
            &mut hkey,
        );
        if status != 0 {
            return Err(format!("RegOpenKeyExW failed with code {status}"));
        }
        let result = if enabled {
            let cmd = format!("\"{}\"", exe_path.display());
            let wide = to_wide_null(&cmd);
            let byte_len = (wide.len() * std::mem::size_of::<u16>()) as u32;
            RegSetValueExW(
                hkey,
                value_name.as_ptr(),
                0,
                REG_SZ,
                wide.as_ptr() as *const u8,
                byte_len,
            )
        } else {
            let code = RegDeleteValueW(hkey, value_name.as_ptr());
            if code == 2 { 0 } else { code }
        };
        RegCloseKey(hkey);
        if result != 0 {
            return Err(format!("Registry update failed with code {result}"));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_wide_strings_with_null_terminator() {
        let wide = to_wide_null("大屏");
        assert_eq!(wide.last().copied(), Some(0));
        assert_eq!(wide.len(), 3);
    }

    #[test]
    fn fixed_wide_buffer_truncates_safely_with_null_terminator() {
        let mut buf = [0u16; 4];
        copy_wide_fixed(&mut buf, "abcdef");
        assert_eq!(buf[3], 0);
        assert_eq!(buf[0], b'a' as u16);
        assert_eq!(buf[2], b'c' as u16);
    }
}
