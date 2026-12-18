mod package;

use std::{path::PathBuf, time::Duration};

use gpui_kit::{AnyElement, Context, Window, prelude::*};

use crate::{
    HostPhase, Tau,
    theme::{Size, Theme, Tone},
    tooltip::Hint,
};

#[derive(Default)]
enum Status {
    #[default]
    Idle,
    Checking {
        manual: bool,
    },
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
        self.app.is_some() && matches!(self.status, Status::Idle | Status::Current)
    }

    pub fn menu(&self) -> Option<(&'static str, bool)> {
        self.app.as_ref()?;
        Some(match self.status {
            Status::Ready(_) => ("Restart to Update…", !self.restart),
            Status::Checking { .. } => ("Checking for Updates…", false),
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
    pub fn start_updates(&mut self, cx: &mut Context<Self>) {
        self.updates.app = package::installed();
        if self.updates.app.is_none() {
            return;
        }
        cx.spawn(async move |this, cx| {
            loop {
                if this
                    .update(cx, |this, cx| this.check_updates(false, cx))
                    .is_err()
                {
                    break;
                }
                cx.background_executor()
                    .timer(Duration::from_secs(6 * 3600))
                    .await;
            }
        })
        .detach();
    }

    pub(super) fn check_updates(&mut self, manual: bool, cx: &mut Context<Self>) {
        let Some(app) = self.updates.app.clone() else {
            return;
        };
        if matches!(
            self.updates.status,
            Status::Checking { .. } | Status::Ready(_)
        ) || self.host_phase == HostPhase::Quitting
        {
            return;
        }
        self.updates.status = Status::Checking { manual };
        cx.notify();
        let job = cx.background_spawn(async move { package::check(app) });
        cx.spawn(async move |this, cx| {
            let result = job.await;
            let _ = this.update(cx, |this, cx| {
                this.updates.status = match result {
                    Ok(Some(ready)) => Status::Ready(Box::new(ready)),
                    Ok(None) if manual => Status::Current,
                    Err(_) if manual => Status::Failed,
                    _ => Status::Idle,
                };
                cx.notify();
            });
            if manual {
                cx.background_executor().timer(Duration::from_secs(5)).await;
                let _ = this.update(cx, |this, cx| {
                    if matches!(this.updates.status, Status::Current) {
                        this.updates.status = Status::Idle;
                        cx.notify();
                    }
                });
            }
        })
        .detach();
    }

    pub fn update_action(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.host_phase != HostPhase::Running
            || self.quit_open()
            || self.feedback_modal_open()
            || self.feature_modal()
        {
            return;
        }
        if matches!(self.updates.status, Status::Ready(_)) {
            self.updates.restart = true;
            self.request_quit(window, cx);
        } else {
            self.check_updates(true, cx);
        }
    }

    pub fn update_button(
        &self,
        theme: Theme,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let (label, hint, active) = match &self.updates.status {
            Status::Ready(ready) => (
                "Restart to update",
                format!("Restart to install Tau {}", ready.version),
                true,
            ),
            Status::Checking { manual: true } => (
                "Checking for updates…",
                "Checking for updates…".into(),
                false,
            ),
            Status::Current => ("Tau is up to date", "Tau is up to date".into(), false),
            Status::Failed => (
                "Retry update",
                "Could not check, download or verify the update. Try again.".into(),
                true,
            ),
            _ => return None,
        };
        let button = theme.action(
            "app-update",
            label,
            Tone::Secondary,
            Size::Sm,
            !active || self.quit_open(),
        );
        Some(
            self.hints
                .button(button, "app-update", Hint::new(hint), window, cx)
                .on_click(cx.listener(|this, _, window, cx| this.update_action(window, cx)))
                .into_any_element(),
        )
    }
}
