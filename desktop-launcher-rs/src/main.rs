#![windows_subsystem = "windows"]

mod job_object;
mod protocol;
mod startup_window;
mod tray;
mod win32_util;

use std::cell::RefCell;
use std::io::{BufRead, BufReader, Write};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::ptr::{null, null_mut};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetMessageW, PostMessageW,
    PostQuitMessage, RegisterClassW, TranslateMessage, CS_HREDRAW, CS_VREDRAW, MSG,
    WM_CLOSE, WM_COMMAND, WM_DESTROY, WM_LBUTTONDBLCLK, WM_LBUTTONUP, WM_PAINT, WM_RBUTTONUP,
    WNDCLASSW, WS_EX_APPWINDOW, WS_EX_TOPMOST, WS_POPUP,
};

use job_object::ProcessJob;
use protocol::{encode_host_command, parse_supervisor_line, HostCommand, SupervisorMessage};
use startup_window::{
    apply_visibility, center_window, hit_test_error_button, paint_startup_window, repaint,
    ErrorButtonHit, StartupUiState, STARTUP_WIN_HEIGHT, STARTUP_WIN_WIDTH,
};
use tray::{
    load_app_icon, TrayIcon, CMD_COLLECTOR_CENTER, CMD_DEPLOYMENT, CMD_QUIT, CMD_SHOW_DASHBOARD,
    WM_APP_TRAY,
};
use win32_util::{
    allow_display_sleep, open_shell_path, prevent_display_sleep, set_windows_auto_start,
    show_message_box, to_wide_null, SingleInstanceGuard, APP_TITLE, WINDOW_CLASS_NAME,
    WM_APP_WAKE_EXISTING,
};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const WM_APP_SUPERVISOR_MSG: u32 = 0x8000 + 301;
const WM_APP_SUPERVISOR_EXIT: u32 = 0x8000 + 302;

struct LauncherRuntime {
    ui: StartupUiState,
    tray: Option<TrayIcon>,
    stdin: Arc<Mutex<Option<ChildStdin>>>,
    exe_path: PathBuf,
    shutting_down: bool,
    relaunch_requested: bool,
}

thread_local! {
    static STATE: RefCell<Option<LauncherRuntime>> = const { RefCell::new(None) };
}

fn send_to_supervisor(stdin_arc: &Arc<Mutex<Option<ChildStdin>>>, cmd: &HostCommand) {
    if let Ok(line) = encode_host_command(cmd) {
        if let Ok(mut guard) = stdin_arc.lock() {
            if let Some(stdin) = guard.as_mut() {
                let _ = stdin.write_all(line.as_bytes());
                let _ = stdin.flush();
            }
        }
    }
}

fn resolve_runtime_paths(exe_path: &Path) -> (PathBuf, PathBuf, Option<PathBuf>) {
    let exe_dir = exe_path.parent().unwrap_or_else(|| Path::new("."));

    // 1. Packaged layout: <installDir>/resources/runtime/node.exe + <installDir>/resources/desktop/supervisor.cjs
    let packaged_node = exe_dir.join("resources").join("runtime").join("node.exe");
    let packaged_supervisor = exe_dir.join("resources").join("desktop").join("supervisor.cjs");
    if packaged_node.exists() && packaged_supervisor.exists() {
        let icon = exe_dir.join("resources").join("desktop").join("assets").join("icon.ico");
        return (
            packaged_node,
            packaged_supervisor,
            icon.exists().then_some(icon),
        );
    }

    // 2. Workspace / dev layout: walk ancestors from cwd or exe_dir to locate `desktop/supervisor.cjs`
    let mut roots = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        roots.push(cwd);
    }
    roots.push(exe_dir.to_path_buf());
    for root in roots {
        for ancestor in root.ancestors() {
            let supervisor = ancestor.join("desktop").join("supervisor.cjs");
            if supervisor.exists() {
                let bundled_node = ancestor.join("desktop").join("resources").join("runtime").join("node.exe");
                let node_bin = if bundled_node.exists() {
                    bundled_node
                } else {
                    PathBuf::from("node.exe")
                };
                let icon = ancestor.join("desktop").join("assets").join("icon.ico");
                return (node_bin, supervisor, icon.exists().then_some(icon));
            }
        }
    }

    (
        PathBuf::from("node.exe"),
        PathBuf::from("desktop").join("supervisor.cjs"),
        None,
    )
}

