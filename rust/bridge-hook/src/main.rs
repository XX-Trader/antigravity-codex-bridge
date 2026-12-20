use std::env;
use std::fs;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

const MAX_IPC_REQUEST_BYTES: usize = 16 * 1024 * 1024;
const CONNECT_TIMEOUT_MS: u64 = 500;
const IO_TIMEOUT_MS: u64 = 15_000;

#[derive(Clone, Copy, PartialEq, Eq)]
enum HookMode {
    Origin,
    Context,
    PostTool,
    Stop,
}

impl HookMode {
    fn cli_flag(self) -> &'static str {
        match self {
            HookMode::Origin => "--origin-hook",
            HookMode::Context => "--context-hook",
            HookMode::PostTool => "--post-tool-hook",
            HookMode::Stop => "--stop-hook",
        }
    }

    fn ipc_name(self) -> &'static str {
        match self {
            HookMode::Origin => "origin",
            HookMode::Context => "context",
            HookMode::PostTool => "post_tool",
            HookMode::Stop => "stop",
        }
    }

    fn is_fail_open(self) -> bool {
        !matches!(self, HookMode::Origin)
    }
}

struct Args {
    mode: HookMode,
    mcp_config_path: Option<String>,
    project_root: Option<String>,
    node_entry: Option<String>,
    notifier_script: Option<String>,
}

fn parse_args() -> Result<Args, String> {
    let mut mode: Option<HookMode> = None;
    let mut mcp_config_path: Option<String> = None;
    let mut project_root: Option<String> = None;
    let mut node_entry: Option<String> = None;
    let mut notifier_script: Option<String> = None;

    let raw: Vec<String> = env::args().skip(1).collect();
    let mut i = 0;
    while i < raw.len() {
        let a = raw[i].as_str();
        match a {
            "-OriginHook" | "--origin-hook" => mode = Some(HookMode::Origin),
            "-ContextHook" | "--context-hook" => mode = Some(HookMode::Context),
            "-PostToolHook" | "--post-tool-hook" => mode = Some(HookMode::PostTool),
            "-StopHook" | "--stop-hook" => mode = Some(HookMode::Stop),
            "-McpConfigPath" | "--config" => {
                i += 1;
                if i >= raw.len() {
                    return Err("Missing value for -McpConfigPath".to_string());
                }
                mcp_config_path = Some(raw[i].clone());
            }
            "-ProjectRoot" | "--project-root" => {
                i += 1;
                if i >= raw.len() {
                    return Err("Missing value for -ProjectRoot".to_string());
                }
                project_root = Some(raw[i].clone());
            }
            "-NodeEntry" | "--node-entry" => {
                i += 1;
                if i >= raw.len() {
                    return Err("Missing value for -NodeEntry".to_string());
                }
                node_entry = Some(raw[i].clone());
            }
            "-NotifierScript" | "--notifier-script" => {
                i += 1;
                if i >= raw.len() {
                    return Err("Missing value for -NotifierScript".to_string());
                }
                notifier_script = Some(raw[i].clone());
            }
            _ => {}
        }
        i += 1;
    }

    let mode = mode.ok_or_else(|| {
        "One of -OriginHook, -ContextHook, -PostToolHook, -StopHook is required".to_string()
    })?;
    Ok(Args {
        mode,
        mcp_config_path,
        project_root,
        node_entry,
        notifier_script,
    })
}

fn read_stdin_all() -> String {
    let mut buf = Vec::with_capacity(4096);
    let stdin = io::stdin();
    let mut handle = stdin.lock();
    let _ = handle.read_to_end(&mut buf);
    String::from_utf8_lossy(&buf).into_owned()
}

// --- Minimal strict JSON parser & serializer (zero external crates) ---

#[derive(Debug, Clone)]
enum JsonVal {
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    Arr(Vec<JsonVal>),
    Obj(Vec<(String, JsonVal)>),
}

impl JsonVal {
    fn get(&self, key: &str) -> Option<&JsonVal> {
        if let JsonVal::Obj(entries) = self {
            for (k, v) in entries {
                if k == key {
                    return Some(v);
                }
            }
        }
        None
    }

    fn as_str(&self) -> Option<&str> {
        if let JsonVal::Str(s) = self {
            Some(s.as_str())
        } else {
            None
        }
    }

    fn as_u64(&self) -> Option<u64> {
        if let JsonVal::Num(n) = self {
            if n.is_finite() && *n >= 0.0 {
                return Some(*n as u64);
            }
        }
        None
    }

