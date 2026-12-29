//! Background full-library acoustic feature analysis.
//!
//! A single background task drains `music_feature_jobs` in small batches,
//! decoding a short mid-track PCM window per song with Symphonia and folding
//! the result into the existing feature vector table. Progress is pushed to
//! the frontend as `feature-status-changed` events so the UI can show a light,
//! non-blocking indicator.
use rusqlite::{params, Connection};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Condvar, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter};

use super::features::{
  analyze_and_store_track_with_pcm, enqueue_due_feature_jobs, feature_status, FEATURE_ANALYZER_VERSION,
};
use super::pcm::summarize_pcm_from_file;
use super::types::MusicState;
use crate::db::open_zone_database;

const BATCH_SIZE: usize = 8;
const RETRY_MS: i64 = 60_000;

static WORKER_STARTED: AtomicBool = AtomicBool::new(false);
static WAKE: WakeSignal = WakeSignal::new();

struct WakeSignal {
  pending: Mutex<bool>,
  ready: Condvar,
}

impl WakeSignal {
  const fn new() -> Self {
    Self { pending: Mutex::new(false), ready: Condvar::new() }
  }

  fn notify(&self) {
    *self.pending.lock().unwrap_or_else(|e| e.into_inner()) = true;
    self.ready.notify_one();
  }