fn spawn_supervisor(
    node_bin: &Path,
    supervisor_script: &Path,
    exe_path: &Path,
    job: &ProcessJob,
    hwnd_raw: usize,
) -> Result<(Child, Arc<Mutex<Option<ChildStdin>>>), String> {
    let mut cmd = Command::new(node_bin);
    cmd.arg(supervisor_script)
        .env("DT_RUST_LAUNCHER", "1")
        .env("DT_LAUNCHER_EXE", exe_path)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW);

    // Forward CLI arguments (e.g., --smoke-test) to the Node supervisor.
    for arg in std::env::args().skip(1) {
        cmd.arg(arg);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("无法启动本地监管进程（{}）：{e}", node_bin.display()))?;

    if let Err(err) = job.assign(&child) {
        let _ = child.kill();
        return Err(err);
    }

    let stdin = Arc::new(Mutex::new(child.stdin.take()));
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "监管进程 stdout 管道不可用".to_string())?;

    thread::spawn(move || {
        let reader = BufReader::new(stdout);
        for line in reader.lines().map_while(Result::ok) {
            if let Some(msg) = parse_supervisor_line(&line) {
                let boxed = Box::new(msg);
                let ptr = Box::into_raw(boxed) as LPARAM;
                unsafe {
                    if PostMessageW(hwnd_raw as HWND, WM_APP_SUPERVISOR_MSG, 0, ptr) == 0 {
                        let _ = Box::from_raw(ptr as *mut SupervisorMessage);
                    }
                }
            }
        }
        unsafe {
            PostMessageW(hwnd_raw as HWND, WM_APP_SUPERVISOR_EXIT, 0, 0);
        }
    });

    Ok((child, stdin))
}

fn handle_supervisor_message(hwnd: HWND, msg: SupervisorMessage) {
    STATE.with(|cell| {
        let mut borrow = cell.borrow_mut();
        let Some(rt) = borrow.as_mut() else {
            return;
        };
        match msg {
            SupervisorMessage::Progress {
                progress,
                title,
                detail,
                ..
            } => {
                rt.ui.is_error = false;
                rt.ui.progress = progress.min(100);
                if !title.is_empty() {
                    rt.ui.title = title;
                }
                rt.ui.detail = detail;
                if !rt.ui.visible {
                    rt.ui.visible = true;
                    apply_visibility(hwnd, true);
                } else {
                    repaint(hwnd);
                }
            }
            SupervisorMessage::Ready { .. } => {
                rt.ui.progress = 100;
                rt.ui.visible = false;
                apply_visibility(hwnd, false);
                if let Some(tray) = &rt.tray {
                    tray.update_tooltip(&format!("{APP_TITLE} · 运行中"));
                }
            }
            SupervisorMessage::Error {
                title,
                message,
                detail,
            } => {
                rt.ui.is_error = true;
                rt.ui.title = if title.is_empty() {
                    "启动未完成".into()
                } else {
                    title
                };
                rt.ui.detail = if detail.is_empty() {
                    message
                } else {
                    format!("{message}\n{detail}")
                };
                rt.ui.visible = true;
                apply_visibility(hwnd, true);
            }
            SupervisorMessage::TrayState {
                dashboard_ready,
                mode,
            } => {
                if let Some(tray) = &rt.tray {
                    let suffix = if dashboard_ready {
                        if mode.is_empty() {
                            "运行中".to_string()
                        } else {
                            format!("运行中 · {mode}")
                        }
                    } else {
                        "启动中".to_string()
                    };
                    tray.update_tooltip(&format!("{APP_TITLE} · {suffix}"));
                }
            }
            SupervisorMessage::Balloon { title, message } => {
                if let Some(tray) = &rt.tray {
                    tray.show_balloon(
                        if title.is_empty() { APP_TITLE } else { &title },
                        &message,
                    );
                }
            }
            SupervisorMessage::ShowMessage {
                title,
                message,
                kind,
            } => {
                let is_error = kind.eq_ignore_ascii_case("error");
                thread::spawn(move || {
                    show_message_box(&title, &message, is_error);
                });
            }
            SupervisorMessage::OpenPath { path } => {
                if !path.is_empty() {
                    open_shell_path(&path);
                }
            }
            SupervisorMessage::SetAutoStart { enabled } => {
                let _ = set_windows_auto_start(enabled, &rt.exe_path);
            }
            SupervisorMessage::Relaunch => {
                rt.relaunch_requested = true;
                drop(borrow);
                initiate_graceful_quit(hwnd, "relaunch");
            }
            SupervisorMessage::QuitAck => {
                rt.shutting_down = true;
                unsafe {
                    DestroyWindow(hwnd);
                }
            }
        }
    });
}

