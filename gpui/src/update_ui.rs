use gpui_kit::{
    Anchor, AnyElement, Bounds, Context, FocusHandle, FontWeight, KeyDownEvent, Role,
    TestSupportExt, Window, base::Popover, div, prelude::*, px, relative, rgb, rgba,
};

use crate::{
    HostPhase, Tau,
    theme::{MONO, Size, Theme, Tone},
    tooltip::Hint,
};

const VERSION: &str = concat!("v", env!("CARGO_PKG_VERSION"));
const LABEL: &str = concat!("Tau version ", env!("CARGO_PKG_VERSION"));

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Phase {
    Idle,
    Checking,
    Downloading(Option<u8>),
    Verifying,
    Current,
    Failed,
    Ready,
}

impl Phase {
    fn copy(self) -> (&'static str, String) {
        match self {
            Self::Checking => (
                "Checking for updates",
                "This should only take a moment.".into(),
            ),
            Self::Downloading(percent) => (
                "Downloading update",
                percent.map_or_else(|| "Downloading…".into(), |p| format!("{p}%")),
            ),
            Self::Verifying => ("Verifying update", "Preparing to install.".into()),
            Self::Idle | Self::Current => (
                if self == Self::Current {
                    "Tau is up to date"
                } else {
                    "Tau Updates"
                },
                concat!("Version ", env!("CARGO_PKG_VERSION"), " is installed.").into(),
            ),
            Self::Failed => (
                "Update failed",
                "Tau couldn’t check for or prepare the update.".into(),
            ),
            Self::Ready => ("Update ready", "Restart Tau to install the update.".into()),
        }
    }

    fn action(self) -> Option<&'static str> {
        match self {
            Self::Idle | Self::Current => Some("Check for Updates"),
            Self::Failed => Some("Retry"),
            Self::Ready => Some("Restart"),
            _ => None,
        }
    }
}

pub(super) struct UpdateUi {
    pub open: bool,
    trigger: FocusHandle,
    panel: FocusHandle,
    #[cfg(not(feature = "app"))]
    probe: Option<Phase>,
}

impl UpdateUi {
    pub fn new(cx: &mut Context<Tau>) -> Self {
        Self {
            open: false,
            trigger: cx.focus_handle(),
            panel: cx.focus_handle(),
            #[cfg(not(feature = "app"))]
            probe: Self::probe(),
        }
    }

    // The synthetic window driver can exercise the real surface without a feed or installer.
    #[cfg(not(feature = "app"))]
    fn probe() -> Option<Phase> {
        if std::env::var("GPUI_KIT_DRIVER").as_deref() != Ok("stdin") {
            return None;
        }
        match std::env::var("TAU_GPUI_UPDATE_PROBE").ok()?.as_str() {
            "idle" => Some(Phase::Idle),
            "checking" => Some(Phase::Checking),
            "download" => Some(Phase::Downloading(Some(42))),
            "verifying" => Some(Phase::Verifying),
            "current" => Some(Phase::Current),
            "failed" => Some(Phase::Failed),
            "ready" => Some(Phase::Ready),
            _ => None,
        }
    }
}
impl Tau {
    #[cfg(not(feature = "app"))]
    fn update_phase(&self) -> Option<Phase> {
        self.update_ui.probe
    }

    pub(super) fn update_available(&self) -> bool {
        self.host_phase == HostPhase::Running
            && self.settings_available()
            && self.picker.is_none()
            && self.menu.is_none()
            && self.viewer.is_none()
    }

    fn run_update_action(&mut self, phase: Phase, window: &mut Window, cx: &mut Context<Self>) {
        // A check button painted before verification completed must never become a restart.
        if !self.update_ui.open || self.update_phase() != Some(phase) || phase.action().is_none() {
            return;
        }
        self.update_ui.panel.focus(window, cx);
        #[cfg(feature = "app")]
        self.update_action(window, cx);
        #[cfg(not(feature = "app"))]
        {
            self.update_ui.open = false;
            cx.notify();
        }
    }

    pub(super) fn update_key(
        &mut self,
        event: &KeyDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        if !self.update_ui.open {
            return false;
        }
        let key = &event.keystroke;
        if key.key == "escape" {
            self.update_ui.open = false;
            self.update_ui.trigger.focus(window, cx);
            cx.notify();
        } else if !self.update_ui.panel.contains_focused(window, cx) {
            self.update_ui.open = false;
            cx.notify();
            return false;
        } else if key.key == "enter" && key.modifiers.secondary(cx) {
            if !event.is_held
                && key.modifiers.number_of_modifiers() == 1
                && let Some(phase) = self.update_phase()
            {
                self.run_update_action(phase, window, cx);
            }
        } else {
            return false;
        }
        window.prevent_default();
        cx.stop_propagation();
        true
    }