    fn as_i32(&self) -> Option<i32> {
        if let JsonVal::Num(n) = self {
            if n.is_finite() {
                return Some(*n as i32);
            }
        }
        None
    }

    fn as_bool(&self) -> Option<bool> {
        if let JsonVal::Bool(b) = self {
            Some(*b)
        } else {
            None
        }
    }

    fn as_arr(&self) -> Option<&[JsonVal]> {
        if let JsonVal::Arr(v) = self {
            Some(v.as_slice())
        } else {
            None
        }
    }
}

struct JsonParser<'a> {
    src: &'a str,
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> JsonParser<'a> {
    fn new(input: &'a str) -> Self {
        let s = input.strip_prefix('\u{feff}').unwrap_or(input);
        Self {
            src: s,
            bytes: s.as_bytes(),
            pos: 0,
        }
    }

    fn skip_ws(&mut self) {
        while self.pos < self.bytes.len() {
            match self.bytes[self.pos] {
                b' ' | b'\t' | b'\r' | b'\n' => self.pos += 1,
                _ => break,
            }
        }
    }

    fn peek(&mut self) -> Option<u8> {
        self.skip_ws();
        self.bytes.get(self.pos).copied()
    }

    fn parse_value(&mut self) -> Result<JsonVal, ()> {
        match self.peek() {
            Some(b'"') => self.parse_string().map(JsonVal::Str),
            Some(b'{') => self.parse_object(),
            Some(b'[') => self.parse_array(),
            Some(b't') => self.expect_lit(b"true", JsonVal::Bool(true)),
            Some(b'f') => self.expect_lit(b"false", JsonVal::Bool(false)),
            Some(b'n') => self.expect_lit(b"null", JsonVal::Null),
            Some(b'-') | Some(b'0'..=b'9') => self.parse_number(),
            _ => Err(()),
        }
    }

    fn expect_lit(&mut self, lit: &[u8], val: JsonVal) -> Result<JsonVal, ()> {
        if self.bytes[self.pos..].starts_with(lit) {
            self.pos += lit.len();
            Ok(val)
        } else {
            Err(())
        }
    }

    fn parse_number(&mut self) -> Result<JsonVal, ()> {
        let start = self.pos;
        if self.bytes.get(self.pos) == Some(&b'-') {
            self.pos += 1;
        }
        while self.pos < self.bytes.len() {
            match self.bytes[self.pos] {
                b'0'..=b'9' | b'.' | b'e' | b'E' | b'+' | b'-' => self.pos += 1,
                _ => break,
            }
        }
        let s = std::str::from_utf8(&self.bytes[start..self.pos]).map_err(|_| ())?;
        s.parse::<f64>().map(JsonVal::Num).map_err(|_| ())
    }

    fn parse_hex4(&mut self) -> Result<u16, ()> {
        if self.pos + 4 > self.bytes.len() {
            return Err(());
        }
        let s = std::str::from_utf8(&self.bytes[self.pos..self.pos + 4]).map_err(|_| ())?;
        self.pos += 4;
        u16::from_str_radix(s, 16).map_err(|_| ())
    }

    fn parse_string(&mut self) -> Result<String, ()> {
        if self.bytes.get(self.pos) != Some(&b'"') {
            return Err(());
        }
        self.pos += 1;
        let mut out = String::new();
        while self.pos < self.bytes.len() {
            let b = self.bytes[self.pos];
            if b == b'"' {
                self.pos += 1;
                return Ok(out);
            }
            if b == b'\\' {
                self.pos += 1;
                if self.pos >= self.bytes.len() {
                    return Err(());
                }
                match self.bytes[self.pos] {
                    b'"' => {
                        out.push('"');
                        self.pos += 1;
                    }
                    b'\\' => {
                        out.push('\\');
                        self.pos += 1;
                    }
                    b'/' => {
                        out.push('/');
                        self.pos += 1;
                    }
                    b'b' => {
                        out.push('\u{0008}');
                        self.pos += 1;
                    }
                    b'f' => {
                        out.push('\u{000C}');
                        self.pos += 1;
                    }
                    b'n' => {
                        out.push('\n');
                        self.pos += 1;
                    }
                    b'r' => {
                        out.push('\r');
                        self.pos += 1;
                    }
                    b't' => {
                        out.push('\t');
                        self.pos += 1;
                    }
                    b'u' => {
                        self.pos += 1;
                        let code = self.parse_hex4()?;
                        if (0xD800..=0xDBFF).contains(&code) {
                            if self.pos + 2 <= self.bytes.len()
                                && self.bytes[self.pos] == b'\\'
                                && self.bytes[self.pos + 1] == b'u'
                            {
                                self.pos += 2;
                                let low = self.parse_hex4()?;
                                if (0xDC00..=0xDFFF).contains(&low) {
                                    let combined = 0x10000
                                        + (((code as u32 - 0xD800) << 10) | (low as u32 - 0xDC00));
                                    if let Some(ch) = char::from_u32(combined) {
                                        out.push(ch);
                                        continue;
                                    }
                                }
                            }
                            return Err(());
                        }
                        if let Some(ch) = char::from_u32(code as u32) {
                            out.push(ch);
                        } else {
                            return Err(());
                        }
                    }
                    _ => return Err(()),
                }
            } else if b < 0x80 {
                out.push(b as char);
                self.pos += 1;
            } else {
                // self.src is already validated UTF-8 and self.pos is on a char boundary: O(1) decode.
                let ch = self.src[self.pos..].chars().next().ok_or(())?;
                out.push(ch);
                self.pos += ch.len_utf8();
            }
        }
        Err(())
    }

    fn parse_array(&mut self) -> Result<JsonVal, ()> {
        self.pos += 1; // '['
        let mut arr = Vec::new();
        if self.peek() == Some(b']') {
            self.pos += 1;
            return Ok(JsonVal::Arr(arr));
        }
        loop {
            arr.push(self.parse_value()?);
            match self.peek() {
                Some(b',') => self.pos += 1,
                Some(b']') => {
                    self.pos += 1;
                    return Ok(JsonVal::Arr(arr));
                }
                _ => return Err(()),
            }
        }
    }

    fn parse_object(&mut self) -> Result<JsonVal, ()> {
        self.pos += 1; // '{'
        let mut entries = Vec::new();
        if self.peek() == Some(b'}') {
            self.pos += 1;
            return Ok(JsonVal::Obj(entries));
        }
        loop {
            self.skip_ws();
            let key = self.parse_string()?;
            if self.peek() != Some(b':') {
                return Err(());
            }
            self.pos += 1;
            let val = self.parse_value()?;
            entries.push((key, val));
            match self.peek() {
                Some(b',') => self.pos += 1,
                Some(b'}') => {
                    self.pos += 1;
                    return Ok(JsonVal::Obj(entries));
                }
                _ => return Err(()),
            }
        }
    }
}