fn initiate_graceful_quit(hwnd: HWND, reason: &str) {
    let stdin_opt = STATE.with(|cell| {
        let mut borrow = cell.borrow_mut();
        let rt = borrow.as_mut()?;
        if rt.shutting_down {
            return None;
        }
        rt.shutting_down = true;
        Some(rt.stdin.clone())
    });

    if let Some(stdin_arc) = stdin_opt {
        send_to_supervisor(
            &stdin_arc,
            &HostCommand::Shutdown {
                reason: reason.into(),
            },
        );
        let hwnd_raw = hwnd as usize;
        // Safety deadline: if the supervisor does not ack within 6s, destroy window so the
        // Job Object terminates every managed child process cleanly.
        thread::spawn(move || {
            thread::sleep(Duration::from_secs(6));
            unsafe {
                PostMessageW(hwnd_raw as HWND, WM_APP_SUPERVISOR_EXIT, 0, 0);
            }
        });
    } else {
        unsafe {
            DestroyWindow(hwnd);
        }
    }
}

unsafe extern "system" fn wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match msg {
        WM_PAINT => {
            STATE.with(|cell| {
                if let Some(rt) = cell.borrow().as_ref() {
                    paint_startup_window(hwnd, &rt.ui);
                }
            });
            0
        }
        WM_LBUTTONUP => {
            let x = (lparam & 0xFFFF) as i16 as i32;
            let y = ((lparam >> 16) & 0xFFFF) as i16 as i32;
            let hit = STATE.with(|cell| {
                cell.borrow()
                    .as_ref()
                    .and_then(|rt| hit_test_error_button(x, y, rt.ui.is_error))
            });
            if let Some(button) = hit {
                match button {
                    ErrorButtonHit::OpenLogs => dispatch_action("open_logs"),
                    ErrorButtonHit::Retry => dispatch_action("retry_startup"),
                    ErrorButtonHit::Quit => initiate_graceful_quit(hwnd, "error_window_quit"),
                }
            }
            0
        }
        WM_APP_TRAY => {
            let event = (lparam & 0xFFFF) as u32;
            if event == WM_LBUTTONDBLCLK {
                STATE.with(|cell| {
                    if let Some(rt) = cell.borrow().as_ref() {
                        send_to_supervisor(
                            &rt.stdin,
                            &HostCommand::Action {
                                action: "show_dashboard".into(),
                            },
                        );
                    }
                });
            } else if event == WM_RBUTTONUP {
                STATE.with(|cell| {
                    if let Some(rt) = cell.borrow().as_ref() {
                        if let Some(tray) = &rt.tray {
                            tray.show_context_menu();
                        }
                    }
                });
            }
            0
        }
        WM_APP_WAKE_EXISTING => {
            let action = match wparam {
                1 => "open_collector_center",
                2 => "open_deployment",
                _ => "show_dashboard",
            };
            dispatch_action(action);
            0
        }
        WM_COMMAND => {
            let cmd_id = wparam & 0xFFFF;
            match cmd_id {
                CMD_SHOW_DASHBOARD => dispatch_action("show_dashboard"),
                CMD_COLLECTOR_CENTER => dispatch_action("open_collector_center"),
                CMD_DEPLOYMENT => dispatch_action("open_deployment"),
                CMD_QUIT => initiate_graceful_quit(hwnd, "tray_quit"),
                _ => {}
            }
            0
        }
        WM_APP_SUPERVISOR_MSG => {
            if lparam != 0 {
                let parsed = Box::from_raw(lparam as *mut SupervisorMessage);
                handle_supervisor_message(hwnd, *parsed);
            }
            0
        }
        WM_APP_SUPERVISOR_EXIT => {
            DestroyWindow(hwnd);
            0
        }
        WM_CLOSE => {
            initiate_graceful_quit(hwnd, "window_close");
            0
        }
        WM_DESTROY => {
            STATE.with(|cell| {
                if let Some(rt) = cell.borrow_mut().as_mut() {
                    rt.tray = None;
                }
            });
            PostQuitMessage(0);
            0
        }
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}

