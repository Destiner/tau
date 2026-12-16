//! Non-Tauri dispatch preserves owner fencing; isolated previews cannot authenticate.
use super::*;
use serde_json::{json, Value};

fn supported_request(request: &SettingsRequest) -> bool {
    match request {
        SettingsRequest::Read {} | SettingsRequest::SetModels { .. } => true,
        #[cfg(all(feature = "gpui-app", not(tau_isolated)))]
        SettingsRequest::ProviderLogin { .. } | SettingsRequest::ProviderLogout { .. } => true,
        #[cfg(not(tau_isolated))]
        SettingsRequest::SetMcpEnabled { .. }
        | SettingsRequest::UpdatePackages { .. }
        | SettingsRequest::RemovePackage { .. }
        | SettingsRequest::SetExtension { .. } => true,
        _ => false,
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Args {
    owner_id: String,
    settings_id: String,
    request: Option<SettingsRequest>,
    operation_id: Option<String>,
    prompt_id: Option<String>,
    value: Option<String>,
    #[serde(rename = "telemetryContext")]
    _context: Option<serde::de::IgnoredAny>,
}

pub(super) fn unsupported() -> SettingsError {
    SettingsError {
        code: ErrorCode::Unsupported,
    }
}

impl AgentSettingsState {
    pub(in crate::pi) fn invoke(
        &self,
        pi: &PiState,
        command: &str,
        args: Value,
    ) -> Result<Value, Value> {
        let result = serde_json::from_value(args)
            .map_err(|_| unsupported())
            .and_then(|args| self.dispatch(pi, command, args));
        match result {
            Err(error) if command == "agent_settings_request" => {
                Ok(json!(SettingsReply::Error { error }))
            }
            other => other.map_err(|error| json!(error)),
        }
    }

    fn dispatch(&self, pi: &PiState, command: &str, args: Args) -> SettingsResult<Value> {
        let owner = &args.owner_id;
        let settings = &args.settings_id;
        match (
            command,
            args.request,
            args.operation_id,
            args.prompt_id,
            args.value,
        ) {
            ("agent_settings_request", Some(request), None, None, None) => {
                if !supported_request(&request) {
                    return Err(unsupported());
                }
                let op = begin_request(self, pi, owner, settings, &request)?;
                if request.login() {
                    return Ok(json!(SettingsReply::Auth {
                        operation_id: op.id.clone(),
                        auth: SettingsAuthState::Working,
                    }));
                }
                let _cancel = CancelOnDrop(op.clone());
                op.wait();
                Ok(json!(terminal_reply(self, pi, owner, settings, &op)))
            }
            #[cfg(all(feature = "gpui-app", not(tau_isolated)))]
            ("agent_settings_auth_poll", None, Some(id), None, None) => {
                Ok(json!(poll_auth(self, pi, owner, settings, &id)))
            }
            #[cfg(all(feature = "gpui-app", not(tau_isolated)))]
            ("agent_settings_auth_reply", None, Some(id), Some(prompt), Some(value)) => {
                let op = owned_operation(self, pi, owner, settings, &id)?;
                submit_reply(&op, &prompt, value)?;
                Ok(Value::Null)
            }
            #[cfg(all(feature = "gpui-app", not(tau_isolated)))]
            ("agent_settings_auth_open", None, Some(id), Some(prompt), None) => {
                let op = owned_operation(self, pi, owner, settings, &id)?;
                // Fence ownership changes through the native side effect.
                let manager = pi.inner.lock().map_err(|_| SettingsError::failed())?;
                if manager.ownership_revision != op.ownership_revision
                    || manager.require_owner(owner).is_err()
                {
                    return Err(SettingsError::cancelled());
                }
                browser::open(&op, &prompt)?;
                Ok(Value::Null)
            }
            ("agent_settings_cancel", None, Some(id), None, None) => {
                let op = owned_operation(self, pi, owner, settings, &id)?;
                op.cancel();
                op.wait();
                cancellation_result(&op)?;
                Ok(Value::Null)
            }
            ("agent_settings_close", None, None, None, None) => {
                if let Some(op) = closing_operation(self, pi, owner, settings)? {
                    op.cancel();
                    op.wait();
                    remove_finished(self, settings, &op)?;
                }
                Ok(Value::Null)
            }
            _ => Err(unsupported()),
        }
    }

    pub(in crate::pi) fn retire_stale(&self, pi: &PiState) {
        let stale = {
            let Ok(manager) = self.inner.lock() else {
                return;
            };
            manager
                .operations
                .iter()
                .filter_map(|(id, op)| {
                    if active(&pi.inner, &op.owner_id, op.ownership_revision) {
                        return None;
                    }
                    op.cancel();
                    Some((id.clone(), op.clone()))
                })
                .collect::<Vec<_>>()
        };
        for (id, op) in stale {
            op.wait();
            let _ = remove_finished(self, &id, &op);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(kind: &str, fields: Value) -> Value {
        let mut value = json!({"kind": kind, "targetId": "fixture", "revision": "revision"});
        value
            .as_object_mut()
            .unwrap()
            .extend(fields.as_object().unwrap().clone());
        value
    }

    #[test]
    fn reads_and_model_saves_are_available_in_both_runtimes() {
        for value in [
            json!({"kind": "read"}),
            request("setModels", json!({"models": []})),
        ] {
            assert!(supported_request(&serde_json::from_value(value).unwrap()));
        }
    }

    #[test]
    fn resource_mutations_are_app_only() {
        for value in [
            request(
                "setMcpEnabled",
                json!({"server": "fixture", "enabled": true}),
            ),
            request("updatePackages", json!({"packages": ["fixture"]})),
            request("removePackage", json!({"package": "fixture"})),
            request(
                "setExtension",
                json!({"package": "fixture", "extension": "fixture", "enabled": false}),
            ),
        ] {
            assert_eq!(
                supported_request(&serde_json::from_value(value).unwrap()),
                !cfg!(tau_isolated)
            );
        }
    }

    #[test]
    fn provider_auth_is_only_available_in_the_desktop_gpui_app() {
        for value in [
            request(
                "providerLogin",
                json!({"provider":"fixture", "method":"oauth"}),
            ),
            request("providerLogout", json!({"provider":"fixture"})),
        ] {
            assert_eq!(
                supported_request(&serde_json::from_value(value).unwrap()),
                cfg!(all(feature = "gpui-app", not(tau_isolated)))
            );
        }
    }

    #[cfg(all(feature = "gpui-app", not(tau_isolated)))]
    #[test]
    fn private_fake_auth_flow_checks_prompts_ownership_and_close() {
        let state = AgentSettingsState::default();
        let pi = PiState::default();
        let owner = uuid::Uuid::new_v4().to_string();
        let settings = uuid::Uuid::new_v4().to_string();
        crate::pi::claim_pi_frontend_inner(&pi.inner, owner.clone(), 0).unwrap();
        let (op, receiver) = state
            .start(
                owner.clone(),
                settings.clone(),
                1,
                &SettingsRequest::ProviderLogin {
                    target_id: "synthetic".into(),
                    revision: "synthetic".into(),
                    provider: "synthetic".into(),
                    method: "oauth".into(),
                    value: None,
                },
            )
            .unwrap_or_else(|_| panic!("fake operation"));
        let args = json!({"ownerId":owner, "settingsId":settings, "operationId":op.id});
        assert_eq!(
            state.invoke(&pi, "agent_settings_auth_poll", args.clone()),
            Ok(json!({"state":"working"}))
        );
        *op.state.lock().unwrap() = SettingsAuthState::Waiting {
            interaction: SettingsInteraction {
                id: "synthetic-prompt".into(),
                kind: InteractionKind::Input,
                label: "Synthetic".into(),
                secret: Some(true),
                options: None,
                url: Some("https://auth.pi.dev/login".into()),
            },
        };
        let mut reply = args.clone();
        reply["promptId"] = json!("stale");
        reply["value"] = json!("synthetic-answer");
        assert_eq!(
            state.invoke(&pi, "agent_settings_auth_reply", reply.clone()),
            Err(json!({"code":"conflict"}))
        );
        reply["promptId"] = json!("synthetic-prompt");
        let mut open = reply.clone();
        open.as_object_mut().unwrap().remove("value");
        assert_eq!(
            state.invoke(&pi, "agent_settings_auth_open", reply.clone()),
            Err(json!({"code":"unsupported"}))
        );
        assert_eq!(
            state.invoke(&pi, "agent_settings_auth_open", open.clone()),
            Ok(Value::Null)
        );
        let mut extra = args.clone();
        extra["value"] = json!("synthetic-answer");
        assert_eq!(
            state.invoke(&pi, "agent_settings_auth_poll", extra),
            Err(json!({"code":"unsupported"}))
        );
        assert_eq!(
            state.invoke(&pi, "agent_settings_auth_reply", reply.clone()),
            Ok(Value::Null)
        );
        let bytes = receiver.try_recv().unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&bytes).unwrap(),
            json!({"promptId":"synthetic-prompt", "value":"synthetic-answer"})
        );
        assert_eq!(
            state.invoke(&pi, "agent_settings_auth_reply", reply),
            Err(json!({"code":"conflict"}))
        );
        assert_eq!(
            state.invoke(&pi, "agent_settings_auth_open", open.clone()),
            Err(json!({"code":"conflict"}))
        );
        assert_eq!(
            state.invoke(&pi, "agent_settings_auth_poll", args.clone()),
            Ok(json!({"state":"working"}))
        );
        op.finish(Err(SettingsError::cancelled()));
        assert_eq!(
            state.invoke(
                &pi,
                "agent_settings_close",
                json!({"ownerId":owner, "settingsId":settings})
            ),
            Ok(Value::Null)
        );
        assert_eq!(
            state.invoke(&pi, "agent_settings_auth_open", open),
            Err(json!({"code":"conflict"}))
        );
        assert!(state.inner.lock().unwrap().operations.is_empty());
        crate::pi::claim_pi_frontend_inner(&pi.inner, uuid::Uuid::new_v4().to_string(), 1).unwrap();
        assert_eq!(
            state.invoke(&pi, "agent_settings_auth_poll", args),
            Ok(json!({"state":"error", "error":{"code":"conflict"}}))
        );
    }

    #[test]
    fn unsupported_authentication_requests_never_start_helpers() {
        let state = AgentSettingsState::default();
        let pi = PiState::default();
        let owner = uuid::Uuid::new_v4().to_string();
        let settings = uuid::Uuid::new_v4().to_string();
        crate::pi::claim_pi_frontend_inner(&pi.inner, owner.clone(), 0).unwrap();
        for request in [
            #[cfg(not(all(feature = "gpui-app", not(tau_isolated))))]
            request(
                "providerLogin",
                json!({"provider": "fixture", "method": "apiKey", "value": "fixture"}),
            ),
            #[cfg(not(all(feature = "gpui-app", not(tau_isolated))))]
            request("providerLogout", json!({"provider": "fixture"})),
            request("mcpLogin", json!({"server": "fixture"})),
            request("mcpLogout", json!({"server": "fixture"})),
            request("providerClear", json!({"provider": "fixture"})),
            request("mcpClear", json!({"server": "fixture"})),
        ] {
            assert_eq!(
                state.invoke(
                    &pi,
                    "agent_settings_request",
                    json!({"ownerId": owner, "settingsId": settings, "request": request})
                ),
                Ok(json!({"kind": "error", "error": {"code": "unsupported"}}))
            );
        }
        for command in [
            "agent_settings_auth_poll",
            "agent_settings_auth_reply",
            "agent_settings_auth_open",
        ] {
            assert_eq!(
                state.invoke(
                    &pi,
                    command,
                    json!({"ownerId": owner, "settingsId": settings})
                ),
                Err(json!({"code": "unsupported"}))
            );
        }
        assert!(state.inner.lock().unwrap().operations.is_empty());
    }

    #[test]
    fn close_overtaking_a_queued_request_prevents_read_and_mutation_start() {
        let state = AgentSettingsState::default();
        let pi = PiState::default();
        let owner = uuid::Uuid::new_v4().to_string();
        let settings = uuid::Uuid::new_v4().to_string();
        crate::pi::claim_pi_frontend_inner(&pi.inner, owner.clone(), 0).unwrap();
        assert_eq!(
            state.invoke(
                &pi,
                "agent_settings_close",
                json!({
                    "ownerId": owner, "settingsId": settings
                })
            ),
            Ok(Value::Null)
        );
        for request in [
            SettingsRequest::Read {},
            SettingsRequest::SetModels {
                target_id: "fixture-target".into(),
                revision: "fixture-revision".into(),
                models: vec![],
            },
        ] {
            let result = state.start(owner.clone(), settings.clone(), 1, &request);
            assert!(matches!(
                result,
                Err(SettingsError {
                    code: ErrorCode::Cancelled
                })
            ));
        }
        assert!(state.inner.lock().unwrap().operations.is_empty());
        // The same id in a different claim is not closed by an old claim.
        let (op, _) = state
            .start(owner, settings, 2, &SettingsRequest::Read {})
            .unwrap_or_else(|_| panic!("new claim"));
        op.finish(Err(SettingsError::cancelled()));
    }

    #[test]
    fn tombstone_budget_is_bounded_and_exhaustion_never_reopens_old_ids() {
        let state = AgentSettingsState::default();
        let pi = PiState::default();
        let owner = uuid::Uuid::new_v4().to_string();
        let first = uuid::Uuid::new_v4().to_string();
        crate::pi::claim_pi_frontend_inner(&pi.inner, owner.clone(), 0).unwrap();
        for index in 0..=CLOSED_SETTINGS_LIMIT {
            let settings = if index == 0 {
                first.clone()
            } else {
                uuid::Uuid::new_v4().to_string()
            };
            assert_eq!(
                state.invoke(
                    &pi,
                    "agent_settings_close",
                    json!({
                        "ownerId": owner, "settingsId": settings
                    })
                ),
                Ok(Value::Null)
            );
        }
        {
            let manager = state.inner.lock().unwrap();
            assert_eq!(manager.closed_settings.len(), CLOSED_SETTINGS_LIMIT);
        }
        for settings in [first, uuid::Uuid::new_v4().to_string()] {
            assert!(matches!(
                state.start(owner.clone(), settings, 1, &SettingsRequest::Read {}),
                Err(SettingsError {
                    code: ErrorCode::Cancelled
                })
            ));
        }
    }

    #[test]
    fn shutdown_rejects_queued_starts_and_cancels_existing_helpers() {
        let state = AgentSettingsState::default();
        let owner = uuid::Uuid::new_v4().to_string();
        let settings = uuid::Uuid::new_v4().to_string();
        let (op, _) = state
            .start(
                owner.clone(),
                settings.clone(),
                1,
                &SettingsRequest::Read {},
            )
            .unwrap_or_else(|_| panic!("start"));
        let worker = op.clone();
        let helper = thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(1);
            while !worker.cancel.load(Ordering::Acquire) && Instant::now() < deadline {
                thread::sleep(POLL);
            }
            let cancelled = worker.cancel.load(Ordering::Acquire);
            worker.finish(Err(SettingsError::cancelled()));
            cancelled
        });
        state.shutdown();
        assert!(helper.join().unwrap());
        assert!(op.cancel.load(Ordering::Acquire));
        assert!(matches!(
            state.start(owner, settings, 1, &SettingsRequest::Read {}),
            Err(SettingsError {
                code: ErrorCode::Cancelled
            })
        ));
    }

    #[test]
    fn completed_results_are_private_to_one_claim_and_cancel_does_not_promise_rollback() {
        let state = AgentSettingsState::default();
        let pi = PiState::default();
        let owner = uuid::Uuid::new_v4().to_string();
        let settings = uuid::Uuid::new_v4().to_string();
        crate::pi::claim_pi_frontend_inner(&pi.inner, owner.clone(), 0).unwrap();
        let request = SettingsRequest::SetModels {
            target_id: "target".into(),
            revision: "revision".into(),
            models: vec![],
        };
        let (op, _) = state
            .start(owner.clone(), settings.clone(), 1, &request)
            .unwrap_or_else(|_| panic!("start"));
        let snapshot = json!({
            "targetId":"target", "revision":"next", "version":"1.10.0",
            "providers":[], "models":[], "enabledModels":[], "servers":[],
            "packages":[], "errors":{}
        });
        op.finish(Ok(serde_json::from_value(snapshot.clone()).unwrap()));
        state.retire_stale(&pi);
        assert_eq!(
            json!(terminal_reply(&state, &pi, &owner, &settings, &op)),
            json!({"kind":"snapshot","snapshot":snapshot})
        );
        assert_eq!(
            state.invoke(
                &pi,
                "agent_settings_cancel",
                json!({
                    "ownerId":owner, "settingsId":settings, "operationId":op.id
                })
            ),
            Err(json!({"code":"unconfirmed"}))
        );
        crate::pi::claim_pi_frontend_inner(&pi.inner, uuid::Uuid::new_v4().to_string(), 1).unwrap();
        state.retire_stale(&pi);
        assert!(state.inner.lock().unwrap().operations.is_empty());
        assert_eq!(
            json!(terminal_reply(&state, &pi, &owner, &settings, &op)),
            json!({"kind":"error","error":{"code":"cancelled"}})
        );
    }
}
