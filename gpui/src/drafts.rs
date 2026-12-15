use crate::bridge::{Action, View};
use serde::{Deserialize, Serialize};
use std::{collections::VecDeque, sync::Arc};

#[derive(Clone, Default, Debug, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Draft {
    pub owner: String,
    pub project: String,
    pub session: String,
    pub path: String,
    pub phantom: bool,
    pub active: bool,
    pub draft: String,
    pub failed: Vec<String>,
    pub uncertain: Vec<String>,
}

struct Change {
    id: u64,
    identity: Draft,
    text: String,
    submit: bool,
}

// Native input can outrun the host, including while the latter is frozen.
// Rebase it on each acknowledged projection, never on the next selected row.
pub struct Journal {
    pending: VecDeque<Change>,
    current: Arc<Vec<Draft>>,
    pub dirty: bool,
}

impl Journal {
    pub fn new(records: Arc<Vec<Draft>>) -> Self {
        Self {
            pending: VecDeque::new(),
            current: records,
            dirty: false,
        }
    }

    pub fn records(&self) -> Arc<Vec<Draft>> {
        self.current.clone()
    }

    pub fn record(&mut self, id: u64, action: &Action, view: &View) -> bool {
        let (text, submit) = match action {
            Action::Edit { owner, text, .. } if *owner == view.owner => (text, false),
            Action::Send { target, text, .. } if *target == view.target => (text, true),
            Action::Composer {
                target,
                operation,
                text,
                ..
            } if operation == "submit" && *target == view.target => (text, true),
            _ => return true,
        };
        let Some(owner) = view
            .drafts
            .iter()
            .find(|d| d.active && d.owner == view.owner)
        else {
            return false;
        };
        // Intermediate edits are complete replacements, not patches.
        if !submit
            && self
                .pending
                .back()
                .is_some_and(|last| !last.submit && last.identity.owner == owner.owner)
        {
            self.pending.pop_back();
        }
        self.pending.push_back(Change {
            id,
            identity: owner.clone(),
            text: text.clone(),
            submit,
        });
        true
    }

    pub fn project(&mut self, view: &View) -> Option<Arc<Vec<Draft>>> {
        while self
            .pending
            .front()
            .is_some_and(|change| change.id <= view.ack)
        {
            self.pending.pop_front();
        }
        let mut records = view.drafts.clone();
        for change in &self.pending {
            let pos = records
                .iter()
                .position(|record| record.owner == change.identity.owner);
            let record = if let Some(pos) = pos {
                &mut records[pos]
            } else {
                let mut fallback = change.identity.clone();
                fallback.active = false;
                records.push(fallback);
                records.last_mut().unwrap()
            };
            if change.submit {
                record.uncertain.push(change.text.clone());
                record.draft.clear();
            } else {
                record.draft.clone_from(&change.text);
            }
        }
        records.retain(|d| !d.draft.is_empty() || !d.uncertain.is_empty() || !d.failed.is_empty());
        if records == *self.current {
            return None;
        }
        self.current = Arc::new(records);
        self.dirty = true;
        Some(self.records())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn owner(name: &str) -> View {
        View {
            owner: name.into(),
            target: name.into(),
            drafts: vec![Draft {
                owner: name.into(),
                active: true,
                ..Default::default()
            }],
            ..Default::default()
        }
    }

    #[test]
    fn delayed_frames_cannot_erase_or_retarget_native_work() {
        let mut journal = Journal::new(Arc::default());
        let mut a = owner("a");
        assert!(journal.record(
            1,
            &Action::Send {
                target: "a".into(),
                text: "check delivery".into(),
                attachment_revision: String::new(),
                follow_up: false
            },
            &a
        ));
        for i in 2..30 {
            assert!(journal.record(
                i,
                &Action::Edit {
                    owner: "a".into(),
                    text: i.to_string(),
                    after_send: i == 2
                },
                &a
            ));
        }
        assert_eq!(journal.pending.len(), 2);
        let records = journal.project(&owner("b")).unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].owner, "a");
        assert!(!records[0].active);
        assert_eq!(records[0].uncertain, ["check delivery"]);
        assert_eq!(records[0].draft, "29");
        a.ack = 1;
        assert_eq!(journal.project(&a).unwrap()[0].draft, "29");
        a.ack = 29;
        a.drafts[0].draft = "29".into();
        assert!(journal.project(&a).is_none());
        assert!(journal.pending.is_empty());
    }
}
