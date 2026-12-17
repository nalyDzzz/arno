// SPDX-License-Identifier: GPL-3.0-or-later
use super::{DocId, RenderRequest, Request, View};
use crate::error::{AppError, ErrorCode};
use std::{
    collections::{HashMap, VecDeque},
    sync::{Mutex, mpsc::Receiver},
};

#[derive(Clone, Copy, Debug)]
pub struct ViewGeneration {
    pub view: View,
    pub generation: u64,
}

impl From<&RenderRequest> for ViewGeneration {
    fn from(job: &RenderRequest) -> Self {
        Self {
            view: job.view,
            generation: job.generation,
        }
    }
}

#[derive(Default)]
pub(super) struct Scheduler {
    control: VecDeque<Request>,
    interactive: Vec<Request>,
    background: VecDeque<Request>,
}

impl Scheduler {
    #[cfg(windows)]
    pub fn cancel_prints(
        &mut self,
        matches: impl Fn(&super::print::Job) -> bool,
    ) -> Result<(), AppError> {
        let mut result = Ok(());
        self.background.retain_mut(|request| {
            if let Request::PrintPage(job) = request
                && matches(job)
            {
                if let Err(error) = job.cancel() {
                    result = Err(error);
                }
                return false;
            }
            true
        });
        result
    }

    pub fn cancel_searches(&mut self, matches: impl Fn(&super::search::Search) -> bool) {
        self.background.retain(|request| {
            if let Request::SearchPage(job) = request
                && matches(job)
            {
                job.cancel();
                return false;
            }
            true
        });
    }

    pub fn push(&mut self, request: Request) {
        match request {
            Request::Render {
                job: RenderRequest {
                    view: View::Main, ..
                },
                ..
            } => self.interactive.push(request),
            Request::JobSlice(_) | Request::SearchPage(_) | Request::Render { .. } => {
                self.background.push_back(request)
            }
            #[cfg(windows)]
            Request::OcrRender(_) => self.background.push_back(request),
            #[cfg(windows)]
            Request::PrintPage(_) => self.background.push_back(request),
            _ => self.control.push_back(request),
        }
    }

    pub fn next(&mut self, incoming: &Receiver<Request>) -> Option<Request> {
        if self.control.is_empty() && self.interactive.is_empty() && self.background.is_empty() {
            self.push(incoming.recv().ok()?);
        }
        for request in incoming.try_iter() {
            self.push(request);
        }
        self.control
            .pop_front()
            .or_else(|| self.interactive.pop())
            .or_else(|| self.background.pop_front())
    }
}

// Only generation numbers cross threads. Keep them current even while the
// engine is blocked in a native render, then discard obsolete results.
#[derive(Default)]
pub(super) struct Generations(Mutex<HashMap<DocId, [u64; 2]>>);

impl Generations {
    pub fn register(&self, id: DocId) {
        self.0.lock().unwrap().insert(id, [0; 2]);
    }
    pub fn remove(&self, id: &str) {
        self.0.lock().unwrap().remove(id);
    }
    pub fn submit(&self, id: &str, job: ViewGeneration) -> Result<(), AppError> {
        let mut latest = self.0.lock().unwrap();
        let generation =
            &mut latest.get_mut(id).ok_or_else(AppError::missing_document)?[job.view as usize];
        if job.generation < *generation {
            return Err(cancelled());
        }
        *generation = job.generation;
        Ok(())
    }
    pub fn check(&self, id: &str, job: ViewGeneration) -> Result<(), AppError> {
        let latest = self.0.lock().unwrap();
        let current = latest.get(id).ok_or_else(AppError::missing_document)?;
        if current[job.view as usize] == job.generation {
            Ok(())
        } else {
            Err(cancelled())
        }
    }
}

fn cancelled() -> AppError {
    AppError::new(ErrorCode::Cancelled, "View request superseded")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use tokio::sync::oneshot;

    #[test]
    fn newest_interactive_before_background_fifo() {
        let (sender, receiver) = mpsc::channel();
        let mut scheduler = Scheduler::default();
        for (page_index, view) in [View::Thumbs, View::Main, View::Thumbs, View::Main]
            .into_iter()
            .enumerate()
        {
            sender
                .send(Request::Render {
                    job: RenderRequest {
                        doc_id: "1".into(),
                        page_index: page_index as u32,
                        scale: if view == View::Main { 0.2 } else { 1. },
                        view,
                        generation: 1,
                        hide_annotations: false,
                        tile: None,
                    },
                    reply: oneshot::channel().0,
                })
                .unwrap();
        }
        for path in ["first", "second"] {
            sender
                .send(Request::Open {
                    path: path.into(),
                    password: None,
                    reply: oneshot::channel().0,
                })
                .unwrap();
        }
        sender
            .send(Request::Close {
                force: false,
                doc_id: "1".into(),
                reply: oneshot::channel().0,
            })
            .unwrap();
        drop(sender);
        for expected in ["first", "second"] {
            assert!(
                matches!(scheduler.next(&receiver),Some(Request::Open{path,..}) if path==expected)
            );
        }
        assert!(matches!(
            scheduler.next(&receiver),
            Some(Request::Close { .. })
        ));
        for expected in [3, 1, 0, 2] {
            let Some(Request::Render { job, .. }) = scheduler.next(&receiver) else {
                panic!("missing job")
            };
            assert_eq!(job.page_index, expected);
        }
        assert!(scheduler.next(&receiver).is_none());
    }
}

#[cfg(test)]
mod generation_tests {
    use super::*;

    #[test]
    fn newer_submission_invalidates_pending_and_in_flight_jobs_only_for_its_document() {
        let state = Generations::default();
        let job = ViewGeneration {
            view: View::Main,
            generation: 1,
        };
        state.register("a".into());
        state.register("b".into());
        state.submit("a", job).unwrap();
        state.submit("b", job).unwrap();
        let thumbs = ViewGeneration {
            view: View::Thumbs,
            ..job
        };
        state.submit("a", thumbs).unwrap();
        let newer = ViewGeneration {
            generation: 2,
            ..job
        };
        state.submit("a", newer).unwrap();
        assert_eq!(
            state.check("a", job).unwrap_err().code,
            ErrorCode::Cancelled
        );
        state.check("b", job).unwrap();
        state.check("a", thumbs).unwrap();
        state.check("a", newer).unwrap();
        state.remove("a");
        assert_eq!(
            state.check("a", newer).unwrap_err().code,
            ErrorCode::DocNotFound
        );
    }
}
