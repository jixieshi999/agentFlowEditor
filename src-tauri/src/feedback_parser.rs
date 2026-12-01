use regex::Regex;
use serde::{Deserialize, Serialize};
use std::sync::OnceLock;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct Feedback {
    pub fence_context: Option<Fence>,
    pub progress_lines: Vec<String>,
    pub preview_lines: Vec<String>,
    pub terminal_status: Option<String>,
    pub blocked_reason: Option<String>,
    pub completed_stages: usize,
    pub last_progress: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct Fence {
    pub symbol: char,
    pub length: usize,
}

pub(crate) fn parse(content: &str, done: &str, blocked: &str, progress: &str, context: Option<Fence>) -> Feedback {
    static GENERIC: OnceLock<Regex> = OnceLock::new();
    let generic = GENERIC.get_or_init(|| Regex::new(r"(?i)^[A-Za-z0-9_-]+-BLOCKED(\s*[:：]|\s+|$)").unwrap());
    let normalized = content.trim_start_matches('\u{feff}').replace("\r\n", "\n").replace('\r', "\n");
    let mut lines: Vec<_> = normalized.split('\n').collect();
    if lines.last() == Some(&"") { lines.pop(); }
    let mut result = Feedback { fence_context: context, ..Feedback::default() };
    for raw in &lines {
        if raw.starts_with("    ") || raw.starts_with('\t') { continue; }
        let line = raw.trim();
        if let Some(symbol) = line.chars().next().filter(|c| matches!(c, '`' | '~')) {
            let length = line.chars().take_while(|c| *c == symbol).count();
            if length >= 3 {
                match &result.fence_context {
                    None => result.fence_context = Some(Fence { symbol, length }),
                    Some(fence) if fence.symbol == symbol && length >= fence.length && line[length..].trim().is_empty() => {
                        result.fence_context = None;
                    }
                    _ => {}
                }
                continue;
            }
        }
        if result.fence_context.is_some() { continue; }
        if line == done && !done.is_empty() {
            result.terminal_status = Some("Completed".into());
            result.blocked_reason = None;
        } else if let Some(reason) = (!blocked.is_empty()).then(|| line.strip_prefix(blocked)).flatten()
            .or_else(|| line.strip_prefix("BLOCKED:")).or_else(|| line.strip_prefix("BLOCKED："))
            .or_else(|| generic.find(line).map(|m| &line[m.end()..])) {
            result.terminal_status = Some("Blocked".into());
            result.blocked_reason = Some(reason.trim().to_owned());
        }
        if !progress.is_empty() && line.starts_with(progress) {
            result.progress_lines.push(line.to_owned());
            if result.terminal_status.as_deref() == Some("Blocked") {
                result.terminal_status = None;
                result.blocked_reason = None;
            }
        }
    }
    result.preview_lines = lines.iter().skip(lines.len().saturating_sub(20)).map(|line| (*line).to_owned()).collect();
    result.completed_stages = result.progress_lines.len();
    result.last_progress = result.progress_lines.last().cloned();
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn fences_and_indented_markers_are_ignored() {
        let text = "```md\r\nDONE-a\r\n~~~\n````\n    DONE-a\nCODEX-BLOCKED: bad\nPROGRESS: fixed\nDONE-a";
        let feedback = parse(text, "DONE-a", "BLOCKED:", "PROGRESS:", None);
        assert_eq!(feedback.completed_stages, 1);
        assert_eq!(feedback.terminal_status.as_deref(), Some("Completed"));
        assert!(feedback.blocked_reason.is_none());
    }
}
