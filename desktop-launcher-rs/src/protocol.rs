use serde::{Deserialize, Serialize};

/// Messages sent from the Node.js supervisor (`desktop/supervisor.cjs`) to the Rust native shell
/// over stdout (one JSON object per line).
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum SupervisorMessage {
    Progress {
        #[serde(default)]
        stage: String,
        #[serde(default)]
        progress: u8,
        #[serde(default)]
        title: String,
        #[serde(default)]
        detail: String,
    },
    Ready {
        #[serde(default)]
        origin: String,
    },
    Error {
        #[serde(default)]
        title: String,
        #[serde(default)]
        message: String,
        #[serde(default)]
        detail: String,
    },
    TrayState {
        #[serde(default)]
        dashboard_ready: bool,
        #[serde(default)]
        mode: String,
    },
    Balloon {
        #[serde(default)]
        title: String,
        #[serde(default)]
        message: String,
    },
    ShowMessage {
        #[serde(default)]
        title: String,
        #[serde(default)]
        message: String,
        #[serde(default)]
        kind: String,
    },
    OpenPath {
        path: String,
    },
    SetAutoStart {
        enabled: bool,
    },
    Relaunch,
    QuitAck,
}

/// Commands sent from the Rust native shell to the Node.js supervisor over stdin
/// (one JSON object per line).
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum HostCommand {
    Action { action: String },
    Shutdown { reason: String },
}

pub fn parse_supervisor_line(line: &str) -> Option<SupervisorMessage> {
    let trimmed = line.trim();
    if trimmed.is_empty() || !trimmed.starts_with('{') {
        return None;
    }
    serde_json::from_str::<SupervisorMessage>(trimmed).ok()
}

pub fn encode_host_command(cmd: &HostCommand) -> Result<String, serde_json::Error> {
    let mut json = serde_json::to_string(cmd)?;
    json.push('\n');
    Ok(json)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_progress_and_ready_messages() {
        let p = parse_supervisor_line(
            r#"{"type":"progress","stage":"backend","progress":45,"title":"正在启动服务","detail":"初始化数据库"}"#,
        )
        .expect("should parse progress");
        assert_eq!(
            p,
            SupervisorMessage::Progress {
                stage: "backend".into(),
                progress: 45,
                title: "正在启动服务".into(),
                detail: "初始化数据库".into(),
            }
        );

        let r = parse_supervisor_line(r#"{"type":"ready","origin":"http://127.0.0.1:18081"}"#)
            .expect("should parse ready");
        assert_eq!(
            r,
            SupervisorMessage::Ready {
                origin: "http://127.0.0.1:18081".into()
            }
        );
    }

    #[test]
    fn ignores_non_json_log_lines() {
        assert_eq!(parse_supervisor_line(""), None);
        assert_eq!(parse_supervisor_line("[supervisor] listening on 18081"), None);
        assert_eq!(parse_supervisor_line("{malformed"), None);
    }

    #[test]
    fn encodes_host_commands_as_newline_delimited_json() {
        let encoded = encode_host_command(&HostCommand::Action {
            action: "show_dashboard".into(),
        })
        .unwrap();
        assert_eq!(
            encoded,
            "{\"type\":\"action\",\"action\":\"show_dashboard\"}\n"
        );
    }

    #[test]
    fn parses_show_message_and_relaunch() {
        let msg = parse_supervisor_line(
            r#"{"type":"show_message","title":"采集运行中心","message":"未找到独立采集运行中心","kind":"info"}"#,
        )
        .expect("should parse show_message");
        assert_eq!(
            msg,
            SupervisorMessage::ShowMessage {
                title: "采集运行中心".into(),
                message: "未找到独立采集运行中心".into(),
                kind: "info".into(),
            }
        );
        assert_eq!(
            parse_supervisor_line(r#"{"type":"relaunch"}"#),
            Some(SupervisorMessage::Relaunch)
        );
    }
}
