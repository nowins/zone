//! Best-effort reclamation of spare LFH capacity in the host's default heap.
use windows::Win32::System::{
  Memory::{GetProcessHeap, HeapOptimizeResources, HeapSetInformation},
  SystemServices::{HEAP_OPTIMIZE_RESOURCES_CURRENT_VERSION, HEAP_OPTIMIZE_RESOURCES_INFORMATION},
};

pub(super) fn release_unused_pages() -> windows::core::Result<()> {
  let info = HEAP_OPTIMIZE_RESOURCES_INFORMATION {
    Version: HEAP_OPTIMIZE_RESOURCES_CURRENT_VERSION,
    Flags: 0,
  };
  // SAFETY: use only the process-owned default heap. The OS can decommit
  // unused storage, never live objects. The input lives through the call.
  unsafe {
    HeapSetInformation(
      Some(GetProcessHeap()?),
      HeapOptimizeResources,
      Some(std::ptr::from_ref(&info).cast()),
      std::mem::size_of_val(&info),
    )
  }
}

#[test]
fn reclamation_keeps_live_allocations_intact() {
  let bytes = vec![57u8; 16 * 1024];
  release_unused_pages().unwrap();
  assert!(bytes.iter().all(|value| *value == 57));
}
