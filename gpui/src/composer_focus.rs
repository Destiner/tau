use crate::bridge::View;

fn ready(view: &View, pending_navigation: u64) -> bool {
    view.can_draft
        && !view.loading
        && !view.feedback_state.recovering()
        && view.prompt.is_none()
        && view.ack >= pending_navigation
}

pub fn became_ready(
    previous: &View,
    next: &View,
    pending_navigation: u64,
    root_focused: bool,
) -> bool {
    // Only hand off idle root focus once; another control owns deliberate focus.
    root_focused && !ready(previous, pending_navigation) && ready(next, pending_navigation)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn draftable() -> View {
        View {
            can_draft: true,
            owner: "session".into(),
            ack: 4,
            ..View::default()
        }
    }

    #[test]
    fn initialization_finishes_after_owner_and_loading_settle() {
        let initializing = View {
            owner: "session".into(),
            ..View::default()
        };
        let ready = draftable();
        assert!(!became_ready(&View::default(), &initializing, 0, true));
        assert_eq!(initializing.owner, ready.owner);
        assert!(became_ready(&initializing, &ready, 0, true));
        assert!(!became_ready(&ready, &ready, 0, true));
    }

    #[test]
    fn loading_finishes_before_drafting_is_allowed() {
        let loading = View {
            loading: true,
            ..View::default()
        };
        let settled = View::default();
        let ready = draftable();
        assert!(!became_ready(&loading, &settled, 0, true));
        assert!(became_ready(&settled, &ready, 0, true));
    }

    #[test]
    fn readiness_does_not_take_focus_from_another_control() {
        let previous = View::default();
        let ready = draftable();
        assert!(!became_ready(&previous, &ready, 0, false));
        // Returning to root after the edge is not a standing focus request.
        assert!(!became_ready(&ready, &ready, 0, true));
    }

    #[test]
    fn navigation_must_be_acknowledged_before_focus_handoff() {
        let previous = View::default();
        let pending = draftable();
        assert!(!became_ready(&previous, &pending, 5, true));
        let acknowledged = View {
            ack: 5,
            ..draftable()
        };
        assert!(became_ready(&pending, &acknowledged, 5, true));
        assert!(!became_ready(&acknowledged, &acknowledged, 5, true));
    }

    #[test]
    fn recovery_must_finish_before_focus_handoff() {
        let recovering = View {
            feedback_state: crate::feedback::FeedbackView {
                incident: Some(crate::feedback::Incident {
                    action: "reconnect".into(),
                    ..Default::default()
                }),
                ..Default::default()
            },
            ..draftable()
        };
        assert!(!became_ready(&View::default(), &recovering, 0, true));
        assert!(became_ready(&recovering, &draftable(), 0, true));
    }

    #[test]
    fn drafting_permission_does_not_override_loading() {
        let loading = View {
            loading: true,
            ..draftable()
        };
        assert!(!became_ready(&View::default(), &loading, 0, true));
        assert!(became_ready(&loading, &draftable(), 0, true));
    }
}
