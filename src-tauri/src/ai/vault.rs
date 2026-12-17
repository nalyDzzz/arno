// SPDX-License-Identifier: GPL-3.0-or-later
use super::*;

pub(super) struct Secret(pub zeroize::Zeroizing<String>);
impl Secret {
    pub fn new(value: String) -> Self {
        Self(zeroize::Zeroizing::new(value))
    }
}
impl std::fmt::Debug for Secret {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("[REDACTED]")
    }
}
pub(super) trait Vault: Send + Sync {
    fn get(&self, target: &str) -> Result<Option<Secret>>;
    fn set(&self, target: &str, key: Option<Secret>) -> Result<()>;
}
pub(super) struct WindowsVault;
#[cfg(windows)]
mod credentials {
    use super::*;
    use windows_sys::Win32::{
        Foundation::{ERROR_NOT_FOUND, GetLastError},
        Security::Credentials::*,
    };
    fn error() -> AppError {
        AppError::new(
            ErrorCode::Io,
            "Could not access Windows Credential Manager.",
        )
    }
    fn wide(target: &str) -> Vec<u16> {
        target.encode_utf16().chain([0]).collect()
    }
    impl Vault for WindowsVault {
        fn get(&self, target: &str) -> Result<Option<Secret>> {
            let mut ptr = std::ptr::null_mut();
            // SAFETY: the target is nul-terminated. Windows owns the returned credential
            // and blob until CredFree. Copy only its specified byte count.
            unsafe {
                if CredReadW(wide(target).as_ptr(), CRED_TYPE_GENERIC, 0, &mut ptr) == 0 {
                    return if GetLastError() == ERROR_NOT_FOUND {
                        Ok(None)
                    } else {
                        Err(error())
                    };
                }
                let c = &*ptr;
                let bytes = if c.CredentialBlob.is_null() {
                    vec![]
                } else {
                    std::slice::from_raw_parts(c.CredentialBlob, c.CredentialBlobSize as usize)
                        .to_vec()
                };
                CredFree(ptr.cast());
                String::from_utf8(bytes)
                    .map(|s| Some(Secret::new(s)))
                    .map_err(|_| error())
            }
        }
        fn set(&self, target: &str, key: Option<Secret>) -> Result<()> {
            let mut target = wide(target);
            // SAFETY: both buffers remain alive for the synchronous Cred* calls.
            unsafe {
                if let Some(mut key) = key {
                    let c = CREDENTIALW {
                        Type: CRED_TYPE_GENERIC,
                        TargetName: target.as_mut_ptr(),
                        CredentialBlobSize: key.0.len().try_into().map_err(|_| invalid())?,
                        CredentialBlob: key.0.as_mut_ptr(),
                        Persist: CRED_PERSIST_LOCAL_MACHINE,
                        ..Default::default()
                    };
                    if CredWriteW(&c, 0) == 0 {
                        return Err(error());
                    }
                } else if CredDeleteW(target.as_ptr(), CRED_TYPE_GENERIC, 0) == 0
                    && GetLastError() != ERROR_NOT_FOUND
                {
                    return Err(error());
                }
            }
            Ok(())
        }
    }
}
#[cfg(not(windows))]
impl Vault for WindowsVault {
    fn get(&self, _: &str) -> Result<Option<Secret>> {
        Err(settings::missing())
    }
    fn set(&self, _: &str, _: Option<Secret>) -> Result<()> {
        Err(settings::missing())
    }
}
