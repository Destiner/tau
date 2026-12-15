use gpui_kit::{
    AnyElement, Context, CursorStyle, FocusHandle, KeyDownEvent, MouseButton, MouseDownEvent, Role,
    ScrollHandle, TestSupportExt, Window, WindowControlArea, base::Button, div, prelude::*, px,
    rgb, rgba,
};

use crate::{
    Tau,
    bridge::{Action, ArchivedSession, Session},
    menu::row_menu,
    theme::{ARCHIVE, PLUS, Theme},
    tooltip::Hint,
};

// The same filled Phosphor paths used by Vue's UiIcon, not font glyphs.
const CHEVRON_DOWN: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256"><path d="M213.66,101.66l-80,80a8,8,0,0,1-11.32,0l-80-80A8,8,0,0,1,53.66,90.34L128,164.69l74.34-74.35a8,8,0,0,1,11.32,11.32Z"/></svg>"#;
const CHEVRON_RIGHT: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256"><path d="M181.66,133.66l-80,80a8,8,0,0,1-11.32-11.32L164.69,128,90.34,53.66a8,8,0,0,1,11.32-11.32l80,80A8,8,0,0,1,181.66,133.66Z"/></svg>"#;

const ARCHIVE_BATCH: usize = 50;
const DEFAULT_WIDTH: f32 = 260.;
const MIN_WIDTH: f32 = 200.;
const MAX_WIDTH: f32 = 480.;

pub struct SidebarUi {
    pub width: f32,
    resizing: bool,
    resize_focus: FocusHandle,
    pub current: std::cell::RefCell<Option<FocusHandle>>,
}

impl SidebarUi {
    pub fn new(cx: &mut Context<Tau>) -> Self {
        Self {
            width: DEFAULT_WIDTH,
            resizing: false,
            resize_focus: cx.focus_handle(),
            current: Default::default(),
        }
    }

    pub fn stop_resize(&mut self) {
        self.resizing = false;
    }
}

fn clamp_width(width: f32) -> f32 {
    if width.is_finite() {
        width.round().clamp(MIN_WIDTH, MAX_WIDTH)
    } else {
        DEFAULT_WIDTH
    }
}

fn resize_key(width: f32, key: &str, shift: bool) -> Option<f32> {
    let step = if shift { 40. } else { 10. };
    Some(clamp_width(match key {
        "left" => width - step,
        "right" => width + step,
        "home" => MIN_WIDTH,
        "end" => MAX_WIDTH,
        _ => return None,
    }))
}

fn project_indicator<'a>(collapsed: bool, indicators: impl Iterator<Item = &'a str>) -> &'a str {
    if !collapsed {
        return "";
    }
    let indicators: Vec<_> = indicators.collect();
    ["new", "working", "draft"]
        .into_iter()
        .find(|indicator| indicators.contains(indicator))
        .unwrap_or("")
}

fn indicator_style(indicator: &str, theme: Theme) -> Option<(&'static str, gpui_kit::Rgba)> {
    match indicator {
        "working" => Some(("Working", rgb(theme.muted))),
        "draft" => Some(("Draft", rgb(theme.muted).opacity(0.3))),
        "new" => Some(("Unread", rgb(theme.accent))),
        _ => None,
    }
}

fn archive_take(remaining: &mut usize, count: usize) -> usize {
    let shown = (*remaining).min(count);
    *remaining -= shown;
    shown
}

enum Entry<'a> {
    Active(&'a str, &'a Session),
    Archived(&'a ArchivedSession),
}

impl Tau {
    pub fn new_session_key(
        &mut self,
        event: &KeyDownEvent,
        project: Option<String>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let key = &event.keystroke;
        if key.key != "n"
            || !key.modifiers.secondary(cx)
            || key.modifiers.number_of_modifiers() != 1
            || event.is_held
            || self.picker.is_some()
            || self.projects_open()
            || self.feedback_modal_open()
            || self.quit_open()
            || self.composing(cx)
            || self.view.projects_disabled
        {
            return;
        }
        let project = project.unwrap_or_else(|| self.view.project.clone());
        if project.is_empty() {
            return;
        }
        cx.stop_propagation();
        window.prevent_default();
        self.dispatch(Action::New { project }, cx);
        self.focus_editor(window, cx);
    }