fn parse_json(input: &str) -> Option<JsonVal> {
    let mut parser = JsonParser::new(input);
    parser.parse_value().ok()
}

fn json_escape_str(s: &str, out: &mut String) {
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{0008}' => out.push_str("\\b"),
            '\u{000C}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                use std::fmt::Write as _;
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

struct McpConfigMeta {
    node_exe: Option<String>,
    notifier_script: Option<String>,
    data_roots: Vec<String>,
    build: Option<String>,
}

fn read_file_retry(path: &Path) -> Option<String> {
    for attempt in 0..4 {
        if let Ok(text) = fs::read_to_string(path) {
            return Some(text);
        }
        if attempt < 3 {
            std::thread::sleep(Duration::from_millis(30));
        }
    }
    None
}

fn load_mcp_meta(mcp_path: &str) -> McpConfigMeta {
    let mut meta = McpConfigMeta {
        node_exe: None,
        notifier_script: None,
        data_roots: Vec::new(),
        build: None,
    };
    let Some(text) = read_file_retry(Path::new(mcp_path)) else {
        return meta;
    };
    let Some(doc) = parse_json(&text) else {
        return meta;
    };
    let Some(entry) = doc.get("mcpServers").and_then(|s| s.get("codex-executor")) else {
        return meta;
    };
    if let Some(cmd) = entry.get("command").and_then(|v| v.as_str()) {
        if !cmd.trim().is_empty() {
            meta.node_exe = Some(cmd.to_string());
        }
    }
    if let Some(args) = entry.get("args").and_then(|v| v.as_arr()) {
        if let Some(first) = args.first().and_then(|v| v.as_str()) {
            let server_path = Path::new(first);
            if let Some(parent) = server_path.parent() {
                let candidate = parent.join("notifier.cjs");
                if candidate.exists() {
                    meta.notifier_script = Some(candidate.to_string_lossy().into_owned());
                }
            }
        }
    }
    if let Some(env_obj) = entry.get("env") {
        if let Some(b) = env_obj.get("CODEX_EXECUTOR_BUILD").and_then(|v| v.as_str()) {
            if !b.trim().is_empty() {
                meta.build = Some(b.to_string());
            }
        }
        if let Some(d) = env_obj.get("CODEX_EXECUTOR_DATA").and_then(|v| v.as_str()) {
            if !d.trim().is_empty() {
                meta.data_roots.push(d.to_string());
            }
        }
        if let Some(raw_projects) = env_obj
            .get("CODEX_EXECUTOR_PROJECTS")
            .and_then(|v| v.as_str())
        {
            if let Some(JsonVal::Arr(items)) = parse_json(raw_projects) {
                for item in items {
                    if let Some(d) = item.get("data").and_then(|v| v.as_str()) {
                        let s = d.to_string();
                        if !s.is_empty() && !meta.data_roots.contains(&s) {
                            meta.data_roots.push(s);
                        }
                    }
                }
            }
        }
    }
    meta
}

fn try_ipc_call(
    args: &Args,
    meta: &McpConfigMeta,
    payload: &str,
) -> Option<(String, i32)> {
    // Allow explicit bypass in tests or debugging.
    if env::var("CODEX_EXECUTOR_HOOK_DISABLE_IPC").ok().as_deref() == Some("1") {
        return None;
    }

    let mut ipc_files: Vec<PathBuf> = Vec::new();
    if let Ok(explicit) = env::var("CODEX_EXECUTOR_HOOK_IPC_FILE") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            ipc_files.push(PathBuf::from(trimmed));
        }
    }
    for root in &meta.data_roots {
        let p = Path::new(root).join("hook-ipc.json");
        if !ipc_files.contains(&p) {
            ipc_files.push(p);
        }
    }

    for ipc_path in ipc_files {
        let Ok(raw) = fs::read_to_string(&ipc_path) else {
            continue;
        };
        let Some(doc) = parse_json(&raw) else {
            continue;
        };
        let Some(port_u64) = doc.get("port").and_then(|v| v.as_u64()) else {
            continue;
        };
        if port_u64 == 0 || port_u64 > 65535 {
            continue;
        }
        let Some(token) = doc.get("token").and_then(|v| v.as_str()) else {
            continue;
        };
        if token.is_empty() {
            continue;
        }
        // If both mcp_config and hook-ipc advertise a build hash, require exact match so
        // stale sidecars never serve outdated hook logic after a bridge upgrade.
        if let (Some(expected_build), Some(ipc_build)) = (
            meta.build.as_deref(),
            doc.get("build").and_then(|v| v.as_str()),
        ) {
            if !expected_build.is_empty() && !ipc_build.is_empty() && expected_build != ipc_build {
                continue;
            }
        }

        let addr: SocketAddr = ([127, 0, 0, 1], port_u64 as u16).into();
        let Ok(mut stream) =
            TcpStream::connect_timeout(&addr, Duration::from_millis(CONNECT_TIMEOUT_MS))
        else {
            continue;
        };
        let _ = stream.set_nodelay(true);
        let _ = stream.set_read_timeout(Some(Duration::from_millis(IO_TIMEOUT_MS)));
        let _ = stream.set_write_timeout(Some(Duration::from_millis(IO_TIMEOUT_MS)));

        let mut req = String::with_capacity(payload.len() + 256);
        req.push_str("{\"token\":");
        json_escape_str(token, &mut req);
        req.push_str(",\"mode\":");
        json_escape_str(args.mode.ipc_name(), &mut req);
        if let Some(ref cfg) = args.mcp_config_path {
            req.push_str(",\"config_path\":");
            json_escape_str(cfg, &mut req);
        }
        if let Some(ref proj) = args.project_root {
            req.push_str(",\"project_root\":");
            json_escape_str(proj, &mut req);
        }
        req.push_str(",\"payload\":");
        json_escape_str(payload, &mut req);
        req.push_str("}\n");

        if req.len() > MAX_IPC_REQUEST_BYTES {
            return None;
        }

        if stream.write_all(req.as_bytes()).is_err() {
            continue;
        }
        let _ = stream.flush();

        let mut reader = BufReader::new(stream);
        let mut resp_line = String::new();
        match reader.read_line(&mut resp_line) {
            Ok(n) if n > 0 => {
                if let Some(resp) = parse_json(&resp_line) {
                    if resp.get("ok").and_then(|v| v.as_bool()) == Some(true) {
                        if let Some(out) = resp.get("stdout").and_then(|v| v.as_str()) {
                            let code = resp
                                .get("exit_code")
                                .and_then(|v| v.as_i32())
                                .unwrap_or(0);
                            return Some((out.to_string(), code));
                        }
                    }
                }
            }
            _ => continue,
        }
    }
    None
}

