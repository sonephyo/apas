//! Images pasted into terminal tabs, as the session manager holds them: which
//! instance a pasted image is for, and the pastes waiting for that instance's
//! receipt.
//!
//! The server keeps no image. It checks one, hands it to the instance that
//! runs the tab, and forgets it; only the waiter for the receipt remains
//! until the instance answers, its connection closes, or the requester stops
//! waiting.

use super::instances::{resolve_pane_owner, PaneOwner};
use super::SessionManager;
use shared::{PaneConfig, ServerToCli, TerminalImagePasteOutcome};
use tokio::sync::oneshot;
use uuid::Uuid;

/// How a tab's instance answered one pasted image.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct TerminalImageReceipt {
    pub outcome: TerminalImagePasteOutcome,
    pub paste_text: Option<String>,
    pub reason: Option<String>,
}

impl TerminalImageReceipt {
    pub(crate) fn refused(reason: impl Into<String>) -> Self {
        Self {
            outcome: TerminalImagePasteOutcome::Refused,
            paste_text: None,
            reason: Some(reason.into()),
        }
    }

    pub(crate) fn uncertain() -> Self {
        Self {
            outcome: TerminalImagePasteOutcome::Uncertain,
            paste_text: None,
            reason: None,
        }
    }
}

/// A pasted image forwarded to `cli_id` whose receipt has not arrived.
pub(super) struct TerminalImageWaiter {
    pub(super) cli_id: Uuid,
    sender: oneshot::Sender<TerminalImageReceipt>,
}

/// What a pasted image for one pane is aimed at.
#[derive(Debug)]
pub(crate) enum TerminalImageTarget {
    /// The roster does not list the pane.
    Unlisted,
    /// A structured agent pane, which has no terminal to paste into.
    NotTerminal,
    /// A tab of a retired provider, which has no running terminal.
    ReadOnly,
    /// A terminal tab, and the instance that runs it.
    Tab(PaneOwner),
}

/// Why a checked image did not reach its tab's instance.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum TerminalImageForwardError {
    /// This same request id is already waiting for this tab.
    AlreadyWaiting,
    /// The tab's instance is no longer the one the image was checked against,
    /// or its connection did not take the frame. Nothing was sent.
    Undelivered,
}

fn is_pasteable_terminal(pane: &PaneConfig) -> bool {
    pane.kind.is_terminal() && !shared::is_retired_launch(pane.provider, pane.model.as_deref())
}

impl SessionManager {
    /// What a pasted image for `pane_id` is aimed at: the tab and its owner,
    /// read together under the session's lock.
    pub(crate) fn terminal_image_target(
        &self,
        session_id: &Uuid,
        pane_id: u32,
    ) -> TerminalImageTarget {
        let Some(session) = self.sessions.get(session_id) else {
            return TerminalImageTarget::Unlisted;
        };
        match session.panes.iter().find(|pane| pane.pane_id == pane_id) {
            None => TerminalImageTarget::Unlisted,
            Some(pane) if !pane.kind.is_terminal() => TerminalImageTarget::NotTerminal,
            Some(pane) if !is_pasteable_terminal(pane) => TerminalImageTarget::ReadOnly,
            Some(_) => TerminalImageTarget::Tab(resolve_pane_owner(&session, pane_id)),
        }
    }

    /// Send a checked image to `cli_id`, the instance it was checked against,
    /// and wait for that instance's receipt.
    ///
    /// The tab's owner is read once more here, with the send under the same
    /// lock, so an image never reaches a connection that was replaced or
    /// whose tab was closed while the checks awaited the database. The frame
    /// is queued without waiting: the caller is the requester's read loop,
    /// which a stalled instance must not hold up, and an image that cannot be
    /// handed over now is refused, not kept for later.
    pub(crate) fn forward_terminal_image(
        &self,
        session_id: Uuid,
        pane_id: u32,
        cli_id: Uuid,
        request_id: &str,
        mime_type: String,
        data_b64: String,
    ) -> Result<oneshot::Receiver<TerminalImageReceipt>, TerminalImageForwardError> {
        use dashmap::mapref::entry::Entry;
        // Cloned before the session is locked, so the sender map is never
        // locked inside a session's lock.
        let sender = self
            .cli_senders
            .get(&cli_id)
            .map(|sender| sender.clone())
            .ok_or(TerminalImageForwardError::Undelivered)?;
        let session = self
            .sessions
            .get(&session_id)
            .ok_or(TerminalImageForwardError::Undelivered)?;
        let still_owned = session
            .panes
            .iter()
            .any(|pane| pane.pane_id == pane_id && is_pasteable_terminal(pane))
            && matches!(
                resolve_pane_owner(&session, pane_id),
                PaneOwner::Instance(owner) if owner.cli_id == cli_id
            );
        if !still_owned {
            return Err(TerminalImageForwardError::Undelivered);
        }
        let key = (session_id, pane_id, request_id.to_string());
        let receiver = match self.terminal_image_waiters.entry(key.clone()) {
            Entry::Occupied(_) => return Err(TerminalImageForwardError::AlreadyWaiting),
            Entry::Vacant(entry) => {
                let (sender, receiver) = oneshot::channel();
                entry.insert(TerminalImageWaiter { cli_id, sender });
                receiver
            }
        };
        let frame = ServerToCli::PasteTerminalImage {
            session_id,
            pane_id,
            request_id: request_id.to_string(),
            mime_type,
            data_b64,
        };
        if sender.try_send(frame).is_err() {
            drop(receiver);
            self.terminal_image_waiters.remove(&key);
            return Err(TerminalImageForwardError::Undelivered);
        }
        Ok(receiver)
    }

