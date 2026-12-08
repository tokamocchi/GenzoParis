//! 書き出しの間、PC がスリープしないようにする（設定の「書き出し中はスリープしない」）。
//!
//! コアのイベント（[`KeepAwake::on_event`]）で、実行中の書き出しのジョブを数える。書き出しは始めに進み具合
//! （0 / 全体）を送り、終わりに `JobFinished` を送る。カタログを閉じるとコアは実行中のジョブを取り消すが、閉じた
//! 後はイベントを送らないので、閉じたときは [`KeepAwake::clear`] で数え直す。
//!
//! 設定が有効で、書き出しが 1 つ以上あるあいだだけ、OS にスリープしないよう求める（[`PowerRequest`]）。
//! 止めるのはシステムのスリープだけで、画面の消灯は止めない（書き出しに画面は要らないため）。プロセスが
//! 終わると OS が要求を外すので、異常終了しても PC がスリープしなくなったままにはならない。

use std::collections::HashSet;

use genzo_api::{Event, JobKind};
use parking_lot::Mutex;

/// 書き出しの間のスリープの抑止。
#[derive(Default)]
pub struct KeepAwake {
    inner: Mutex<Inner>,
}

#[derive(Default)]
struct Inner {
    enabled: bool,
    exports: HashSet<u64>,
    request: Option<PowerRequest>,
}

impl KeepAwake {
    /// 設定（有効・無効）を変える。すぐに効く。
    pub fn set_enabled(&self, enabled: bool) {
        let mut inner = self.inner.lock();
        inner.enabled = enabled;
        inner.sync();
    }

    /// コアのイベントを受ける（書き出しの始まり・終わりを数える）。
    pub fn on_event(&self, event: &Event) {
        let mut inner = self.inner.lock();
        match event {
            Event::JobProgress {
                job_id,
                kind: JobKind::Export,
                ..
            } => {
                if !inner.exports.insert(*job_id) {
                    return;
                }
            }
            Event::JobFinished {
                job_id,
                kind: JobKind::Export,
                ..
            } => {
                if !inner.exports.remove(job_id) {
                    return;
                }
            }
            _ => return,
        }
        inner.sync();
    }

    /// カタログを閉じた（実行中の書き出しはコアが取り消した）。
    pub fn clear(&self) {
        let mut inner = self.inner.lock();
        inner.exports.clear();
        inner.sync();
    }

    /// いまスリープを止めているか（テスト用）。
    pub fn is_active(&self) -> bool {
        self.inner.lock().request.is_some()
    }
}

impl Inner {
    fn sync(&mut self) {
        let want = self.enabled && !self.exports.is_empty();
        match (want, self.request.is_some()) {
            (true, false) => {
                self.request = PowerRequest::acquire();
                if self.request.is_some() {
                    tracing::info!("書き出しの間、スリープしないようにした");
                }
            }
            (false, true) => {
                self.request = None;
                tracing::info!("スリープしないようにするのをやめた");
            }
            _ => {}
        }
    }
}

/// OS へのスリープしない要求（落とすと外す）。作れなければ記録だけして `None`（書き出しは続ける）。
pub(crate) struct PowerRequest {
    #[cfg(windows)]
    handle: windows_sys::Win32::Foundation::HANDLE,
    #[cfg(target_os = "macos")]
    id: u32,
}

// Windows のハンドル・macOS の ID は、どのスレッドから外してもよい。
unsafe impl Send for PowerRequest {}

#[cfg(windows)]
impl PowerRequest {
    fn acquire() -> Option<Self> {
        use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
        use windows_sys::Win32::System::Power::{
            PowerCreateRequest, PowerRequestSystemRequired, PowerSetRequest,
        };
        use windows_sys::Win32::System::SystemServices::POWER_REQUEST_CONTEXT_VERSION;
        use windows_sys::Win32::System::Threading::{
            POWER_REQUEST_CONTEXT_SIMPLE_STRING, REASON_CONTEXT, REASON_CONTEXT_0,
        };

        // 理由（powercfg /requests に出る）。要求を作る間だけ使えればよい。
        let mut reason: Vec<u16> = "GenzoParis: 書き出し中"
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        let context = REASON_CONTEXT {
            Version: POWER_REQUEST_CONTEXT_VERSION,
            Flags: POWER_REQUEST_CONTEXT_SIMPLE_STRING,
            Reason: REASON_CONTEXT_0 {
                SimpleReasonString: reason.as_mut_ptr(),
            },
        };
        // SAFETY: context と reason は呼び出しの間だけ生きていればよい。
        let handle = unsafe { PowerCreateRequest(&context) };
        if handle.is_null() || handle == INVALID_HANDLE_VALUE {
            tracing::warn!(error = %std::io::Error::last_os_error(), "スリープしない要求を作れない");
            return None;
        }
        // SAFETY: handle は上で作った電源の要求。
        if unsafe { PowerSetRequest(handle, PowerRequestSystemRequired) } == 0 {
            tracing::warn!(error = %std::io::Error::last_os_error(), "スリープしない要求を出せない");
            // SAFETY: 上で作ったハンドルを閉じる。
            unsafe { CloseHandle(handle) };
            return None;
        }
        Some(Self { handle })
    }
}

