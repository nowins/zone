//! Window lifecycle only. No app handle, media, timing or IPC state.
#[derive(Debug, Default, PartialEq, Eq)]
pub(super) enum Phase {
  #[default]
  Attached,
  Releasing,
  Detached,
  Building,
  Connecting,
  Exiting,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Activation {
  None,
  Show,
  Build,
}

#[derive(Default)]
pub(super) struct Lifecycle {
  pub phase: Phase,
  reveal: bool,
  prepare: bool,
}

impl Lifecycle {
  pub fn begin_release(&mut self) -> bool {
    if self.phase != Phase::Attached {
      return false;
    }
    self.phase = Phase::Releasing;
    true
  }

  pub fn activate(&mut self, reveal: bool) -> Activation {
    match self.phase {
      Phase::Attached if reveal => Activation::Show,
      Phase::Attached | Phase::Exiting => Activation::None,
      Phase::Detached => {
        self.phase = Phase::Building;
        self.reveal |= reveal;
        Activation::Build
      }
      Phase::Connecting if reveal => Activation::Show,
      Phase::Connecting => Activation::None,
      Phase::Releasing | Phase::Building => {
        self.reveal |= reveal;
        self.prepare = true;
        Activation::None
      }
    }
  }

  pub fn commit_allowed(&self) -> bool {
    self.phase == Phase::Releasing && !self.reveal
  }

  pub fn released(&mut self) -> Activation {
    if self.phase == Phase::Connecting {
      // A document may disappear before it subscribes. Keep the player
      // and allow the next activation to retry from a clean window.
      self.phase = Phase::Detached;
      self.prepare = false;
      self.reveal = false;
      return Activation::None;
    }
    if self.phase != Phase::Releasing {
      return Activation::None;
    }
    self.phase = Phase::Detached;
    if std::mem::take(&mut self.prepare) {
      self.activate(self.reveal)
    } else {
      Activation::None
    }
  }

  pub fn built(&mut self, success: bool) -> Activation {
    if self.phase != Phase::Building {
      return Activation::None;
    }
    self.phase = if success {
      Phase::Connecting
    } else {
      Phase::Detached
    };
    if !success && std::mem::take(&mut self.prepare) {
      return self.activate(self.reveal);
    }
    if success && std::mem::take(&mut self.reveal) {
      return Activation::Show;
    }
    Activation::None
  }

  pub fn attached(&mut self) -> Activation {
    if !matches!(self.phase, Phase::Releasing | Phase::Connecting) {
      return Activation::None;
    }
    self.phase = Phase::Attached;
    self.prepare = false;
    if std::mem::take(&mut self.reveal) {
      Activation::Show
    } else {
      Activation::None
    }
  }

  pub fn exit(&mut self) -> bool {
    if self.phase == Phase::Exiting {
      return false;
    }
    self.phase = Phase::Exiting;
    true
  }
}

#[cfg(test)]
mod tests {
  use super::{Activation::*, *};

  #[test]
  fn coalesce_activations_during_destroy_and_build() {
    let mut view = Lifecycle::default();
    assert!(view.begin_release());
    assert!(!view.begin_release());
    assert!(view.commit_allowed());
    assert_eq!(view.activate(false), None);
    assert_eq!(view.activate(true), None);
    assert!(!view.commit_allowed());
    assert_eq!(view.released(), Build);
    for _ in 0..100 {
      assert_eq!(view.activate(true), None);
    }
    assert_eq!(view.built(true), Show);
    assert_eq!(view.attached(), None);
    assert_eq!(view.phase, Phase::Attached);
  }

  #[test]
  fn rollback_retry_and_hidden_compatibility_rebuild() {
    let mut view = Lifecycle::default();
    view.begin_release();
    view.activate(true);
    assert_eq!(view.attached(), Show);
    view.begin_release();
    assert_eq!(view.released(), None);
    assert_eq!(view.activate(false), Build);
    assert_eq!(view.built(false), None);
    assert_eq!(view.activate(false), Build);
    view.built(true);
    assert_eq!(view.attached(), None);
    assert_eq!(view.activate(true), Show);
  }

  #[test]
  fn interrupted_page_load_can_be_retried_without_another_release() {
    let mut view = Lifecycle::default();
    assert!(view.begin_release());
    assert_eq!(view.released(), None);
    assert_eq!(view.activate(true), Build);
    assert_eq!(view.built(true), Show);
    assert_eq!(view.released(), None);
    assert_eq!(view.phase, Phase::Detached);
    assert_eq!(view.activate(true), Build);
    assert_eq!(view.built(true), Show);
    assert_eq!(view.attached(), None);
    assert_eq!(view.phase, Phase::Attached);
  }

  #[test]
  fn explicit_exit_wins_at_every_phase() {
    for phase in [
      Phase::Attached,
      Phase::Releasing,
      Phase::Detached,
      Phase::Building,
      Phase::Connecting,
    ] {
      let mut view = Lifecycle {
        phase,
        ..Default::default()
      };
      assert!(view.exit());
      assert!(!view.exit());
      assert_eq!(view.activate(true), None);
      assert_eq!(view.released(), None);
      assert_eq!(view.attached(), None);
      assert_eq!(view.built(true), None);
      assert_eq!(view.phase, Phase::Exiting);
    }
  }
}
