//! Music identity resolution, independent of the UI host. File metadata is a
//! cache observation, not an audio proof. Old IDs are never reassigned to
//! another user instance without exact evidence and location continuity.
use std::{collections::{HashMap, HashSet}, fs::File, path::Path};
use rusqlite::{Connection,OptionalExtension,params};
use crate::library::Track;
use super::identity_evidence::{inspect_audio_evidence,ALGORITHM};

pub(crate) const BASELINE_BYTES_PER_SCAN:u64=64*1024*1024;

#[derive(Clone,Debug,PartialEq,Eq)]
pub(crate) struct IdentityRecord {
  pub id:String, pub path:String, pub claimed:bool, pub key:Option<String>,
  pub object:Option<String>, pub revision:Option<String>, pub whole:Option<String>,
  pub audio:Option<String>, pub context:Option<String>, pub origin:String,
  pub size:Option<i64>, pub modified:Option<i64>, pub unavailable:bool,
}
#[derive(Clone,Debug,PartialEq,Eq)]
pub(crate) struct Observation {
  pub key:Option<String>,pub object:Option<String>,pub revision:Option<String>,pub size:i64,pub modified:Option<i64>,
}
#[derive(Clone,Debug,Default,PartialEq,Eq)]
pub(crate) struct ContentEvidence { pub whole:Option<String>,pub audio:Option<String>,pub context:Option<String> }
#[derive(Debug)]
pub(crate) enum Decision {
  Keep { old:IdentityRecord, evidence:ContentEvidence },
  Move { old:IdentityRecord, evidence:ContentEvidence },
  New { detach:Option<String>, evidence:ContentEvidence },
  Pending { ids:Vec<String>, candidate:Option<ContentEvidence> },
}

pub(crate) fn canonical_key(path:&Path)->Option<String>{
  // Use actual OS path semantics. Preserve casing and link names; never
  // lowercase arbitrary Windows/Unix paths or silently collapse hard links.
  std::fs::canonicalize(path).ok()?.into_os_string().into_string().ok()
}
fn hex(bytes:&[u8])->String{bytes.iter().map(|b|format!("{b:02x}")).collect()}
pub(crate) fn observe(path:&Path,file:&File)->Option<Observation>{
  let metadata=file.metadata().ok()?;
  if !metadata.is_file()||metadata.len()==0{return None;}
  let key=canonical_key(path);
  Some(Observation{
    object:key.as_deref().and_then(|key|crate::file_version::stable_file_object(file,key)),
    revision:crate::file_version::file_version(file).map(|v|hex(&v)),key,
    size:i64::try_from(metadata.len()).ok()?,
    modified:metadata.modified().ok().and_then(|t|t.duration_since(std::time::UNIX_EPOCH).ok()).and_then(|d|i64::try_from(d.as_millis()).ok()),
  })
}
pub(crate) fn load(db:&Connection)->Result<Vec<IdentityRecord>,String>{
  let mut query=db.prepare("SELECT id,path,location_claimed,location_key,file_object,file_revision,whole_sha256,audio_sha256,audio_evidence_version,identity_origin,file_size,file_mtime_ms,unavailable FROM music_tracks ORDER BY id").map_err(|e|e.to_string())?;
  let records=query.query_map([],|r|Ok(IdentityRecord{id:r.get(0)?,path:r.get(1)?,claimed:r.get(2)?,key:r.get(3)?,object:r.get(4)?,revision:r.get(5)?,whole:r.get(6)?,audio:r.get(7)?,context:r.get(8)?,origin:r.get(9)?,size:r.get(10)?,modified:r.get(11)?,unavailable:r.get(12)?})).map_err(|e|e.to_string())?;
  records.collect::<Result<Vec<_>,_>>().map_err(|e|e.to_string())
}
pub(crate) fn load_one(db:&Connection,id:&str)->Result<Option<IdentityRecord>,String>{
  db.query_row("SELECT id,path,location_claimed,location_key,file_object,file_revision,whole_sha256,audio_sha256,audio_evidence_version,identity_origin,file_size,file_mtime_ms,unavailable FROM music_tracks WHERE id=?1",[id],|r|Ok(IdentityRecord{id:r.get(0)?,path:r.get(1)?,claimed:r.get(2)?,key:r.get(3)?,object:r.get(4)?,revision:r.get(5)?,whole:r.get(6)?,audio:r.get(7)?,context:r.get(8)?,origin:r.get(9)?,size:r.get(10)?,modified:r.get(11)?,unavailable:r.get(12)?})).optional().map_err(|e|e.to_string())
}
fn old_evidence(old:&IdentityRecord)->ContentEvidence{ContentEvidence{whole:old.whole.clone(),audio:old.audio.clone(),context:old.context.clone()}}
fn read_evidence(track:&Track,observation:&Observation,cancelled:&dyn Fn()->bool)->Result<ContentEvidence,String>{
  // The scanner revalidates the original observation and again before commit.
  // Reopen only the selected authorized path for the proof, using this handle
  // for both encoded reads and demux. On Windows exclude write/delete during
  // the read. A failed/replaced handle leaves the existing track unresolved.
  let mut options=std::fs::OpenOptions::new(); options.read(true);
  #[cfg(windows)] {use std::os::windows::fs::OpenOptionsExt;options.share_mode(1);}
  let file=options.open(&track.path).map_err(|_|"Music source cannot be verified now")?;
  if observe(Path::new(&track.path),&file).as_ref()!=Some(observation){return Err("Music source changed before identity check".into());}
  read_open_evidence(file,&track.extension,observation,cancelled)
}
pub(crate) fn read_open_evidence(file:File,extension:&str,observation:&Observation,cancelled:&dyn Fn()->bool)->Result<ContentEvidence,String>{
  let evidence=inspect_audio_evidence(file,extension,cancelled).map_err(|_|"Music source identity check could not complete")?;
  if i64::try_from(evidence.file_bytes).ok()!=Some(observation.size) || observation.revision.as_deref()!=Some(hex(&evidence.revision).as_str()) {return Err("Music source changed during identity check".into());}
  let whole=hex(&evidence.whole_file);
  let (audio,context)=match evidence.stream{Ok(stream)=>(Some(hex(&stream.digest)),Some(format!("{ALGORITHM}:{}",hex(&stream.context)))),Err(_)=>(None,None)};
  Ok(ContentEvidence{whole:Some(whole),audio,context})
}
fn semantically_equal(old:&IdentityRecord,new:&ContentEvidence)->bool{
  old.whole.as_ref().is_some_and(|hash|new.whole.as_ref()==Some(hash)) ||
    (old.context.is_some()&&old.context==new.context&&old.audio.as_ref().is_some_and(|hash|new.audio.as_ref()==Some(hash)))
}
fn exact_wav_change(old:&IdentityRecord,track:&Track,new:&ContentEvidence)->bool{
  // Only identical PCM configuration (context includes codec/sample format,
  // rate/channels/timebase/frame count) and changed complete PCM stream is a
  // definite replacement in this first subset. Encoded remux/reencode is not.
  track.extension.eq_ignore_ascii_case("wav") && Path::new(&old.path).extension().is_some_and(|e| e.eq_ignore_ascii_case("wav")) &&
    old.context.is_some()&&old.context==new.context&&old.audio.is_some()&&new.audio.is_some()&&old.audio!=new.audio
}
fn provisional_continuity(old:&IdentityRecord,observation:&Observation)->bool{
  if let Some(revision)=&old.revision {return observation.revision.as_ref()==Some(revision);}
  // V1/legacy or unsupported/large new source may have no content witness.
  // Do not label a current reading as
  // historical verification; retain the incumbent if stored metadata doesn't
  // contradict the source. Any affirmative conflict remains unresolved.
  old.size.is_none_or(|size|size==observation.size) &&
    old.modified.is_none_or(|modified|Some(modified)==observation.modified)
}