#[cfg(windows)]
impl Drop for PowerRequest {
    fn drop(&mut self) {
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::Power::{PowerClearRequest, PowerRequestSystemRequired};
        // SAFETY: handle は acquire で作り、まだ閉じていない電源の要求。
        unsafe {
            PowerClearRequest(self.handle, PowerRequestSystemRequired);
            CloseHandle(self.handle);
        }
    }
}

#[cfg(target_os = "macos")]
mod iokit {
    use std::ffi::{c_char, c_void};

    pub type CFStringRef = *const c_void;
    pub const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;
    pub const K_IOPM_ASSERTION_LEVEL_ON: u32 = 255;

    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        pub fn CFStringCreateWithCString(
            alloc: *const c_void,
            c_str: *const c_char,
            encoding: u32,
        ) -> CFStringRef;
        pub fn CFRelease(cf: *const c_void);
    }

    #[link(name = "IOKit", kind = "framework")]
    unsafe extern "C" {
        pub fn IOPMAssertionCreateWithName(
            assertion_type: CFStringRef,
            level: u32,
            name: CFStringRef,
            id: *mut u32,
        ) -> i32;
        pub fn IOPMAssertionRelease(id: u32) -> i32;
    }

    /// UTF-8 の文字列から CFString を作る（呼び出し側が CFRelease する。作れなければ null）。
    pub fn cf_string(s: &std::ffi::CStr) -> CFStringRef {
        // SAFETY: s は NUL で終わる UTF-8。
        unsafe {
            CFStringCreateWithCString(std::ptr::null(), s.as_ptr(), K_CF_STRING_ENCODING_UTF8)
        }
    }
}

#[cfg(target_os = "macos")]
impl PowerRequest {
    fn acquire() -> Option<Self> {
        use iokit::*;
        // システムのアイドルスリープだけを止める（kIOPMAssertPreventUserIdleSystemSleep）。
        let kind = cf_string(c"PreventUserIdleSystemSleep");
        let name = cf_string(c"GenzoParis: 書き出し中");
        let mut id = 0u32;
        let result = if kind.is_null() || name.is_null() {
            -1
        } else {
            // SAFETY: kind・name は上で作った CFString。
            unsafe { IOPMAssertionCreateWithName(kind, K_IOPM_ASSERTION_LEVEL_ON, name, &mut id) }
        };
        for s in [kind, name] {
            if !s.is_null() {
                // SAFETY: 上で作った CFString を 1 回だけ解放する。
                unsafe { CFRelease(s) };
            }
        }
        if result != 0 {
            tracing::warn!(code = result, "スリープしない要求を出せない");
            return None;
        }
        Some(Self { id })
    }
}

#[cfg(target_os = "macos")]
impl Drop for PowerRequest {
    fn drop(&mut self) {
        // SAFETY: id は acquire で作り、まだ外していない要求。
        unsafe { iokit::IOPMAssertionRelease(self.id) };
    }
}

/// Windows・macOS 以外では何もしない（設定は保存するが、スリープは止めない）。
#[cfg(not(any(windows, target_os = "macos")))]
impl PowerRequest {
    fn acquire() -> Option<Self> {
        tracing::info!("この OS では、書き出しの間にスリープを止められない");
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use genzo_api::JobState;

    fn progress(job_id: u64, kind: JobKind) -> Event {
        Event::JobProgress {
            job_id,
            kind,
            stage: None,
            item: None,
            done: 0,
            total: 3,
        }
    }

    fn finished(job_id: u64, kind: JobKind) -> Event {
        Event::JobFinished {
            job_id,
            kind,
            state: JobState::Succeeded,
            message: None,
        }
    }

    /// 有効なら、書き出しが 1 つでもある間だけ止める（書き出し以外のジョブでは止めない）。
    #[cfg(any(windows, target_os = "macos"))]
    #[test]
    fn holds_only_while_an_export_runs_and_it_is_enabled() {
        let k = KeepAwake::default();
        k.on_event(&progress(1, JobKind::Export));
        assert!(!k.is_active(), "無効なら止めない");
        k.set_enabled(true);
        assert!(
            k.is_active(),
            "有効にしたら、実行中の書き出しのためにすぐ止める"
        );
        k.on_event(&progress(2, JobKind::Export));
        k.on_event(&progress(9, JobKind::Import));
        k.on_event(&finished(1, JobKind::Export));
        assert!(k.is_active(), "書き出しが残っている");
        k.on_event(&finished(2, JobKind::Export));
        assert!(!k.is_active(), "書き出しが終わったら外す");
        k.on_event(&progress(3, JobKind::Export));
        assert!(k.is_active());
        k.clear();
        assert!(!k.is_active(), "カタログを閉じたら外す");
        k.on_event(&progress(4, JobKind::Export));
        k.set_enabled(false);
        assert!(!k.is_active(), "無効にしたら外す");
    }

    #[test]
    fn other_jobs_do_not_hold() {
        let k = KeepAwake::default();
        k.set_enabled(true);
        k.on_event(&progress(9, JobKind::Import));
        assert!(!k.is_active());
    }
}
