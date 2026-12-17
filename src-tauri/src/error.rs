// SPDX-License-Identifier: GPL-3.0-or-later
use serde::Serialize;
use std::{fmt, io};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ErrorCode {
    PasswordRequired,
    InvalidPassword,
    FileNotFound,
    InvalidPdf,
    Unsupported,
    NeedsRepair,
    Restricted,
    ReadOnlyFile,
    UnsupportedCharacters,
    UnsupportedAnnotation,
    UnsupportedXfa,
    SaveFailed,
    UnsavedChanges,
    InvalidEdit,
    SignedDocument,
    DocumentChanged,
    QpdfUnavailable,
    QpdfFailed,
    QpdfWarning,
    QpdfTimeout,
    SourceInvalid,
    PathExists,
    TooLarge,
    Io,
    DocNotFound,
    PageOutOfRange,
    BrokenPage,
    Cancelled,
    EngineUnavailable,
    AiConsentRequired,
    AiAuth,
    AiBilling,
    AiPermission,
    AiNotFound,
    AiTooLarge,
    AiRateLimited,
    AiSpendLimit,
    AiOverloaded,
    AiServer,
    AiInvalidRequest,
    AiNetwork,
    AiNotConfigured,
    Internal,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppError {
    pub code: ErrorCode,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
}

impl AppError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            reason: None,
            request_id: None,
        }
    }
    pub fn internal(error: impl fmt::Display) -> Self {
        Self::new(ErrorCode::Internal, error.to_string())
    }
    pub fn engine_unavailable() -> Self {
        Self::new(
            ErrorCode::EngineUnavailable,
            "PDF engine unavailable. Restart Recto.",
        )
    }
    pub fn missing_document() -> Self {
        Self::new(ErrorCode::DocNotFound, "Document is no longer open")
    }
}

impl From<io::Error> for AppError {
    fn from(error: io::Error) -> Self {
        let code = if error.kind() == io::ErrorKind::NotFound {
            ErrorCode::FileNotFound
        } else {
            ErrorCode::Io
        };
        Self::new(code, error.to_string())
    }
}

impl fmt::Display for AppError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}
impl std::error::Error for AppError {}