    pub fn sidebar_resize_overlay(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        self.sidebar_ui.resizing.then(|| {
            // Capture the entire content area until release, including outside the sidebar.
            div()
                .id("sidebar-resize-drag")
                .test_support()
                .absolute()
                .inset_0()
                .cursor(CursorStyle::ResizeLeftRight)
                .on_mouse_move(
                    cx.listener(|this, event: &gpui_kit::MouseMoveEvent, _, cx| {
                        cx.stop_propagation();
                        if event.pressed_button != Some(MouseButton::Left) {
                            this.sidebar_ui.stop_resize();
                        } else {
                            this.sidebar_ui.width = clamp_width(f32::from(event.position.x));
                        }
                        cx.notify();
                    }),
                )
                .on_mouse_up(
                    MouseButton::Left,
                    cx.listener(|this, event: &gpui_kit::MouseUpEvent, _, cx| {
                        this.sidebar_ui.width = clamp_width(f32::from(event.position.x));
                        this.sidebar_ui.stop_resize();
                        cx.stop_propagation();
                        cx.notify();
                    }),
                )
                .on_mouse_up_out(
                    MouseButton::Left,
                    cx.listener(|this, _, _, cx| {
                        this.sidebar_ui.stop_resize();
                        cx.notify();
                    }),
                )
                .into_any_element()
        })
    }

