//! Project the latest clock onto SMTC. SQLite, cover work and compatibility
//! checks are optional consumers, never part of the render callback.
use super::activate;
use crate::{
  music::{open_music_db, MusicState},
  playback::{supported, Background},
  system_media::{self, SystemMediaState, SystemMediaTrack},
};
use tauri::{AppHandle, Manager};
use tokio::sync::watch;

fn metadata(music: &MusicState, id: &str) -> Option<SystemMediaTrack> {
  open_music_db(music)
    .ok()?
    .query_row(
      "SELECT title, artist, album, cover_path FROM music_available_tracks WHERE id = ?1",
      [id],
      |row| {
        Ok(SystemMediaTrack {
          id: id.to_owned(),
          title: row.get(0)?,
          artist: row.get(1)?,
          album: row.get(2)?,
          cover_path: row.get(3)?,
        })
      },
    )
    .ok()
}

pub(super) async fn follow(app: AppHandle, mut events: watch::Receiver<Option<Background>>) {
  let music = app.state::<MusicState>().inner().clone();
  let mut track = None::<SystemMediaTrack>;
  let mut playing = None;
  let mut available = None;
  let mut checked = None::<String>;
  loop {
    let event = events.borrow_and_update().clone();
    let Some(event) = event else {
      break;
    };
    if event.fallback {
      activate(&app, false);
      break;
    }
    let state = event.state;
    let changed = track.as_ref().is_none_or(|track| track.id != state.id);
    if changed {
      let catalog = music.clone();
      let id = state.id.clone();
      track = tokio::task::spawn_blocking(move || metadata(&catalog, &id))
        .await
        .ok()
        .flatten();
    }
    if events.has_changed().is_err() {
      break;
    }
    let update = (changed || playing != Some(state.playing) || available != Some(event.available)).then(|| SystemMediaState {
      track: track.clone(),
      is_playing: state.playing,
      can_previous: event.available.0,
      can_next: event.available.1,
      is_favorite: false,
    });
    playing = Some(state.playing);
    available = Some(event.available);
    let _ = tokio::task::spawn_blocking(move || {
      system_media::update_background(update, state.duration, state.position)
    })
    .await;
    // Open only the next registered file, once, shortly before handoff.
    // A failed preflight warms the hidden compatibility player while this
    // source still owns the device. Manual skips also have the error path.
    if state.playing && state.duration - state.position <= 8. && checked.as_ref() != Some(&state.key) {
      checked = Some(state.key.clone());
      if let Some(next) = event.upcoming {
        let catalog = music.clone();
        let compatible = tokio::task::spawn_blocking(move || supported(&catalog, next)).await;
        if !matches!(compatible, Ok(true))
          && events.has_changed().is_ok()
          && events
            .borrow()
            .as_ref()
            .is_some_and(|now| now.state.key == state.key)
        {
          activate(&app, false);
        }
      }
    }
    if events.changed().await.is_err() {
      break;
    }
  }
}