fn dispatch_action(action: &str) {
    STATE.with(|cell| {
        if let Some(rt) = cell.borrow().as_ref() {
            send_to_supervisor(
                &rt.stdin,
                &HostCommand::Action {
                    action: action.into(),
                },
            );
        }
    });
}

fn main() {
    let wake_code = if std::env::args().any(|a| a == "--collector-center") {
        1
    } else if std::env::args().any(|a| a == "--configure-deployment") {
        2
    } else {
        0
    };
    let instance_guard = match SingleInstanceGuard::acquire_or_wake(wake_code) {
        Ok(Some(guard)) => Some(guard),
        Ok(None) => return,
        Err(_) => return,
    };

    prevent_display_sleep();

    let exe_path = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("."));
    let (node_bin, supervisor_script, icon_path) = resolve_runtime_paths(&exe_path);

    let job = match ProcessJob::create() {
        Ok(j) => j,
        Err(_) => {
            allow_display_sleep();
            return;
        }
    };

    unsafe {
        let hinstance = GetModuleHandleW(null());
        let class_name = to_wide_null(WINDOW_CLASS_NAME);
        let title = to_wide_null(APP_TITLE);
        let (window_icon, _) = load_app_icon(icon_path.as_deref());

        let wc = WNDCLASSW {
            style: CS_HREDRAW | CS_VREDRAW,
            lpfnWndProc: Some(wnd_proc),
            cbClsExtra: 0,
            cbWndExtra: 0,
            hInstance: hinstance,
            hIcon: window_icon,
            hCursor: null_mut(),
            hbrBackground: null_mut(),
            lpszMenuName: null(),
            lpszClassName: class_name.as_ptr(),
        };
        RegisterClassW(&wc);

        let hwnd = CreateWindowExW(
            WS_EX_APPWINDOW | WS_EX_TOPMOST,
            class_name.as_ptr(),
            title.as_ptr(),
            WS_POPUP,
            0,
            0,
            STARTUP_WIN_WIDTH,
            STARTUP_WIN_HEIGHT,
            null_mut(),
            null_mut(),
            hinstance,
            null(),
        );
        if hwnd.is_null() {
            allow_display_sleep();
            return;
        }

        center_window(hwnd, STARTUP_WIN_WIDTH, STARTUP_WIN_HEIGHT);
        let tray_icon = TrayIcon::create(hwnd, icon_path.as_deref());

        let spawn_result = spawn_supervisor(
            &node_bin,
            &supervisor_script,
            &exe_path,
            &job,
            hwnd as usize,
        );

        let (mut _child_opt, stdin_arc, initial_ui) = match spawn_result {
            Ok((child, stdin)) => (Some(child), stdin, StartupUiState::default()),
            Err(err) => (
                None,
                Arc::new(Mutex::new(None)),
                StartupUiState {
                    visible: true,
                    progress: 0,
                    title: "启动监管服务失败".into(),
                    detail: err,
                    is_error: true,
                },
            ),
        };

        STATE.with(|cell| {
            *cell.borrow_mut() = Some(LauncherRuntime {
                ui: initial_ui,
                tray: Some(tray_icon),
                stdin: stdin_arc,
                exe_path: exe_path.clone(),
                shutting_down: false,
                relaunch_requested: false,
            });
        });

        apply_visibility(hwnd, true);

        let mut msg: MSG = std::mem::zeroed();
        while GetMessageW(&mut msg, null_mut(), 0, 0) > 0 {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }

        // Dropping `_child_opt` and `job` guarantees every child process exits cleanly.
        if let Some(mut child) = _child_opt.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }

    let should_relaunch = STATE.with(|cell| {
        cell.borrow()
            .as_ref()
            .map(|rt| rt.relaunch_requested)
            .unwrap_or(false)
    });

    drop(job);
    drop(instance_guard);
    allow_display_sleep();

    if should_relaunch {
        let relaunch_args: Vec<String> = std::env::args()
            .skip(1)
            .filter(|arg| arg != "--configure-deployment" && arg != "--collector-center")
            .collect();
        let _ = Command::new(&exe_path).args(relaunch_args).spawn();
    }
}
