// SPDX-License-Identifier: GPL-3.0-or-later
//! Only the bundled helper is executable. qpdf never receives a destination
//! path or the user's document path, even for an in-place save.
use super::*;
use std::{
    io::{Seek, Write},
    process::{Command, Stdio},
    time::{Duration, Instant},
};

#[derive(Clone)]
pub(in crate::engine) struct Qpdf {
    exe: PathBuf,
    timeout: Duration,
}

fn failed(message: impl std::fmt::Display) -> AppError {
    AppError::new(ErrorCode::QpdfFailed, format!("qpdf failed: {message}"))
}

impl Qpdf {
    pub(in crate::engine) fn new(resources: &Path) -> Self {
        let exe = resources.join("qpdf/qpdf.exe");
        #[cfg(debug_assertions)]
        let exe = if exe.is_file() {
            exe
        } else {
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("vendor/qpdf/qpdf.exe")
        };
        Self {
            exe,
            timeout: Duration::from_secs(120),
        }
    }

    // Supply one flag per line via stdin. Neither passwords nor qpdf's raw
    // diagnostics (which can echo them) reach argv, logs or IPC.
    pub(super) fn run(
        &self,
        args: &[String],
        output: &File,
        progress: &Progress,
        repair: bool,
    ) -> Result<()> {
        progress.check()?;
        if args.iter().any(|a| a.contains(['\0', '\r', '\n', '\x1a'])) {
            return Err(invalid("Unsupported control character in qpdf parameter"));
        }
        let input = args.join("\n") + "\n";
        let unavailable = |e| {
            AppError::new(
                ErrorCode::QpdfUnavailable,
                format!(
                    "Cannot start bundled qpdf. Repair the Recto installation or run pnpm fetch-qpdf in development. {e}"
                ),
            )
        };
        let exe = self.exe.canonicalize().map_err(unavailable)?;
        let mut stderr = tempfile::tempfile()?;
        let mut command = Command::new(&exe);
        command
            .current_dir(exe.parent().unwrap())
            .arg("@-")
            .stdin(Stdio::piped())
            .stdout(output.try_clone()?)
            .stderr(stderr.try_clone()?);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = command.spawn().map_err(unavailable)?;
        let start = Instant::now();
        let result = (|| {
            // The child blocks on stdin until after assignment. Closing the
            // last job handle also stops qpdf on unwinding or parent exit.
            #[cfg(windows)]
            let _job = attach(&child).map_err(failed)?;
            let mut stdin = child.stdin.take().unwrap();
            let writer =
                std::thread::Builder::new().spawn(move || stdin.write_all(input.as_bytes()))?;
            let status = loop {
                progress.check()?;
                if start.elapsed() >= self.timeout {
                    return Err(AppError::new(
                        ErrorCode::QpdfTimeout,
                        "qpdf exceeded the processing time limit",
                    ));
                }
                if let Some(status) = child.try_wait().map_err(failed)? {
                    break status;
                }
                std::thread::sleep(Duration::from_millis(15));
            };
            let sent = writer.join().map_err(|_| failed("stdin interrupted"))?;
            match status.code() {
                Some(0) => sent.map_err(failed),
                Some(3) if repair => sent.map_err(failed),
                Some(3) => Err(AppError::new(
                    ErrorCode::QpdfWarning,
                    "qpdf reported PDF warnings. Rewrite discarded.",
                )),
                Some(2) => {
                    stderr.rewind()?;
                    let mut buf = Vec::new();
                    stderr.take(65536).read_to_end(&mut buf)?;
                    let message = String::from_utf8_lossy(&buf);
                    if message.contains("invalid password") {
                        Err(AppError::new(
                            ErrorCode::InvalidPassword,
                            "qpdf rejected the password",
                        ))
                    } else if message.contains("No space left") {
                        Err(failed("insufficient disk space"))
                    } else {
                        Err(failed("cannot process this PDF (exit 2)"))
                    }
                }
                _ => Err(failed(format!("unexpected termination ({status})"))),
            }
        })();
        if result.is_err() {
            let _ = child.kill();
            let _ = child.wait();
        }
        result
    }
}

#[cfg(windows)]
fn attach(child: &std::process::Child) -> std::io::Result<std::os::windows::io::OwnedHandle> {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::System::JobObjects::*;
    // SAFETY: unnamed non-inheritable job, wrapped exactly once. Both handles
    // and the fully initialized limits structure live through the calls.
    unsafe {
        let raw = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if raw.is_null() {
            return Err(std::io::Error::last_os_error());
        }
        let job = OwnedHandle::from_raw_handle(raw);
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if SetInformationJobObject(
            raw,
            JobObjectExtendedLimitInformation,
            std::ptr::from_ref(&limits).cast(),
            size_of_val(&limits) as u32,
        ) == 0
            || AssignProcessToJobObject(raw, child.as_raw_handle()) == 0
        {
            return Err(std::io::Error::last_os_error());
        }
        Ok(job)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn errors_are_bounded_and_do_not_leak_arguments() {
        let mut qpdf = Qpdf::new(&PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("vendor"));
        let output = tempfile::tempfile().unwrap();
        let progress = Progress {
            cancelled: Arc::default(),
            send: Arc::new(|_| true),
        };
        let args = ["--unknown=secret".into()];
        let err = qpdf.run(&args, &output, &progress, false).unwrap_err();
        assert_eq!(err.code, ErrorCode::QpdfFailed);
        assert!(!err.message.contains("secret"));
        qpdf.timeout = Duration::ZERO;
        assert_eq!(
            qpdf.run(&args, &output, &progress, false).unwrap_err().code,
            ErrorCode::QpdfTimeout
        );
        qpdf.exe = PathBuf::from("absent-qpdf.exe");
        assert_eq!(
            qpdf.run(&args, &output, &progress, false).unwrap_err().code,
            ErrorCode::QpdfUnavailable
        );
    }

    #[test]
    fn unavailable_timeout_and_cancellation_leave_original_intact() {
        crate::engine::tests::with_engine(async |engine, temp| {
            let mut engine = engine.clone();
            let path = temp.join("original.pdf");
            let bytes = include_bytes!("../../../../../fixtures/classic.pdf");
            std::fs::write(&path, bytes).unwrap();
            let id = engine
                .open(path.to_string_lossy().into_owned(), None)
                .await
                .unwrap()
                .doc_id;
            for code in [
                ErrorCode::Cancelled,
                ErrorCode::QpdfTimeout,
                ErrorCode::QpdfUnavailable,
            ] {
                match code {
                    ErrorCode::QpdfTimeout => engine.qpdf.timeout = Duration::ZERO,
                    ErrorCode::QpdfUnavailable => engine.qpdf.exe = temp.join("absent.exe"),
                    _ => {}
                }
                let job = serde_json::from_value(
                    serde_json::json!({"kind":"rewrite","docId":id,"options":{"action":"clean"}}),
                )
                .unwrap();
                let err = engine
                    .run_organize_job("test-qpdf".into(), job, move |p| {
                        code != ErrorCode::Cancelled || p.completed < 3
                    })
                    .await
                    .unwrap_err();
                assert_eq!(err.code, code);
                assert_eq!(std::fs::read(&path).unwrap(), bytes);
                assert!(
                    !std::fs::read_dir(temp)
                        .unwrap()
                        .flatten()
                        .any(|f| f.file_name().to_string_lossy().starts_with(".recto-save-"))
                );
            }
            engine.close(id).await.unwrap();
        });
    }
}
