//! Browser links stay on the private auth lane and open only after an explicit action.
use super::*;

pub(super) fn open(op: &Operation, prompt: &str) -> SettingsResult<()> {
    open_with(op, prompt, native_open)
}

fn open_with(
    op: &Operation,
    prompt: &str,
    launch: impl FnOnce(&str) -> SettingsResult<()>,
) -> SettingsResult<()> {
    let state = op.state.lock().map_err(|_| SettingsError::failed())?;
    let SettingsAuthState::Waiting { interaction } = &*state else {
        return Err(SettingsError::conflict());
    };
    if interaction.id != prompt
        || op.cancel.load(Ordering::Acquire)
        || op.terminal_received.load(Ordering::Acquire)
        || Instant::now() >= op.deadline
    {
        return Err(SettingsError::conflict());
    }
    let url = interaction
        .url
        .as_deref()
        .filter(|url| safe_url(url))
        .ok_or_else(SettingsError::conflict)?;
    // Keep the prompt locked through launch so an answered/stale prompt cannot open.
    launch(url)
}

#[cfg(all(target_os = "macos", not(test)))]
fn native_open(value: &str) -> SettingsResult<()> {
    use objc2_app_kit::NSWorkspace;
    use objc2_foundation::{NSString, NSURL};
    let value = NSString::from_str(value);
    let url = NSURL::URLWithString(&value).ok_or_else(SettingsError::failed)?;
    let opened = NSWorkspace::sharedWorkspace().openURL(&url);
    if opened {
        Ok(())
    } else {
        Err(SettingsError::failed())
    }
}

#[cfg(all(not(target_os = "macos"), not(test)))]
fn native_open(_: &str) -> SettingsResult<()> {
    Err(SettingsError {
        code: ErrorCode::Unsupported,
    })
}

// Unit tests must never open the desktop's real browser, on any platform.
#[cfg(test)]
fn native_open(_: &str) -> SettingsResult<()> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn operation() -> Arc<Operation> {
        let state = AgentSettingsState::default();
        let (op, _) = state
            .start(
                uuid::Uuid::new_v4().to_string(),
                uuid::Uuid::new_v4().to_string(),
                1,
                &SettingsRequest::Read {},
            )
            .unwrap_or_else(|_| panic!("synthetic operation"));
        op.finish(Err(SettingsError::cancelled()));
        *op.state.lock().unwrap() = SettingsAuthState::Waiting {
            interaction: SettingsInteraction {
                id: "synthetic-prompt".into(),
                kind: InteractionKind::Input,
                label: "Synthetic".into(),
                url: Some("https://auth.pi.dev/login".into()),
                secret: Some(true),
                options: None,
            },
        };
        // Keep the operation detached from any real helper or manager teardown.
        state.inner.lock().unwrap().operations.clear();
        op
    }

    #[test]
    fn explicit_open_revalidates_prompt_and_does_not_answer_it() {
        let op = operation();
        assert!(open_with(&op, "stale", |_| panic!("stale launch")).is_err());
        let mut launches = 0;
        assert!(open_with(&op, "synthetic-prompt", |url| {
            assert_eq!(url, "https://auth.pi.dev/login");
            launches += 1;
            Ok(())
        })
        .is_ok());
        assert_eq!(launches, 1);
        assert!(matches!(
            *op.state.lock().unwrap(),
            SettingsAuthState::Waiting { .. }
        ));
        op.cancel();
        assert!(open_with(&op, "synthetic-prompt", |_| panic!("cancelled launch")).is_err());
    }

    #[test]
    fn terminal_and_expired_prompts_never_launch() {
        let mut op = operation();
        op.terminal_received.store(true, Ordering::Release);
        assert!(open_with(&op, "synthetic-prompt", |_| panic!("terminal launch")).is_err());
        op.terminal_received.store(false, Ordering::Release);
        Arc::get_mut(&mut op).unwrap().deadline = Instant::now() - Duration::from_secs(1);
        assert!(open_with(&op, "synthetic-prompt", |_| panic!("expired launch")).is_err());
    }

    #[test]
    fn unsafe_urls_are_rejected_before_the_browser_boundary() {
        for url in [
            "http://auth.pi.dev/",
            "https://localhost/",
            "https://127.0.0.1/",
            "https://[::1]/",
            "file:///tmp/synthetic",
            "javascript:void(0)",
            "https://user:synthetic@auth.pi.dev/",
            "https://auth.pi.dev:444/",
            "https://host.internal/",
            "https://host.test/",
            " https://auth.pi.dev/",
            "https://auth.pi.dev/\n",
            "not a url",
        ] {
            assert!(!safe_url(url));
            let op = operation();
            if let SettingsAuthState::Waiting { interaction } = &mut *op.state.lock().unwrap() {
                interaction.url = Some(url.into());
            }
            assert!(open_with(&op, "synthetic-prompt", |_| panic!("unsafe launch")).is_err());
        }
    }
}
