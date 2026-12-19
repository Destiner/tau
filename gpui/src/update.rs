mod package;

use std::{path::PathBuf, time::Duration};

use gpui_kit::{Context, Window, prelude::*};

use crate::{HostPhase, Tau, update_ui::Phase};
use package::Progress;

#[derive(Default)]
enum Status {
    #[default]
    Idle,
    Checking,
    Progress(Progress),
    Current,
    Failed,
    Ready(Box<package::Ready>),
}

#[derive(Default)]
pub struct Updates {
    app: Option<PathBuf>,
    status: Status,
    pub restart: bool,
    pub install_failed: bool,
}

impl Updates {
    pub fn can_check(&self) -> bool {
        self.app.is_some() && matches!(self.status, Status::Idle | Status::Current | Status::Failed)
    }

    pub fn menu(&self) -> Option<(&'static str, bool)> {
        self.app.as_ref()?;
        Some(match self.status {
            Status::Ready(_) => ("Restart to Update…", !self.restart),
            Status::Checking => ("Checking for Updates…", false),
            Status::Progress(Progress::Downloading(_)) => ("Downloading Update…", false),
            Status::Progress(Progress::Verifying) => ("Verifying Update…", false),
            _ => ("Check for Updates…", true),
        })
    }

    pub fn take_restart(&mut self, quit: bool) -> Option<Box<package::Ready>> {
        if std::mem::take(&mut self.restart)
            && quit
            && let Status::Ready(ready) = std::mem::take(&mut self.status)
        {
            return Some(ready);
        }
        None
    }
}

impl Tau {
    pub(super) fn update_phase(&self) -> Option<Phase> {
        self.updates.app.as_ref()?;
        Some(match self.updates.status {
            Status::Checking => Phase::Checking,
            Status::Progress(Progress::Downloading(percent)) => Phase::Downloading(percent),
            Status::Progress(Progress::Verifying) => Phase::Verifying,
            Status::Current => Phase::Current,
            Status::Idle => Phase::Idle,
            Status::Failed => Phase::Failed,
            Status::Ready(_) => Phase::Ready,
        })
    }

    pub fn start_updates(&mut self, cx: &mut Context<Self>) {
        self.updates.app = package::installed();
        if self.updates.app.is_none() {
            return;
        }
        self.check_updates(cx);
        cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor()
                    .timer(Duration::from_secs(6 * 3600))
                    .await;
                if this.update(cx, |this, cx| this.check_updates(cx)).is_err() {
                    break;
                }
            }
        })
        .detach();
    }

    fn check_updates(&mut self, cx: &mut Context<Self>) {
        let Some(app) = self.updates.app.clone() else {
            return;
        };
        if !self.updates.can_check() || self.host_phase == HostPhase::Quitting {
            return;
        }
        self.updates.status = Status::Checking;
        cx.notify();
        // Only the latest progress sample matters. Drain it before publishing the result.
        let (tx, rx) = async_channel::bounded(1);
        let job = cx.background_spawn(async move {
            package::check(app, |event| {
                let _ = tx.force_send(event);
            })
        });
        cx.spawn(async move |this, cx| {
            while let Ok(event) = rx.recv().await {
                let _ = this.update(cx, |this, cx| {
                    let first = !matches!(this.updates.status, Status::Progress(_));
                    this.updates.status = Status::Progress(event);
                    if this.update_ui.open || first || event == Progress::Verifying {
                        cx.notify();
                    }
                });
            }
            let result = job.await;
            let _ = this.update(cx, |this, cx| {
                this.updates.status = match result {
                    Ok(Some(ready)) => Status::Ready(Box::new(ready)),
                    Ok(None) => Status::Current,
                    Err(_) => Status::Failed,
                };
                cx.notify();
            });
        })
        .detach();
    }

    pub fn update_action(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.update_available() {
            return;
        }
        self.hints.dismiss();
        if matches!(self.updates.status, Status::Ready(_)) {
            self.update_ui.open = false;
            self.updates.restart = true;
            self.request_quit(window, cx);
        } else {
            self.update_ui.open = true;
            self.check_updates(cx);
        }
    }
}