  fn wait(&self, timeout: Option<Duration>) {
    let pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
    let mut pending = match timeout {
      Some(delay) => self.ready.wait_timeout_while(pending, delay, |flag| !*flag)
        .unwrap_or_else(|e| e.into_inner()).0,
      None => self.ready.wait_while(pending, |flag| !*flag).unwrap_or_else(|e| e.into_inner()),
    };
    *pending = false;
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn only_the_claimed_job_can_publish_a_completed_pcm_read() {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch("CREATE TABLE music_feature_jobs (track_id TEXT PRIMARY KEY, status TEXT, started_at INTEGER);
      INSERT INTO music_feature_jobs VALUES ('a', 'running', 5)").unwrap();
    assert!(job_is_current(&db, "a", 5).unwrap());
    assert!(!job_is_current(&db, "a", 4).unwrap());
    db.execute("DELETE FROM music_feature_jobs", []).unwrap();
    assert!(!job_is_current(&db, "a", 5).unwrap());
    db.execute("INSERT INTO music_feature_jobs VALUES ('a','pending',5)", []).unwrap();
    assert!(!job_is_current(&db, "a", 5).unwrap());
  }

  #[test]
  fn wake_during_work_is_latched_and_duplicate_requests_coalesce() {
    let signal = std::sync::Arc::new(WakeSignal::new());
    let (send, recv) = std::sync::mpsc::channel();
    signal.notify();
    signal.notify();
    let worker = signal.clone();
    let thread = std::thread::spawn(move || {
      for n in 0..2 {
        worker.wait(None);
        send.send(n).unwrap();
      }
    });
    assert_eq!(recv.recv_timeout(Duration::from_secs(3)).unwrap(), 0);
    assert!(recv.recv_timeout(Duration::from_millis(50)).is_err());
    signal.notify();
    assert_eq!(recv.recv_timeout(Duration::from_secs(3)).unwrap(), 1);
    thread.join().unwrap();
    signal.wait(Some(Duration::from_millis(1)));
  }

  #[test]
  fn only_stale_or_due_jobs_wake_the_worker() {
    let db = Connection::open_in_memory().unwrap();
    crate::db::ensure_schema(&db).unwrap();
    for (id, missing, added) in [("old",0,1),("good",0,2),("offline",1,3),("error",0,4)] {
      db.execute("INSERT INTO music_tracks(id,path,file_name,extension,title,artist,album,scanned_at,missing,added_at)
        VALUES(?1,?1,?1,'wav',?1,'','',1,?2,?3)", params![id,missing,added]).unwrap();
    }
    db.execute_batch("
      INSERT INTO music_feature_jobs(track_id,status,queued_at,finished_at) VALUES
        ('old','done',1,1),('good','done',1,2),('offline','failed',1,3),('error','failed',1,4000);
      INSERT INTO music_track_features(track_id,analyzer_version,vector_json,computed_at) VALUES ('old',0,'[]',1);
    ").unwrap();
    db.execute("INSERT INTO music_track_features(track_id,analyzer_version,vector_json,computed_at)
      VALUES ('good',?1,'[]',1)", [FEATURE_ANALYZER_VERSION]).unwrap();
    assert_eq!(enqueue_due_feature_jobs(&db, 10, 0).unwrap(), 1);
    assert_eq!(enqueue_due_feature_jobs(&db, 10, 0).unwrap(), 0);
    assert_eq!(retry_delay(&db, 5000).unwrap(), Some(Duration::from_secs(59)));
    assert_eq!(enqueue_due_feature_jobs(&db, 10, 4000).unwrap(), 1);
    assert_eq!(retry_delay(&db, 64_000).unwrap(), None);
  }
}

/// Ensure the background worker is running. Safe to call multiple times.
pub(crate) fn start_feature_worker(app: AppHandle, state: MusicState) {
  if WORKER_STARTED.swap(true, Ordering::SeqCst) {
    return;
  }
  std::thread::spawn(move || run_worker(app, state));
}

/// Ask the worker to look for new jobs soon (e.g. after a scan or manual trigger).
pub(crate) fn request_feature_analysis() {
  WAKE.notify();
}

fn run_worker(app: AppHandle, state: MusicState) {
  if state.ensure_ready().is_err() { return; }
  let mut recover = true;
  loop {
    // Drop the connection before sleeping. A commit racing this call leaves
    // the predicate set, so the next wait returns immediately.
    match run_batch(&app, &state, recover) {
      Ok(delay) => {
        recover = false;
        WAKE.wait(delay);
      }
      Err(error) => {
        eprintln!("[features] background batch failed: {error}");
        recover = true;
        WAKE.wait(Some(Duration::from_secs(6)));
      }
    }
  }
}

fn run_batch(app: &AppHandle, state: &MusicState, recover: bool) -> Result<Option<Duration>, String> {
  let mut connection = open_zone_database(state.db_path())?;
  if recover {
    connection.execute("UPDATE music_feature_jobs SET status='pending' WHERE status='running'", [])
      .map_err(|error| format!("无法恢复分析任务：{error}"))?;
  }
  enqueue_due_feature_jobs(&connection, BATCH_SIZE * 4, crate::db::unix_millis() - RETRY_MS)?;
  if process_batch(&mut connection, app, BATCH_SIZE)? > 0 {
    return Ok(Some(Duration::from_millis(500)));
  }
  retry_delay(&connection, crate::db::unix_millis())
}

fn retry_delay(connection: &Connection, now: i64) -> Result<Option<Duration>, String> {
  let failed_at: Option<i64> = connection.query_row(
    "SELECT MIN(j.finished_at) FROM music_feature_jobs j
     JOIN music_available_tracks t ON t.id = j.track_id
     LEFT JOIN music_track_features f ON f.track_id = j.track_id AND f.analyzer_version = ?1
     WHERE j.status = 'failed' AND f.track_id IS NULL",
    [FEATURE_ANALYZER_VERSION], |row| row.get(0),
  ).map_err(|error| format!("无法读取重试时间：{error}"))?;
  Ok(failed_at.map(|at| Duration::from_millis(
    at.saturating_add(RETRY_MS).saturating_sub(now).clamp(1, RETRY_MS) as u64,
  )))
}

fn process_batch(
  connection: &mut Connection,
  app: &AppHandle,
  limit: usize,
) -> Result<usize, String> {
  let now = crate::db::unix_millis();
  let mut statement = connection
    .prepare(
      "
      SELECT j.track_id
      FROM music_feature_jobs j
      JOIN music_available_tracks t ON t.id = j.track_id
      WHERE j.status = 'pending'
      ORDER BY j.queued_at ASC
      LIMIT ?1
      ",
    )
    .map_err(|error| format!("无法读取分析任务：{error}"))?;
  let jobs = statement
    .query_map(params![limit as i64], |row| {
      row.get::<_, String>(0)
    })
    .map_err(|error| format!("无法读取分析任务：{error}"))?
    .collect::<Result<Vec<_>, _>>()
    .map_err(|error| format!("无法读取分析任务：{error}"))?;

  drop(statement);
  let total = jobs.len();
  let mut processed = 0_usize;
  let mut last_update = std::time::Instant::now();
  for track_id in jobs {
    let claimed = connection
      .execute(
        "
        UPDATE music_feature_jobs
        SET status = 'running', attempts = attempts + 1, started_at = ?2, last_error = NULL
        WHERE track_id = ?1 AND status = 'pending'
          AND EXISTS(SELECT 1 FROM music_available_tracks WHERE id = ?1)
        ",
        params![track_id, now],
      )
      .map_err(|error| format!("无法更新分析任务：{error}"))?;

    if claimed == 0 { continue; }
    let source = super::media_source::open_registered_source(connection,&track_id,&||false);
    let pcm=source.as_ref().ok().and_then(|source|source.file.try_clone().ok()
      .and_then(|file|summarize_pcm_from_file(file,&source.path.to_string_lossy())));
    // Decode outside SQLite. A concurrent scan can retire this job while we read.
    let tx = connection.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
      .map_err(|error| format!("无法开始保存分析结果：{error}"))?;
    if !job_is_current(&tx, &track_id, now)? { continue; }
    // The audio decode may have overlapped a scan that rejected this file.
    // Do not replace its previously trustworthy feature vector with data
    // derived from interrupted media. A later valid scan can resume the job.
    if !source.as_ref().is_ok_and(|source|source.still_current(&tx)) {
      // A stale source cannot replace the existing feature vector. Delay a
      // retry rather than spin on a changed file before the scanner runs.
      tx.execute("UPDATE music_feature_jobs SET status='failed',finished_at=?3,last_error='Source changed before analysis completed' WHERE track_id=?1 AND status='running' AND started_at=?2",
        params![track_id,now,crate::db::unix_millis()]).map_err(|e|e.to_string())?;
      tx.commit().map_err(|e|e.to_string())?;
      continue;
    }
    match analyze_and_store_track_with_pcm(&tx, &track_id, pcm) {
      Ok(_) => {
        tx
          .execute(
            "UPDATE music_feature_jobs SET status = 'done', finished_at = ?2 WHERE track_id = ?1",
            params![track_id, crate::db::unix_millis()],
          )
          .map_err(|error| format!("无法完成分析任务：{error}"))?;
      }
      Err(error) => {
        tx
          .execute(
            "UPDATE music_feature_jobs SET status = 'failed', finished_at = ?2, last_error = ?3 WHERE track_id = ?1",
            params![track_id, crate::db::unix_millis(), error],
          )
          .map_err(|error| format!("无法记录分析失败：{error}"))?;
      }
    }
    tx.commit().map_err(|error| format!("无法提交分析结果：{error}"))?;
    processed += 1;
    if processed == total || last_update.elapsed() >= Duration::from_millis(250) {
      emit_status(connection, app);
      last_update = std::time::Instant::now();
    }
  }
  Ok(processed)
}

fn job_is_current(connection: &Connection, track_id: &str, started: i64) -> Result<bool, String> {
  connection.query_row(
    "SELECT EXISTS(SELECT 1 FROM music_feature_jobs WHERE track_id = ?1 AND status = 'running' AND started_at = ?2)",
    params![track_id, started], |row| row.get(0),
  ).map_err(|error| format!("无法检查分析任务：{error}"))
}

fn emit_status(connection: &Connection, app: &AppHandle) {
  if let Ok(status) = feature_status(connection) {
    let _ = app.emit("feature-status-changed", status);
  }
}
