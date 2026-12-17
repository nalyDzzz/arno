// SPDX-License-Identifier: GPL-3.0-or-later
use std::path::Path;

pub fn check(path: &str, password: &str, signed: bool) {
    check_against(path, password, signed, None)
}

pub fn check_against(path: &str, password: &str, signed: bool, reference: Option<(&str, &str)>) {
    let file = lopdf::Document::load_with_password(path, password).unwrap();
    assert_eq!(file.xref_recovery, None, "{path}");
    let mut command = std::process::Command::new("python");
    command
        .arg("-I")
        .arg(Path::new(env!("CARGO_MANIFEST_DIR")).join("../scripts/check-pdf.py"))
        .args([path, "--password", password]);
    if let Some((original, pw)) = reference {
        command.args(["--reference", original, "--reference-password", pw]);
    }
    if signed {
        command.arg("--signed");
    }
    let output = match command.output() {
        Ok(output) if output.status.code() != Some(77) => output,
        Ok(_) => {
            eprintln!("Skipping independent check: install scripts/requirements.txt");
            return;
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            eprintln!("Skipping independent check: python not installed");
            return;
        }
        Err(err) => panic!("Cannot launch checker: {err}"),
    };
    assert!(
        output.status.success(),
        "{path}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    eprintln!("{path}: {}", String::from_utf8_lossy(&output.stdout));
}