fn resolve_notifier_script(args: &Args, meta: &McpConfigMeta) -> Option<String> {
    if let Some(ref p) = args.notifier_script {
        if Path::new(p).exists() {
            return Some(p.clone());
        }
    }
    if let Some(ref p) = meta.notifier_script {
        if Path::new(p).exists() {
            return Some(p.clone());
        }
    }
    if let Ok(explicit) = env::var("CODEX_EXECUTOR_NOTIFIER_SCRIPT") {
        if Path::new(explicit.trim()).exists() {
            return Some(explicit.trim().to_string());
        }
    }
    // Check sibling src/notifier.cjs relative to the shim binary (works when binary lives in repo or dist/).
    if let Ok(exe) = env::current_exe() {
        let mut dir = exe.parent();
        for _ in 0..4 {
            let Some(d) = dir else { break };
            let c1 = d.join("notifier.cjs");
            if c1.exists() {
                return Some(c1.to_string_lossy().into_owned());
            }
            let c2 = d.join("src").join("notifier.cjs");
            if c2.exists() {
                return Some(c2.to_string_lossy().into_owned());
            }
            dir = d.parent();
        }
    }
    None
}

fn fallback_node_call(args: &Args, meta: &McpConfigMeta, payload: &str) -> Result<(String, i32), String> {
    let node_exe = args
        .node_entry
        .clone()
        .or_else(|| meta.node_exe.clone())
        .unwrap_or_else(|| "node.exe".to_string());
    let notifier = resolve_notifier_script(args, meta)
        .ok_or_else(|| "Unable to locate notifier.cjs for hook fallback".to_string())?;

    let mut cmd = Command::new(&node_exe);
    cmd.arg(&notifier).arg(args.mode.cli_flag());
    if let Some(ref cfg) = args.mcp_config_path {
        cmd.arg("--config").arg(cfg);
    } else if let Some(ref proj) = args.project_root {
        cmd.arg(proj);
    }
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to spawn node hook fallback ({node_exe}): {e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(payload.as_bytes());
    }
    let output = child
        .wait_with_output()
        .map_err(|e| format!("Failed waiting for node hook fallback: {e}"))?;
    let code = output.status.code().unwrap_or(1);
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    if code != 0 && !output.stderr.is_empty() {
        let _ = io::stderr().write_all(&output.stderr);
    }
    Ok((stdout, code))
}

