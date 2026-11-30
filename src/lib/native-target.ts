// The Tauri CLI sets this from the Rust target for beforeBuildCommand.
// Browser fixtures use the desktop feature set without relying on their user agent.
const isIosTarget = import.meta.env.TAURI_ENV_PLATFORM === 'ios';

export default isIosTarget;