    /// Hand an instance's receipt to the paste waiting for it. Only the
    /// connection the image was forwarded to can answer it.
    pub(crate) fn finish_terminal_image_request(
        &self,
        session_id: Uuid,
        pane_id: u32,
        cli_id: Uuid,
        request_id: &str,
        receipt: TerminalImageReceipt,
    ) -> bool {
        self.terminal_image_waiters
            .remove_if(
                &(session_id, pane_id, request_id.to_string()),
                |_, waiter| waiter.cli_id == cli_id,
            )
            .is_some_and(|(_, waiter)| waiter.sender.send(receipt).is_ok())
    }

    /// Drop the waiter of a paste nobody waits for any more. A waiter that is
    /// still being waited on is left alone.
    pub(crate) fn drop_abandoned_terminal_image_request(
        &self,
        session_id: Uuid,
        pane_id: u32,
        request_id: &str,
    ) {
        self.terminal_image_waiters.remove_if(
            &(session_id, pane_id, request_id.to_string()),
            |_, waiter| waiter.sender.is_closed(),
        );
    }

    #[cfg(test)]
    pub(crate) fn terminal_image_waiter_count(&self) -> usize {
        self.terminal_image_waiters.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session::AttachOutcome;
    use shared::{
        PaneKind, Provider, PROJECT_INSTANCES_CAPABILITY, TERMINAL_IMAGE_PASTE_CAPABILITY,
    };
    use tokio::sync::mpsc;

    struct Fixture {
        manager: SessionManager,
        user: Uuid,
        session: Uuid,
    }

    struct Cli {
        id: Uuid,
        rx: mpsc::Receiver<ServerToCli>,
    }

    fn fixture() -> Fixture {
        Fixture {
            manager: SessionManager::new(),
            user: Uuid::new_v4(),
            session: Uuid::new_v4(),
        }
    }

    impl Fixture {
        fn instance(&self, machine_id: Uuid, host: &str) -> Cli {
            let id = Uuid::new_v4();
            let (tx, rx) = mpsc::channel(16);
            self.manager.register_cli(id, self.user, tx, None);
            self.manager.set_cli_capabilities(
                id,
                vec![
                    PROJECT_INSTANCES_CAPABILITY.to_string(),
                    TERMINAL_IMAGE_PASTE_CAPABILITY.to_string(),
                ],
            );
            match self.manager.attach_cli_instance(
                self.session,
                id,
                Some(machine_id),
                Some(format!("/work/{host}")),
                Some(host.to_string()),
            ) {
                AttachOutcome::Attached { .. } => {}
                AttachOutcome::Rejected { reason } => panic!("expected an attach, got {reason}"),
            }
            Cli { id, rx }
        }

        fn roster(&self, panes: Vec<PaneConfig>) {
            self.manager
                .attach_web_to_session(&self.session, Uuid::new_v4(), None);
            self.manager.set_session_panes(&self.session, panes);
        }

        fn forward(
            &self,
            cli: &Cli,
            pane_id: u32,
            request_id: &str,
        ) -> Result<oneshot::Receiver<TerminalImageReceipt>, TerminalImageForwardError> {
            self.manager.forward_terminal_image(
                self.session,
                pane_id,
                cli.id,
                request_id,
                "image/png".to_string(),
                "iVBORw0KGgo=".to_string(),
            )
        }
    }

    fn tab(
        pane_id: u32,
        provider: Provider,
        kind: PaneKind,
        machine_id: Uuid,
        host: &str,
    ) -> PaneConfig {
        let mut pane = PaneConfig::defaults().remove(0);
        pane.pane_id = pane_id;
        pane.provider = provider;
        pane.kind = kind;
        pane.machine_id = Some(machine_id);
        pane.hostname = Some(host.to_string());
        pane
    }

    #[test]
    fn names_what_a_paste_is_aimed_at() {
        let f = fixture();
        let m5 = Uuid::new_v4();
        let cli = f.instance(m5, "zoo-005");
        f.roster(vec![
            tab(1, Provider::Claude, PaneKind::Terminal, m5, "zoo-005"),
            tab(2, Provider::Claude, PaneKind::Agent, m5, "zoo-005"),
            tab(3, Provider::Pi, PaneKind::Terminal, m5, "zoo-005"),
        ]);
        assert!(matches!(
            f.manager.terminal_image_target(&f.session, 1),
            TerminalImageTarget::Tab(PaneOwner::Instance(owner)) if owner.cli_id == cli.id
        ));
        assert!(matches!(
            f.manager.terminal_image_target(&f.session, 2),
            TerminalImageTarget::NotTerminal
        ));
        assert!(matches!(
            f.manager.terminal_image_target(&f.session, 3),
            TerminalImageTarget::ReadOnly
        ));
        assert!(matches!(
            f.manager.terminal_image_target(&f.session, 9),
            TerminalImageTarget::Unlisted
        ));
    }

    #[tokio::test]
    async fn forwards_only_to_the_tabs_own_instance_and_hands_back_its_receipt() {
        let f = fixture();
        let (m5, m6) = (Uuid::new_v4(), Uuid::new_v4());
        let mut a = f.instance(m5, "zoo-005");
        let mut b = f.instance(m6, "zoo-006");
        f.roster(vec![tab(
            1,
            Provider::Codex,
            PaneKind::Terminal,
            m6,
            "zoo-006",
        )]);

        // Checked against the machine that does not run the tab: nothing sent.
        assert_eq!(
            f.forward(&a, 1, "img-1").unwrap_err(),
            TerminalImageForwardError::Undelivered
        );
        assert!(a.rx.try_recv().is_err());

        let receiver = f.forward(&b, 1, "img-1").expect("forwarded");
        match b.rx.try_recv().expect("the tab's instance got the image") {
            ServerToCli::PasteTerminalImage {
                pane_id,
                request_id,
                mime_type,
                ..
            } => {
                assert_eq!(
                    (pane_id, request_id.as_str(), mime_type.as_str()),
                    (1, "img-1", "image/png")
                );
            }
            other => panic!("unexpected frame {other:?}"),
        }
        assert!(
            a.rx.try_recv().is_err(),
            "the other machine is never sent it"
        );

        // Another connection cannot answer it.
        assert!(!f.manager.finish_terminal_image_request(
            f.session,
            1,
            a.id,
            "img-1",
            TerminalImageReceipt::refused("wrong")
        ));
        let saved = TerminalImageReceipt {
            outcome: TerminalImagePasteOutcome::Saved,
            paste_text: Some("/var/tmp/x.png".to_string()),
            reason: None,
        };
        assert!(f.manager.finish_terminal_image_request(
            f.session,
            1,
            b.id,
            "img-1",
            saved.clone()
        ));
        assert_eq!(receiver.await.unwrap(), saved);
        assert_eq!(f.manager.terminal_image_waiter_count(), 0);
    }

    #[test]
    fn a_request_id_waits_once_per_tab() {
        let f = fixture();
        let m5 = Uuid::new_v4();
        let cli = f.instance(m5, "zoo-005");
        f.roster(vec![tab(
            1,
            Provider::Claude,
            PaneKind::Terminal,
            m5,
            "zoo-005",
        )]);
        let _first = f.forward(&cli, 1, "img-1").expect("forwarded");
        assert_eq!(
            f.forward(&cli, 1, "img-1").unwrap_err(),
            TerminalImageForwardError::AlreadyWaiting
        );
        assert!(f.forward(&cli, 1, "img-2").is_ok());
    }

    #[test]
    fn never_forwards_to_a_retired_or_structured_pane() {
        let f = fixture();
        let m5 = Uuid::new_v4();
        let cli = f.instance(m5, "zoo-005");
        f.roster(vec![
            tab(2, Provider::Claude, PaneKind::Agent, m5, "zoo-005"),
            tab(3, Provider::Pi, PaneKind::Terminal, m5, "zoo-005"),
        ]);
        for pane_id in [2, 3, 4] {
            assert_eq!(
                f.forward(&cli, pane_id, "img").unwrap_err(),
                TerminalImageForwardError::Undelivered,
                "pane {pane_id}"
            );
        }
        assert_eq!(f.manager.terminal_image_waiter_count(), 0);
    }

    #[tokio::test]
    async fn a_disconnecting_instance_leaves_its_pastes_unconfirmed() {
        let f = fixture();
        let m5 = Uuid::new_v4();
        let cli = f.instance(m5, "zoo-005");
        f.roster(vec![tab(
            1,
            Provider::Claude,
            PaneKind::Terminal,
            m5,
            "zoo-005",
        )]);
        let receiver = f.forward(&cli, 1, "img-1").expect("forwarded");
        f.manager.unregister_cli(&cli.id);
        assert!(receiver.await.is_err(), "the waiter was dropped");
        assert_eq!(f.manager.terminal_image_waiter_count(), 0);
    }

    #[test]
    fn an_abandoned_waiter_is_dropped_and_a_live_one_kept() {
        let f = fixture();
        let m5 = Uuid::new_v4();
        let cli = f.instance(m5, "zoo-005");
        f.roster(vec![tab(
            1,
            Provider::Claude,
            PaneKind::Terminal,
            m5,
            "zoo-005",
        )]);
        let kept = f.forward(&cli, 1, "kept").expect("forwarded");
        let abandoned = f.forward(&cli, 1, "abandoned").expect("forwarded");
        drop(abandoned);
        f.manager
            .drop_abandoned_terminal_image_request(f.session, 1, "abandoned");
        f.manager
            .drop_abandoned_terminal_image_request(f.session, 1, "kept");
        assert_eq!(f.manager.terminal_image_waiter_count(), 1);
        drop(kept);
    }
}
