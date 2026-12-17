// SPDX-License-Identifier: GPL-3.0-or-later
use super::{DocId, RenderRequest, Request, View};
use crate::error::{AppError, ErrorCode};
use std::{
    collections::{HashMap, VecDeque},
    sync::{Mutex, mpsc::Receiver},
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Priority {
    Interactive,
    Background,
}

#[derive(Default)]
pub(super) struct Scheduler {
    control: VecDeque<Request>,
    interactive: Vec<Request>,
    background: VecDeque<Request>,
}

impl Scheduler {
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
            // Process lifecycle operations in arrival order so two queued
            // starts cannot accidentally supersede the newer query.
            Request::StartSearch { .. } | Request::CancelSearch { .. } | Request::Close { .. } => {
                self.control.push_back(request)
            }
            Request::SearchPage(_)
            | Request::Render {
                job: RenderRequest {
                    view: View::Thumbs, ..
                },
                ..
            }
            | Request::Render {
                priority: Priority::Background,
                ..
            } => self.background.push_back(request),
            _ => self.interactive.push(request),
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
    pub fn submit(&self, job: &RenderRequest) -> Result<(), AppError> {
        let mut latest = self.0.lock().unwrap();
        let generation = &mut latest
            .get_mut(&job.doc_id)
            .ok_or_else(AppError::missing_document)?[job.view as usize];
        if job.generation < *generation {
            return Err(cancelled());
        }
        *generation = job.generation;
        Ok(())
    }
    pub fn check(&self, job: &RenderRequest) -> Result<(), AppError> {
        if self
            .0
            .lock()
            .unwrap()
            .get(&job.doc_id)
            .is_some_and(|g| g[job.view as usize] == job.generation)
        {
            Ok(())
        } else {
            Err(cancelled())
        }
    }
}

fn cancelled() -> AppError {
    AppError::new(ErrorCode::Cancelled, "Render superseded")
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
        for (page_index, priority) in [
            Priority::Background,
            Priority::Interactive,
            Priority::Interactive,
            Priority::Interactive,
        ]
        .into_iter()
        .enumerate()
        {
            sender
                .send(Request::Render {
                    job: RenderRequest {
                        doc_id: "1".into(),
                        page_index: page_index as u32,
                        scale: 1.,
                        view: if page_index == 2 {
                            View::Thumbs
                        } else {
                            View::Main
                        },
                        generation: 1,
                        tile: None,
                    },
                    priority,
                    reply: oneshot::channel().0,
                })
                .unwrap();
        }
        drop(sender);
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
        let job = RenderRequest {
            doc_id: "a".into(),
            view: View::Main,
            generation: 1,
            page_index: 0,
            scale: 1.,
            tile: None,
        };
        let other = RenderRequest {
            doc_id: "b".into(),
            ..job.clone()
        };
        state.register(job.doc_id.clone());
        state.register(other.doc_id.clone());
        state.submit(&job).unwrap();
        state.submit(&other).unwrap();
        state
            .submit(&RenderRequest {
                generation: 2,
                ..job.clone()
            })
            .unwrap();
        assert_eq!(state.check(&job).unwrap_err().code, ErrorCode::Cancelled);
        state.check(&other).unwrap();
        let thumbs = RenderRequest {
            view: View::Thumbs,
            ..job.clone()
        };
        state.submit(&thumbs).unwrap();
        state.check(&thumbs).unwrap();
        state
            .submit(&RenderRequest {
                generation: 9,
                ..thumbs.clone()
            })
            .unwrap();
        state
            .check(&RenderRequest {
                generation: 2,
                ..job
            })
            .unwrap();
        assert_eq!(state.check(&thumbs).unwrap_err().code, ErrorCode::Cancelled);
    }
}