    fn sidebar_resize_handle(
        &self,
        theme: Theme,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let button = Button::new("sidebar-resize")
            .role(Role::Splitter)
            .accessibility_label("Resize Sidebar")
            .aria_orientation(gpui_kit::Orientation::Vertical)
            .aria_min_numeric_value(MIN_WIDTH.into())
            .aria_max_numeric_value(MAX_WIDTH.into())
            .aria_numeric_value(self.sidebar_ui.width.into())
            .absolute()
            .top_0()
            .bottom_0()
            .right(px(-4.))
            .w(px(9.))
            .cursor(CursorStyle::ResizeLeftRight)
            .hover(|s| s.bg(rgb(theme.muted).opacity(0.12)))
            .focus_visible(move |s| s.bg(rgb(theme.muted).opacity(0.12)))
            .on_key_down(cx.listener(|this, event: &KeyDownEvent, window, cx| {
                if let Some(width) = resize_key(
                    this.sidebar_ui.width,
                    &event.keystroke.key,
                    event.keystroke.modifiers.shift,
                ) {
                    this.sidebar_ui.width = width;
                    cx.stop_propagation();
                    window.prevent_default();
                    cx.notify();
                }
            }))
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|this, event: &MouseDownEvent, window, cx| {
                    this.hints.dismiss();
                    this.sidebar_ui.resize_focus.focus(window, cx);
                    this.sidebar_ui.width = if event.click_count == 2 {
                        DEFAULT_WIDTH
                    } else {
                        clamp_width(f32::from(event.position.x))
                    };
                    this.sidebar_ui.resizing = event.click_count != 2;
                    window.prevent_default();
                    cx.stop_propagation();
                    cx.notify();
                }),
            );
        self.hints.attach(
            button,
            "sidebar-resize",
            self.sidebar_ui.resize_focus.clone(),
            Hint::new("Resize Sidebar"),
            window,
            cx,
        )
    }

    pub fn current_read_action(&self) -> Option<Action> {
        let project = self
            .view
            .projects
            .iter()
            .find(|p| p.id == self.view.project)?;
        let session = project.sessions.iter().find(|s| s.row.selected)?;
        Some(Action::SetUnread {
            project: project.id.clone(),
            session: session.row.id.clone(),
            unread: !session.unread,
        })
    }

    pub fn session_key(
        &mut self,
        event: &KeyDownEvent,
        row: Option<(Option<&Action>, Option<&Action>)>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let key = &event.keystroke;
        if !matches!(key.key.as_str(), "a" | "u")
            || self.composing(cx)
            || self.feedback_modal_open()
            || self.quit_open()
            || !key.modifiers.secondary(cx)
            || !key.modifiers.shift
            || key.modifiers.number_of_modifiers() != 2
            || event.is_held
            || self.picker.is_some()
            || self.view.prompt.is_some()
            || self.projects_open()
            || self.view.projects_disabled
        {
            return;
        }
        cx.stop_propagation();
        window.prevent_default();
        if key.key == "u" {
            let action = match row {
                Some((_, read)) => read.cloned(),
                None => self.current_read_action(),
            };
            if let Some(action) = action {
                self.dispatch(action, cx);
            }
        } else {
            let action = match row {
                Some((archive, _)) => archive.cloned(),
                None => self.archive_current_action(),
            };
            let Some(action) = action else { return };
            self.dispatch(action, cx);
            self.focus_editor(window, cx);
        }
    }

    fn session_row(
        &self,
        entry: Entry<'_>,
        theme: Theme,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let read_action = match &entry {
            Entry::Active(project, session) => Some(Action::SetUnread {
                project: (*project).to_owned(),
                session: session.row.id.clone(),
                unread: !session.unread,
            }),
            Entry::Archived(_) => None,
        };
        let (project, row, can_archive, indicator, meta) = match entry {
            Entry::Active(project, session) => (
                project,
                &session.row,
                session.can_archive,
                session.indicator.as_str(),
                None,
            ),
            Entry::Archived(session) => (
                session.project.as_str(),
                &session.row,
                true,
                "",
                Some(&session.meta),
            ),
        };
        let archived = meta.is_some();
        let id = format!("session-{project}-{}", row.id);
        let handles = window.use_keyed_state(id.clone(), cx, |_, cx| {
            (cx.focus_handle(), cx.focus_handle())
        });
        let (open, archive) = handles.read(cx).clone();
        if row.selected {
            self.sidebar_ui.current.replace(Some(open.clone()));
        }
        let focused = open.is_focused(window) || archive.is_focused(window);
        let project = project.to_owned();
        let shortcut_project = project.clone();
        let menu_project = project.clone();
        let session = row.id.clone();
        let menu_session = session.clone();
        let (select, action, verb) = if archived {
            (
                Action::SelectArchived {
                    project: project.clone(),
                    session: session.clone(),
                },
                Action::Unarchive { project, session },
                "Unarchive",
            )
        } else {
            (
                Action::Select {
                    project: project.clone(),
                    session: session.clone(),
                },
                Action::Archive { project, session },
                "Archive",
            )
        };
        let indicator = indicator_style(indicator, theme);
        let time = div()
            .flex_shrink_0()
            .ml(px(7.))
            .when(archived, |d| d.self_end().mb(px(4.)))
            .when(!archived, |d| d.mt(px(2.)))
            .text_size(px(10.))
            .line_height(px(12.))
            .text_color(rgb(theme.faint))
            .when(can_archive, |d| {
                d.when(focused, |d| d.opacity(0.))
                    .group_hover("session-row", |s| s.opacity(0.))
            })
            .child(row.age.clone());
        let height = if archived { 38. } else { 29. };
        let select_button = Button::new("open")
            .accessibility_label(if archived {
                format!("Open {}", row.title)
            } else {
                row.title.clone()
            })
            .disabled(self.view.projects_disabled)
            .when(self.view.projects_disabled, |b| b.opacity(0.45))
            .w_full()
            .h_full()
            .rounded(px(7.))
            .focus_visible(move |s| s.shadow(vec![theme.focus_ring()]))
            .px(px(7.))
            .text_size(theme.session_size)
            .line_height(px(15.))
            .when(!archived, |b| {
                b.child(div().w(px(13.)).mt(px(2.)).flex_shrink_0().when_some(
                    indicator,
                    |d, (label, color)| {
                        d.child(
                            div()
                                .id("indicator")
                                .role(Role::Image)
                                .aria_label(label)
                                .size(px(6.))
                                .rounded_full()
                                .bg(color),
                        )
                    },
                ))
            })
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .child(div().truncate().child(row.title.clone()))
                    .when_some(meta, |d, text| {
                        d.child(
                            div()
                                .truncate()
                                .mt(px(2.))
                                .text_color(rgb(theme.muted))
                                .text_size(px(10.))
                                .line_height(px(12.))
                                .child(text.clone()),
                        )
                    }),
            )
            .child(time)
            .on_click(cx.listener(move |this, _, window, cx| {
                this.dispatch(select.clone(), cx);
                this.focus_editor(window, cx);
            }));
        let select_button = self.hints.attach(
            select_button,
            &id,
            open.clone(),
            Hint::session(&row.status, &row.title, &row.elapsed),
            window,
            cx,
        );
        let shortcut_action = action.clone();
        div()
            .when(!archived, |d| {
                row_menu(d, open.clone(), menu_project, Some(menu_session), cx)
            })
            .id(id.clone())
            .test_support()
            .relative()
            .on_key_down(cx.listener(move |this, event, window, cx| {
                this.session_key(
                    event,
                    Some((
                        can_archive.then_some(&shortcut_action),
                        read_action.as_ref(),
                    )),
                    window,
                    cx,
                );
                this.new_session_key(event, Some(shortcut_project.clone()), window, cx);
            }))
            .group("session-row")
            .w_full()
            .h(px(height))
            .rounded(px(7.))
            .when(row.selected, |d| d.bg(rgba(theme.selected)))
            .when(!row.selected, |d| d.hover(move |s| s.bg(rgba(theme.hover))))
            .child(select_button)
            .when(can_archive, |d| {
                d.child(
                    Button::new("archive")
                        .accessibility_label(format!("{verb} {}", row.title))
                        .disabled(self.view.projects_disabled)
                        .absolute()
                        .top(px((height - 24.) / 2.))
                        .right(px(if archived { 2. } else { 0. }))
                        .size(px(24.))
                        .rounded(px(4.))
                        .opacity(if self.view.projects_disabled {
                            1.
                        } else if focused {
                            0.65
                        } else {
                            0.
                        })
                        .group_hover("session-row", |s| s.opacity(0.65))
                        .hover(|s| s.opacity(1.))
                        .focus_visible(move |s| s.opacity(1.).shadow(vec![theme.focus_ring()]))
                        .map(|button| {
                            self.hints.attach(
                                button,
                                &format!("archive-{id}"),
                                archive.clone(),
                                Hint::new(format!("{verb} Session"))
                                    .shortcut("⌘⇧A", "Ctrl+Shift+A"),
                                window,
                                cx,
                            )
                        })
                        .child(theme.control_icon(ARCHIVE, 12., theme.muted).when(
                            self.view.projects_disabled,
                            |icon| {
                                // Button suppresses group-hover styles while disabled.
                                icon.opacity(if focused { 0.65 } else { 0. })
                                    .group_hover("session-row", |s| s.opacity(0.65))
                            },
                        ))
                        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                        .on_click(cx.listener(move |this, _, window, cx| {
                            cx.stop_propagation();
                            this.dispatch(action.clone(), cx);
                            this.focus_editor(window, cx);
                        })),
                )
            })
    }

    pub fn sidebar(
        &self,
        theme: Theme,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        self.sidebar_ui.current.replace(None);
        let archived = self.view.archived.is_some();
        let archive_budget = window.use_keyed_state("archive-budget", cx, |_, _| ARCHIVE_BATCH);
        let archive_scroll =
            window.use_keyed_state("archive-scroll", cx, |_, _| ScrollHandle::new());
        let mut list = div()
            .id(if archived { "archived" } else { "projects" })
            .flex_1()
            .min_h_0()
            .overflow_y_scroll()
            .p(px(6.))
            .on_hover(cx.listener(|this, hold, _, cx| {
                this.dispatch(Action::HoldSessions { hold: *hold }, cx);
            }));
        if let Some(groups) = &self.view.archived {
            let scroll = archive_scroll.read(cx).clone();
            let budget = archive_budget.clone();
            list = list.track_scroll(&scroll).on_scroll(move |_, _, cx| {
                if scroll.max_offset().y + scroll.offset().y <= px(200.) {
                    budget.update(cx, |value, cx| {
                        *value = value.saturating_add(ARCHIVE_BATCH);
                        cx.notify();
                    });
                }
            });
            let mut remaining = *archive_budget.read(cx);
            let mut has_more = false;
            if groups.is_empty() {
                list = list.child(
                    div()
                        .p(px(5.))
                        .text_size(px(10.))
                        .text_color(rgb(theme.faint))
                        .child("No archived sessions"),
                );
            }
            for group in groups {
                let id = format!("archive-group-{}", group.label);
                let closed = window.use_keyed_state(id.clone(), cx, |_, _| false);
                let expanded = !*closed.read(cx);
                if expanded && remaining == 0 {
                    has_more = true;
                    break;
                }
                list = list.child(
                    theme
                        .button(id.clone(), group.label.clone())
                        .map(|b| {
                            self.hints.button(
                                b,
                                &id,
                                Hint::new(format!(
                                    "{} {}",
                                    if expanded { "Collapse" } else { "Expand" },
                                    group.label
                                )),
                                window,
                                cx,
                            )
                        })
                        .aria_expanded(expanded)
                        .w_full()
                        .justify_start()
                        .h(px(22.))
                        .mt(px(6.))
                        .px(px(5.))
                        .gap(px(4.))
                        .text_color(rgb(theme.muted))
                        .text_size(px(10.))
                        .child(group.label.clone())
                        .child(theme.control_icon(
                            if expanded {
                                CHEVRON_DOWN
                            } else {
                                CHEVRON_RIGHT
                            },
                            10.,
                            theme.muted,
                        ))
                        .on_click(move |_, _, cx| {
                            closed.update(cx, |v, cx| {
                                *v = !*v;
                                cx.notify();
                            })
                        }),
                );
                if expanded {
                    let shown = archive_take(&mut remaining, group.items.len());
                    for session in group.items.iter().take(shown) {
                        list = list.child(self.session_row(
                            Entry::Archived(session),
                            theme,
                            window,
                            cx,
                        ));
                    }
                    if shown < group.items.len() {
                        has_more = true;
                        break;
                    }
                }
            }
            if has_more {
                list = list.child(
                    theme
                        .button("archive-more", "Show More Archived Sessions")
                        .map(|b| {
                            self.hints.button(
                                b,
                                "archive-more",
                                Hint::new("Show More Archived Sessions"),
                                window,
                                cx,
                            )
                        })
                        .w_full()
                        .h(px(28.))
                        .text_size(px(11.))
                        .text_color(rgb(theme.muted))
                        .child("Show More")
                        .on_click(move |_, _, cx| {
                            archive_budget.update(cx, |value, cx| {
                                *value = value.saturating_add(ARCHIVE_BATCH);
                                cx.notify();
                            })
                        }),
                );
            }
        } else {
            for project in &self.view.projects {
                let id = project.id.clone();
                let toggle = if project.collapsed {
                    "Expand"
                } else {
                    "Collapse"
                };
                let handles =
                    window.use_keyed_state(format!("project-controls-{id}"), cx, |_, cx| {
                        (cx.focus_handle(), cx.focus_handle(), cx.focus_handle())
                    });
                let (select_focus, toggle_focus, new_focus) = handles.read(cx).clone();
                if id == self.view.project {
                    self.sidebar_ui.current.replace(Some(select_focus.clone()));
                }
                let focused = select_focus.is_focused(window)
                    || toggle_focus.is_focused(window)
                    || new_focus.is_focused(window);
                let status = indicator_style(
                    project_indicator(
                        project.collapsed,
                        project
                            .sessions
                            .iter()
                            .map(|session| session.indicator.as_str()),
                    ),
                    theme,
                );
                let toggle_id = id.clone();
                let new_id = id.clone();
                let shortcut_project = id.clone();
                let menu_project = id.clone();
                let mut group = div().child(
                    row_menu(div(), select_focus.clone(), menu_project, None, cx)
                        .id(format!("project-row-{id}"))
                        .test_support()
                        .on_key_down(cx.listener(move |this, event, window, cx| {
                            this.new_session_key(event, Some(shortcut_project.clone()), window, cx);
                        }))
                        .group("project-row")
                        .flex()
                        .items_center()
                        .h(px(30.))
                        .w_full()
                        .pr(px(2.))
                        .rounded(px(7.))
                        .when(!self.view.projects_disabled, |d| {
                            d.hover(move |s| s.bg(rgba(theme.hover)))
                        })
                        .when(!project.collapsed, |d| d.mb(px(1.)))
                        .child(
                            Button::new(format!("project-{id}"))
                                .accessibility_label(project.name.clone())
                                .rounded(px(4.))
                                .focus_visible(move |s| s.shadow(vec![theme.focus_ring()]))
                                .disabled(self.view.projects_disabled)
                                .when(self.view.projects_disabled, |b| b.opacity(0.45))
                                .aria_expanded(!project.collapsed)
                                .map(|b| {
                                    self.hints.attach(
                                        b,
                                        &format!("project-{id}"),
                                        select_focus,
                                        Hint::location(&project.location),
                                        window,
                                        cx,
                                    )
                                })
                                .flex_1()
                                .min_w_0()
                                .justify_start()
                                .h(px(30.))
                                .text_size(px(13.))
                                .line_height(px(16.))
                                .px(px(5.))
                                .text_color(rgb(if id == self.view.project {
                                    theme.text
                                } else {
                                    theme.muted
                                }))
                                .when_some(status, |b, (label, color)| {
                                    b.child(
                                        div()
                                            .id("project-status")
                                            .role(Role::Image)
                                            .aria_label(label)
                                            .size(px(6.))
                                            .mr(px(7.))
                                            .mt(px(1.))
                                            .flex_shrink_0()
                                            .rounded_full()
                                            .bg(color),
                                    )
                                })
                                .child(div().min_w_0().truncate().child(project.name.clone()))
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    this.dispatch(
                                        Action::Toggle {
                                            project: id.clone(),
                                        },
                                        cx,
                                    )
                                })),
                        )
                        .child(
                            Button::new(format!("toggle-project-{}", project.id))
                                .accessibility_label(format!("{toggle} {}", project.name))
                                .rounded(px(4.))
                                .flex_shrink_0()
                                .disabled(self.view.projects_disabled)
                                .aria_expanded(!project.collapsed)
                                .w(px(22.))
                                .h(px(24.))
                                .mr(px(2.))
                                .text_color(rgb(theme.muted))
                                .opacity(if self.view.projects_disabled {
                                    1.
                                } else if focused {
                                    0.65
                                } else {
                                    0.
                                })
                                .group_hover("project-row", |s| s.opacity(0.65))
                                .hover(|s| s.opacity(1.))
                                .focus_visible(move |s| {
                                    s.opacity(1.).shadow(vec![theme.focus_ring()])
                                })
                                .map(|b| {
                                    self.hints.attach(
                                        b,
                                        &format!("toggle-project-{}", project.id),
                                        toggle_focus,
                                        Hint::new(format!("{toggle} {}", project.name)),
                                        window,
                                        cx,
                                    )
                                })
                                .child(
                                    theme
                                        .control_icon(
                                            if project.collapsed {
                                                CHEVRON_RIGHT
                                            } else {
                                                CHEVRON_DOWN
                                            },
                                            11.,
                                            theme.muted,
                                        )
                                        .relative()
                                        .top(px(1.))
                                        .when(self.view.projects_disabled, |icon| {
                                            icon.opacity(if focused { 0.45 } else { 0. })
                                                .group_hover("project-row", |s| s.opacity(0.45))
                                        }),
                                )
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    this.dispatch(
                                        Action::Toggle {
                                            project: toggle_id.clone(),
                                        },
                                        cx,
                                    );
                                })),
                        )
                        .child(
                            Button::new(format!("new-project-{}", project.id))
                                .accessibility_label(format!("New Session in {}", project.name))
                                .rounded(px(4.))
                                .flex_shrink_0()
                                .disabled(self.view.projects_disabled)
                                .w(px(22.))
                                .h(px(24.))
                                .opacity(if self.view.projects_disabled {
                                    1.
                                } else if focused {
                                    0.65
                                } else {
                                    0.
                                })
                                .group_hover("project-row", |s| s.opacity(0.65))
                                .hover(|s| s.opacity(1.))
                                .focus_visible(move |s| {
                                    s.opacity(1.).shadow(vec![theme.focus_ring()])
                                })
                                .map(|b| {
                                    self.hints.attach(
                                        b,
                                        &format!("new-project-{}", project.id),
                                        new_focus,
                                        Hint::new("New Session"),
                                        window,
                                        cx,
                                    )
                                })
                                .child(
                                    theme
                                        .control_icon(PLUS, 12., theme.muted)
                                        .relative()
                                        .left(px(-2.))
                                        .when(self.view.projects_disabled, |icon| {
                                            icon.opacity(if focused { 0.45 } else { 0. })
                                                .group_hover("project-row", |s| s.opacity(0.45))
                                        }),
                                )
                                .on_click(cx.listener(move |this, _, window, cx| {
                                    this.dispatch(
                                        Action::New {
                                            project: new_id.clone(),
                                        },
                                        cx,
                                    );
                                    this.focus_editor(window, cx);
                                })),
                        ),
                );
                if !project.collapsed {
                    group = group.pb(px(5.));
                    for session in &project.sessions {
                        group = group.child(self.session_row(
                            Entry::Active(&project.id, session),
                            theme,
                            window,
                            cx,
                        ));
                    }
                    if project.sessions.is_empty() {
                        group = group.child(
                            div()
                                .h(px(29.))
                                .px(px(5.))
                                .line_height(px(29.))
                                .text_size(px(11.))
                                .text_color(rgb(theme.faint))
                                .child("No active sessions"),
                        );
                    }
                }
                list = list.child(group);
            }
        }
        let label = if archived {
            "Show Sessions"
        } else {
            "Show Archived Sessions"
        };
        div()
            .relative()
            .w(px(self.sidebar_ui.width))
            .h_full()
            .flex_shrink_0()
            .flex()
            .flex_col()
            .bg(rgb(theme.panel))
            .border_r_1()
            .border_color(theme.border)
            .child(
                div()
                    .h(px(30.))
                    .window_control_area(WindowControlArea::Drag),
            )
            .child(list)
            .child(self.sidebar_resize_handle(theme, window, cx))
            .child(
                div().p(px(6.)).flex_shrink_0().child(
                    theme
                        .header_action("show-archive", label, ARCHIVE)
                        .when(archived, |b| b.bg(rgba(theme.selected)).opacity(1.))
                        .map(|b| {
                            self.hints.button(
                                b,
                                "show-archive",
                                Hint::new(label).shortcut("⌘⇧H", "Ctrl+Shift+H"),
                                window,
                                cx,
                            )
                        })
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.dispatch(Action::ShowArchive { show: !archived }, cx)
                        })),
                ),
            )
    }
}