fn main() {
    let args = match parse_args() {
        Ok(a) => a,
        Err(msg) => {
            let _ = writeln!(io::stderr(), "{msg}");
            std::process::exit(1);
        }
    };

    let payload = read_stdin_all();
    let meta = args
        .mcp_config_path
        .as_deref()
        .map(load_mcp_meta)
        .unwrap_or(McpConfigMeta {
            node_exe: None,
            notifier_script: None,
            data_roots: Vec::new(),
            build: None,
        });

    if let Some((out, code)) = try_ipc_call(&args, &meta, &payload) {
        if args.mode.is_fail_open() && code != 0 {
            let _ = writeln!(io::stdout(), "{{}}");
            std::process::exit(0);
        }
        let _ = io::stdout().write_all(out.as_bytes());
        if !out.ends_with('\n') {
            let _ = io::stdout().write_all(b"\n");
        }
        std::process::exit(code);
    }

    match fallback_node_call(&args, &meta, &payload) {
        Ok((out, code)) => {
            if args.mode.is_fail_open() && code != 0 {
                let _ = writeln!(io::stdout(), "{{}}");
                std::process::exit(0);
            }
            let _ = io::stdout().write_all(out.as_bytes());
            if !out.ends_with('\n') {
                let _ = io::stdout().write_all(b"\n");
            }
            std::process::exit(code);
        }
        Err(err) => {
            if args.mode.is_fail_open() {
                let _ = writeln!(io::stdout(), "{{}}");
                std::process::exit(0);
            }
            let _ = writeln!(io::stderr(), "{err}");
            let mut reply = String::from("{\"decision\":\"deny\",\"reason\":");
            json_escape_str(&format!("桥接钩子执行失败，未执行：{err}"), &mut reply);
            reply.push_str("}\n");
            let _ = io::stdout().write_all(reply.as_bytes());
            std::process::exit(0);
        }
    }
}
