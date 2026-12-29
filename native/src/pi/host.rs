use super::transport::PiEvent;

pub(super) trait Host: Clone + Send + Sync + 'static {
    fn emit(&self, event: PiEvent<'_>);
}