#[cfg(test)]
mod tests {
    use super::{archive_take, clamp_width, project_indicator, resize_key};

    #[test]
    fn sidebar_resize_matches_vue_limits_and_keyboard_steps() {
        assert_eq!(clamp_width(0.), 200.);
        assert_eq!(clamp_width(900.), 480.);
        assert_eq!(clamp_width(260.6), 261.);
        assert_eq!(clamp_width(f32::NAN), 260.);
        assert_eq!(resize_key(260., "left", false), Some(250.));
        assert_eq!(resize_key(260., "right", true), Some(300.));
        assert_eq!(resize_key(260., "home", false), Some(200.));
        assert_eq!(resize_key(260., "end", false), Some(480.));
        assert_eq!(resize_key(200., "left", true), Some(200.));
        assert_eq!(resize_key(480., "right", true), Some(480.));
        assert_eq!(resize_key(260., "enter", false), None);
    }

    #[test]
    fn collapsed_project_uses_vue_status_priority() {
        assert_eq!(project_indicator(false, ["new"].into_iter()), "");
        assert_eq!(
            project_indicator(true, ["draft", "working", "new"].into_iter()),
            "new"
        );
        assert_eq!(
            project_indicator(true, ["draft", "working"].into_iter()),
            "working"
        );
        assert_eq!(project_indicator(true, ["draft"].into_iter()), "draft");
        assert_eq!(project_indicator(true, [""].into_iter()), "");
    }

    #[test]
    fn archive_budget_is_shared_across_expanded_groups() {
        let mut remaining = 50;
        assert_eq!(archive_take(&mut remaining, 23), 23);
        assert_eq!(archive_take(&mut remaining, 1000), 27);
        assert_eq!(archive_take(&mut remaining, 10), 0);
        assert_eq!(remaining, 0);
    }
}