/// Resolve the whole scan, never greedily merge by audio digest or object ID.
/// `covered` must mean roots actually enumerated successfully, not disabled or
/// disconnected roots. Evidence collection for new/legacy sources is bounded;
/// verification of an existing changed/relocated source is mandatory.
pub(crate) fn decide(
  records:&[IdentityRecord], tracks:&[Track], observations:&HashMap<String,Observation>,
  rejected:&HashSet<String>, dirty:&HashSet<String>, covered:&dyn Fn(&str)->bool,
  cancelled:&dyn Fn()->bool,
)->Result<HashMap<String,Decision>,String>{
  let mut old_locations:HashMap<String,Vec<&IdentityRecord>>=HashMap::new();
  let mut old_objects:HashMap<&str,Vec<&IdentityRecord>>=HashMap::new();
  for old in records.iter().filter(|r|r.claimed){
    old_locations.entry(old.key.clone().unwrap_or_else(||old.path.clone())).or_default().push(old);
    if old.key.as_ref().is_some_and(|key|key!=&old.path){old_locations.entry(old.path.clone()).or_default().push(old);}
    if old.key.is_none()&&covered(&old.path){if let Some(key)=canonical_key(Path::new(&old.path)){
      if key!=old.path{old_locations.entry(key).or_default().push(old);}
    }}
    if let Some(object)=old.object.as_deref(){old_objects.entry(object).or_default().push(old);}
  }
  let mut objects:HashMap<&str,usize>=HashMap::new();
  for track in tracks {if let Some(object)=observations.get(&track.path).and_then(|o|o.object.as_deref()) {*objects.entry(object).or_default()+=1;}}
  let mut observed_paths=tracks.iter().map(|t|t.path.as_str()).collect::<HashSet<_>>();
  observed_paths.extend(rejected.iter().map(String::as_str));
  let observed_keys=tracks.iter().filter_map(|t|observations.get(&t.path).and_then(|o|o.key.as_deref())).collect::<HashSet<_>>();
  let mut remaining=BASELINE_BYTES_PER_SCAN;
  let mut decisions=HashMap::new();
  for track in tracks {
    if cancelled(){return Err("Music identity scan cancelled".into());}
    let Some(observation)=observations.get(&track.path) else {decisions.insert(track.path.clone(),Decision::Pending{ids:vec![],candidate:None});continue;};
    let mut owners=old_locations.get(observation.key.as_deref().unwrap_or(&track.path)).cloned().unwrap_or_default();
    // Exact legacy path remains an incumbent even if canonicalization fails.
    if let Some(raw)=old_locations.get(&track.path){for old in raw {if !owners.iter().any(|r|r.id==old.id){owners.push(old);}}}
    let mut baseline=|| -> Result<ContentEvidence,String>{
      let size=u64::try_from(observation.size).unwrap_or(u64::MAX);
      if observation.revision.is_some() && remaining>=size {remaining-=size;read_evidence(track,observation,cancelled)} else {Ok(ContentEvidence::default())}
    };
    let decision=if owners.len()>1{Decision::Pending{ids:owners.iter().map(|r|r.id.clone()).collect(),candidate:None}}
    else if let Some(old)=owners.first().copied(){
      let same_version=old.revision.is_some()&&old.revision==observation.revision;
      if old.key.is_some()&&observation.key.is_none()&&!same_version {Decision::Pending{ids:vec![old.id.clone()],candidate:None}}
      else if old.whole.is_some() {
        if same_version&&!dirty.contains(&track.path)&&!old.unavailable {
          // Cache continuity only; not a fresh strong verification.
          Decision::Keep{old:old.clone(),evidence:old_evidence(old)}
        }else {match read_evidence(track,observation,cancelled){
          Ok(evidence) if semantically_equal(old,&evidence)=>Decision::Keep{old:old.clone(),evidence},
          Ok(evidence) if exact_wav_change(old,track,&evidence)=>Decision::New{detach:Some(old.id.clone()),evidence},
          evidence=>Decision::Pending{ids:vec![old.id.clone()],candidate:evidence.ok()},
        }}
      }else if provisional_continuity(old,observation) {
        match baseline(){Ok(evidence)=>Decision::Keep{old:old.clone(),evidence},Err(_)=>Decision::Pending{ids:vec![old.id.clone()],candidate:None}}
      }else{Decision::Pending{ids:vec![old.id.clone()],candidate:read_evidence(track,observation,cancelled).ok()}}
    }else{
      let candidate=observation.object.as_deref().and_then(|object|{
        let prior=old_objects.get(object)?;
        if prior.len()!=1||objects.get(object)!=Some(&1){return None;}
        let old=prior[0];
        if old.whole.is_none()||!covered(&old.path)||observed_paths.contains(old.path.as_str())||old.key.as_deref().is_some_and(|key|observed_keys.contains(key)){return None;}
        // An old name that can still be opened is a separate hardlink, unless
        // the actual canonical path is the new name (case-only alias).
        match std::fs::metadata(&old.path){
          Ok(_)=>if canonical_key(Path::new(&old.path))!=observation.key{return None;},
          Err(error) if error.kind()==std::io::ErrorKind::NotFound=>{},
          Err(_)=>return None,
        }
        Some(old)
      });
      if let Some(old)=candidate {
        match read_evidence(track,observation,cancelled){
          Ok(evidence) if semantically_equal(old,&evidence)=>Decision::Move{old:old.clone(),evidence},
          Ok(evidence)=>Decision::New{detach:None,evidence},
          Err(_)=>Decision::Pending{ids:vec![],candidate:None},
        }
      }else{match baseline(){Ok(evidence)=>Decision::New{detach:None,evidence},Err(_)=>Decision::Pending{ids:vec![],candidate:None}}}
    };
    decisions.insert(track.path.clone(),decision);
  }
  Ok(decisions)
}