    pub(super) fn version_label(
        &self,
        theme: Theme,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let Some(phase) = self.update_phase() else {
            return div()
                .id("app-version")
                .test_support()
                .role(Role::Label)
                .aria_label(VERSION)
                .px(px(6.))
                .line_height(px(22.))
                .font_family(MONO)
                .text_size(px(10.))
                .text_color(rgb(theme.muted))
                .child(VERSION)
                .into_any_element();
        };
        let open = self.update_ui.open;
        let indicator = match phase {
            Phase::Ready => Some(theme.accent),
            Phase::Downloading(_) | Phase::Verifying => Some(theme.muted),
            _ => None,
        };
        let mut trigger = theme
            .button("app-version", LABEL)
            .track_focus(&self.update_ui.trigger)
            .disabled(!self.update_available())
            .h(px(23.))
            .px(px(6.))
            .font_family(MONO)
            .text_size(px(10.))
            .line_height(px(12.5))
            .text_color(rgb(theme.muted))
            .hover(move |s| s.bg(rgba(theme.hover)).text_color(rgb(theme.text)))
            .focus_visible(move |s| s.bg(rgba(theme.hover)).text_color(rgb(theme.text)))
            .when(open, |b| {
                b.bg(rgba(theme.hover)).text_color(rgb(theme.text))
            })
            .child(VERSION)
            .when_some(indicator, |b, color| {
                b.child(
                    div()
                        .id("update-indicator")
                        .absolute()
                        .top(px(2.))
                        .right(px(2.))
                        .size(px(5.))
                        .rounded_full()
                        .bg(rgb(color))
                        .test_support()
                        .role(Role::Status)
                        .aria_label(phase.copy().0),
                )
            });
        if !open {
            trigger = self.hints.attach(
                trigger,
                "app-version",
                self.update_ui.trigger.clone(),
                Hint::new(LABEL),
                window,
                cx,
            );
        }
        let mut popover = Popover::new("update-popover")
            .open(open)
            .track_focus(&self.update_ui.panel)
            .anchor(Anchor::BottomRight)
            .offset(px(5.))
            .boundary(Bounds::new(Default::default(), window.viewport_size()).inset(px(8.)))
            .trigger(trigger)
            .on_open_change(cx.listener(|this, open: &bool, _, cx| {
                this.hints.dismiss();
                this.update_ui.open = *open && this.update_available();
                cx.notify();
            }));
        if open {
            let panel = self.update_panel(phase, theme, window, cx);
            popover = popover.content(move |_, _, _| panel);
        }
        popover.into_any_element()
    }

    fn update_panel(
        &self,
        phase: Phase,
        theme: Theme,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let (title, description) = phase.copy();
        let mut panel = div()
            .id("update-panel")
            .track_focus(&self.update_ui.panel)
            .test_support()
            .role(Role::Group)
            .aria_label("Tau Update")
            .flex()
            .flex_col()
            .gap(px(8.))
            .p(px(8.))
            .w(px(250.).min(window.viewport_size().width - px(18.)))
            .border_1()
            .border_color(theme.border)
            .rounded(px(8.))
            .bg(rgb(theme.raised))
            .shadow(vec![theme.soft_shadow(8., 20.)])
            .child(
                div()
                    .id("update-copy")
                    .test_support()
                    .role(Role::Status)
                    .aria_label(format!("{title}. {description}"))
                    .flex()
                    .flex_col()
                    .gap(px(4.))
                    .child(
                        div()
                            .text_color(rgb(theme.text))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_size(px(11.))
                            .line_height(px(16.))
                            .child(title),
                    )
                    .child(
                        div()
                            .text_color(rgb(theme.muted))
                            .text_size(px(10.))
                            .line_height(px(14.5))
                            .child(description),
                    ),
            );
        if matches!(phase, Phase::Downloading(_) | Phase::Verifying) {
            let (width, label) = match phase {
                Phase::Downloading(Some(p)) => (p as f32 / 100., format!("Download {p}% complete")),
                Phase::Verifying => (1., title.to_owned()),
                _ => (0.35, title.to_owned()),
            };
            panel = panel.child(
                div()
                    .id("update-progress")
                    .test_support()
                    .role(Role::ProgressIndicator)
                    .aria_label(label)
                    .w_full()
                    .h(px(3.))
                    .rounded(px(2.))
                    .overflow_hidden()
                    .bg(theme.border)
                    .child(div().h_full().w(relative(width)).bg(rgb(theme.muted))),
            );
        } else if let Some(label) = phase
            .action()
            .or((phase == Phase::Checking).then_some("Checking…"))
        {
            let action = theme.action(
                "app-update",
                label,
                Tone::Primary,
                Size::Sm,
                phase == Phase::Checking,
            );
            let action = self.hints.button(
                action,
                "app-update",
                Hint::new(label).shortcut("⌘↩", "Ctrl+Enter"),
                window,
                cx,
            );
            panel = panel.child(
                div()
                    .flex()
                    .justify_end()
                    .child(action.on_click(cx.listener(move |this, _, window, cx| {
                        this.run_update_action(phase, window, cx);
                    }))),
            );
        }
        panel.into_any_element()
    }
}
