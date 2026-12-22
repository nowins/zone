//! Windows host transport for the two most recent display frames. The renderer
//! receives a read-only mapping. The fallback IPC encodes the identical payload.
use std::sync::atomic::{AtomicU32, Ordering};
use tauri::webview::PlatformWebview;
use webview2_com::Microsoft::Web::WebView2::Win32::{
  ICoreWebView2Environment12, ICoreWebView2_17, COREWEBVIEW2_SHARED_BUFFER_ACCESS_READ_ONLY,
};
use windows::{
  core::{Interface, HSTRING},
  Win32::{
    Foundation::HANDLE,
    System::Memory::{MapViewOfFile, UnmapViewOfFile, FILE_MAP_WRITE, MEMORY_MAPPED_VIEW_ADDRESS},
  },
};

// One publication counter followed by two (revision, spectrum) slots.
// Only the producer writes. The client copies the published slot and verifies
// that the counter did not change, so it never uses half of a new frame.
const SIZE: usize = 4 + 2 * (4 + super::FRAME_BYTES);

pub(super) struct Publisher {
  view: MEMORY_MAPPED_VIEW_ADDRESS,
  sequence: u32,
}

// SAFETY: This is an independently owned mapped view, not an apartment-bound
// COM interface. Only the task that owns it can publish. It is never cloned.
unsafe impl Send for Publisher {}

impl Publisher {
  pub(super) fn open(webview: PlatformWebview, token: &str) -> windows::core::Result<Self> {
    // SAFETY: executed only in with_webview on the UI thread. Map our own
    // view before releasing the WebView2-owned handle; never close its handle.
    unsafe {
      let env: ICoreWebView2Environment12 = webview.environment().cast()?;
      let core: ICoreWebView2_17 = webview.controller().CoreWebView2()?.cast()?;
      let buffer = env.CreateSharedBuffer(SIZE as u64)?;
      let mut handle = HANDLE::default();
      buffer.FileMappingHandle(&mut handle)?;
      let view = MapViewOfFile(handle, FILE_MAP_WRITE, 0, 0, SIZE);
      if view.Value.is_null() {
        return Err(windows::core::Error::from_win32());
      }
      let publisher = Self { view, sequence: 0 };
      let metadata = serde_json::json!({ "zoneSpectrum": token });
      core.PostSharedBufferToScript(
        &buffer,
        COREWEBVIEW2_SHARED_BUFFER_ACCESS_READ_ONLY,
        &HSTRING::from(metadata.to_string()),
      )?;
      buffer.Close()?;
      Ok(publisher)
    }
  }

  pub(super) fn publish(&mut self, revision: u32, bytes: &[u8]) {
    if bytes.len() != super::FRAME_BYTES {
      return;
    }
    self.sequence = self.sequence.wrapping_add(1);
    let offset = 4 + (self.sequence as usize & 1) * (4 + super::FRAME_BYTES);
    // SAFETY: the view is page-aligned and remains mapped until Drop. The
    // length check and two-slot layout bound both copies within SIZE.
    unsafe {
      let start = self.view.Value.cast::<u8>();
      let dst = start.add(offset);
      dst.cast::<u32>().write(revision);
      std::ptr::copy_nonoverlapping(bytes.as_ptr(), dst.add(4), bytes.len());
      (*start.cast::<AtomicU32>()).store(self.sequence, Ordering::Release);
    }
  }
}

impl Drop for Publisher {
  fn drop(&mut self) {
    // SAFETY: this is our single owned MapViewOfFile view.
    let _ = unsafe { UnmapViewOfFile(self.view) };
  }
}