pub(crate) fn allocate_id(db:&Connection)->Result<String,String>{
  for _ in 0..8 {
    let id:String=db.query_row("SELECT 't-' || lower(hex(randomblob(16)))",[],|r|r.get(0)).map_err(|e|e.to_string())?;
    let found:Option<i64>=db.query_row("SELECT 1 FROM music_tracks WHERE id=?1",[&id],|r|r.get(0)).optional().map_err(|e|e.to_string())?;
    if found.is_none(){return Ok(id);}
  }
  Err("Unable to allocate music track identity".into())
}
pub(crate) fn save(db:&Connection,id:&str,observation:&Observation,evidence:&ContentEvidence,origin:&str)->Result<bool,String>{
  db.execute("UPDATE music_tracks SET location_claimed=1, location_key=?2,file_object=?3,file_revision=?4,whole_sha256=?5,audio_sha256=?6,audio_evidence_version=?7,identity_origin=?8
      WHERE id=?1 AND (location_claimed,location_key,file_object,file_revision,whole_sha256,audio_sha256,audio_evidence_version,identity_origin)
      IS NOT (1,?2,?3,?4,?5,?6,?7,?8)",params![id,observation.key,observation.object,observation.revision,evidence.whole,evidence.audio,evidence.context,origin]).map(|n|n>0).map_err(|e|e.to_string())
}
#[cfg(test)]
#[path="track_identity_tests.rs"]
mod tests;
