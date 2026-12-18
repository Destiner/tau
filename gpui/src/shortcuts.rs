// Exercise Apple shortcut typography in the native-window driver without
// changing key bindings, or advertising Command shortcuts to Linux users.
pub fn apple() -> bool {
    static APPLE: std::sync::LazyLock<bool> = std::sync::LazyLock::new(|| {
        cfg!(target_os = "macos")
            || (std::env::var_os("GPUI_KIT_DRIVER").is_some()
                && std::env::var("TAU_GPUI_MAC_PREVIEW").as_deref() == Ok("1"))
    });
    *APPLE
}
