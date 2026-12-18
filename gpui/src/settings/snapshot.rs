use std::collections::HashMap;

use serde::Deserialize;

use super::SettingsAction;

#[derive(Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SettingsView {
    pub open: bool,
    pub token: String,
    pub page: String,
    pub native: bool,
    pub loading: bool,
    pub pending: bool,
    pub error: String,
    pub version: String,
    pub query: String,
    pub models_tab: String,
    pub dirty: bool,
    pub duplicates: bool,
    pub models_locked: bool,
    pub can_save: bool,
    pub capability_errors: CapabilityErrors,
    pub confirmation: Option<Confirmation>,
    pub operations: HashMap<String, Operation>,
    pub can_update_all: bool,
    pub provider_management: bool,
    pub provider_form: Option<ProviderForm>,
    pub providers: Vec<Provider>,
    pub models: Vec<Model>,
    pub shortlist: Vec<Model>,
    pub servers: Vec<Server>,
    pub packages: Vec<Package>,
    pub sandbox_controls: bool,
}

impl SettingsView {
    pub fn quit_pending(&self) -> bool {
        // An interactive login cannot finish behind the Quit guard. Explicit
        // confirmation cancels it during ordered Settings teardown.
        let waiting = self.provider_form.as_ref().filter(|form| {
            !form.busy
                && matches!(
                    form.kind.as_str(),
                    "input" | "browser" | "message" | "select" | "working"
                )
        });
        (self.pending && waiting.is_none())
            || self.operations.iter().any(|(key, operation)| {
                operation.pending
                    && !waiting.is_some_and(|form| {
                        key.strip_prefix("provider:") == Some(form.provider.as_str())
                    })
            })
    }

    pub fn quit_at_risk(&self) -> bool {
        self.dirty
            || self.provider_form.is_some()
            || self.quit_pending()
            || !self.error.is_empty()
            || self
                .operations
                .values()
                .any(|operation| operation.uncertain || !operation.error.is_empty())
    }

    pub(super) fn title(&self) -> &'static str {
        match self.page.as_str() {
            "models" => "Models",
            "mcps" => "MCPs",
            "packages" => "Packages",
            _ => "Providers",
        }
    }

    pub(super) fn search_placeholder(&self) -> &'static str {
        if self.page == "models" {
            "Search provider, model, or ID"
        } else {
            "Search packages"
        }
    }

    pub(crate) fn action(&self, target: &str, verb: &'static str) -> SettingsAction {
        SettingsAction {
            target: target.to_owned(),
            token: self.token.clone(),
            verb,
            ..Default::default()
        }
    }

    pub(super) fn capability_error(&self) -> &str {
        match self.page.as_str() {
            "models" => &self.capability_errors.models,
            "mcps" => &self.capability_errors.mcps,
            "packages" => &self.capability_errors.packages,
            _ => &self.capability_errors.providers,
        }
    }
}

#[derive(Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct CapabilityErrors {
    pub providers: String,
    pub models: String,
    pub mcps: String,
    pub packages: String,
}

#[derive(Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Confirmation {
    pub kind: String,
    pub id: String,
    pub label: String,
    pub token: String,
    pub sources: Vec<AffectedSource>,
    pub warning: String,
}

#[derive(Clone, Default, Deserialize)]
pub struct AffectedSource {
    pub source: String,
    pub extensions: Vec<String>,
}

#[derive(Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Operation {
    pub pending: bool,
    pub error: String,
    pub uncertain: bool,
}

#[derive(Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ProviderForm {
    pub provider: String,
    pub token: String,
    pub kind: String,
    pub label: String,
    pub browser: bool,
    pub options: Vec<String>,
    pub busy: bool,
    pub error: String,
}

impl ProviderForm {
    pub(super) fn input(&self) -> bool {
        matches!(self.kind.as_str(), "key" | "input")
    }
}

#[derive(Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Provider {
    pub id: String,
    pub name: String,
    pub configured: bool,
    pub offers_api_key: bool,
    pub can_use_api_key: bool,
    pub login_label: String,
    pub status: String,
    pub can_login: bool,
    pub can_logout: bool,
}

#[derive(Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Model {
    pub id: String,
    pub name: String,
    pub provider: String,
    pub selected: bool,
    pub known: bool,
    pub can_move_up: bool,
    pub can_move_down: bool,
}

#[derive(Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Server {
    pub id: String,
    pub name: String,
    pub detail: String,
    pub auth: String,
    pub provider: String,
    pub enabled: bool,
    pub status: String,
    pub can_toggle: bool,
    pub can_login: bool,
    pub can_logout: bool,
}

#[derive(Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Package {
    pub key: String,
    pub id: String,
    pub name: String,
    pub summary: String,
    pub source: String,
    pub count: usize,
    pub standalone: bool,
    pub updatable: bool,
    pub disabled: bool,
    pub feedback: bool,
    pub extension: Option<Extension>,
}

#[derive(Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Extension {
    pub id: String,
    pub name: String,
    pub enabled: bool,
}
