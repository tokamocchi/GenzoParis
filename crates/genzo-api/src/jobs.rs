//! コア API のジョブ（バックグラウンドの処理。04 の 6.1 節、SYS-02）の登録と進捗。
//!
//! genzo-jobs のスケジューラで実行し、状態・進捗・結果をここに記録する。UI へはイベント
//! （[`crate::Event::JobProgress`]・[`crate::Event::JobFinished`]）で知らせ、結果は
//! [`crate::Core::job`]・[`crate::Core::wait_job`] で取れる。

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use genzo_jobs::{CancellationToken, JobHandle};
use parking_lot::{Condvar, Mutex};

use crate::core::Inner;
use crate::error::ApiError;
use crate::events::Event;
use crate::types::{JobInfo, JobKind, JobResult, JobStage, JobState};

/// 終わったジョブを、この件数まで覚えておく（**仮置き**: 256。UI が結果を取りに来るまで残す）。
const FINISHED_JOBS_KEPT: usize = 256;

/// 終わったかを確かめる間隔（結果の通知を待つ間に、実行されずに終わったジョブも見つけるため）。
const WAIT_POLL: Duration = Duration::from_millis(50);

struct Entry {
    kind: JobKind,
    state: JobState,
    stage: Option<JobStage>,
    item: Option<String>,
    done: u64,
    total: u64,
    result: Option<JobResult>,
    error: Option<crate::error::ErrorInfo>,
    token: CancellationToken,
    handle: Option<JobHandle<()>>,
}

impl Entry {
    fn info(&self, job_id: u64) -> JobInfo {
        JobInfo {
            job_id,
            kind: self.kind,
            state: self.state,
            stage: self.stage,
            item: self.item.clone(),
            done: self.done,
            total: self.total,
            result: self.result.clone(),
            error: self.error.clone(),
        }
    }
}

/// ジョブの記録。
#[derive(Default)]
pub(crate) struct JobRegistry {
    next: AtomicU64,
    entries: Mutex<HashMap<u64, Entry>>,
    finished_order: Mutex<Vec<u64>>,
    changed: Condvar,
}

impl JobRegistry {
    /// 新しいジョブを記録する（実行中）。
    fn register(&self, kind: JobKind, token: CancellationToken) -> u64 {
        let id = self.next.fetch_add(1, Ordering::Relaxed) + 1;
        self.entries.lock().insert(
            id,
            Entry {
                kind,
                state: JobState::Running,
                stage: None,
                item: None,
                done: 0,
                total: 0,
                result: None,
                error: None,
                token,
                handle: None,
            },
        );
        id
    }

    fn set_handle(&self, id: u64, handle: JobHandle<()>) {
        if let Some(e) = self.entries.lock().get_mut(&id) {
            e.handle = Some(handle);
        }
    }

    /// 進捗を記録する。記録したら `true`（終わったジョブには記録しない）。
    fn progress(
        &self,
        id: u64,
        stage: Option<JobStage>,
        item: Option<&str>,
        done: u64,
        total: u64,
    ) -> Option<JobKind> {
        let mut entries = self.entries.lock();
        let e = entries.get_mut(&id)?;
        if e.state.is_finished() {
            return None;
        }
        e.stage = stage;
        e.item = item.map(str::to_owned);
        e.done = done;
        e.total = total;
        Some(e.kind)
    }

    /// 終わった状態を記録する。
    fn finish(
        &self,
        id: u64,
        state: JobState,
        result: Option<JobResult>,
        error: Option<crate::error::ErrorInfo>,
    ) -> Option<JobKind> {
        let kind = {
            let mut entries = self.entries.lock();
            let e = entries.get_mut(&id)?;
            if e.state.is_finished() {
                return None;
            }
            e.state = state;
            e.result = result;
            e.error = error;
            e.handle = None;
            e.kind
        };
        let mut order = self.finished_order.lock();
        order.push(id);
        if order.len() > FINISHED_JOBS_KEPT {
            let drop_n = order.len() - FINISHED_JOBS_KEPT;
            let mut entries = self.entries.lock();
            for old in order.drain(..drop_n) {
                entries.remove(&old);
            }
        }
        drop(order);
        self.changed.notify_all();
        Some(kind)
    }

    /// ジョブの情報。
    pub(crate) fn info(&self, id: u64) -> Option<JobInfo> {
        self.entries.lock().get(&id).map(|e| e.info(id))
    }

    /// ジョブを取り消す。見つからなければ `false`。
    ///
    /// キューで待っているジョブは、取り消しのコールバックの中でスケジューラが実行せずに終える（クロージャが
    /// 呼ばれないので、記録と `JobFinished` はここでは送られない）。呼び出し側は続けて
    /// [`JobRegistry::reap_unrun`] を呼ぶこと（[`crate::Core::cancel_job`]）。
    pub(crate) fn cancel(&self, id: u64) -> bool {
        // 取り消しのコールバックは同期的に実行されるので、記録のロックの外で取り消す。
        let token = match self.entries.lock().get(&id) {
            Some(e) => e.token.clone(),
            None => return false,
        };
        token.cancel();
        true
    }

    /// 実行中のすべてのジョブを取り消す。
    pub(crate) fn cancel_all(&self) {
        for e in self.entries.lock().values() {
            if !e.state.is_finished() {
                e.token.cancel();
            }
        }
    }

    /// 種類が `kind` の、実行中（待っているものを含む）のジョブ（`except` を除く）があるか。
    pub(crate) fn is_running(&self, kind: JobKind, except: Option<u64>) -> bool {
        self.entries
            .lock()
            .iter()
            .any(|(id, e)| e.kind == kind && !e.state.is_finished() && Some(*id) != except)
    }

    /// 実行中のジョブの数。
    pub(crate) fn running_count(&self) -> usize {
        self.entries
            .lock()
            .values()
            .filter(|e| !e.state.is_finished())
            .count()
    }

    /// 実行されずに終わったジョブ（キューで待っている間の取り消し、スケジューラの終了など）を見つけて、
    /// 取り消しとして記録し、`JobFinished` を送る。
    pub(crate) fn reap_unrun(&self, inner: &Inner) {
        let mut lost = Vec::new();
        {
            let entries = self.entries.lock();
            for (id, e) in entries.iter() {
                if !e.state.is_finished() && e.handle.as_ref().is_some_and(JobHandle::is_finished) {
                    lost.push(*id);
                }
            }
        }
        for id in lost {
            self.finish_and_notify(inner, id, JobState::Cancelled, None, None);
        }
    }

    fn finish_and_notify(
        &self,
        inner: &Inner,
        id: u64,
        state: JobState,
        result: Option<JobResult>,
        error: Option<crate::error::ErrorInfo>,
    ) {
        let message = error.as_ref().map(|e| e.message.clone());
        if let Some(kind) = self.finish(id, state, result, error) {
            inner.events.emit(Event::JobFinished {
                job_id: id,
                kind,
                state,
                message,
            });
        }
    }

    /// ジョブが終わるまで待つ（`timeout` を過ぎたら、その時点の情報を返す）。
    pub(crate) fn wait(
        &self,
        inner: &Inner,
        id: u64,
        timeout: Option<Duration>,
    ) -> Option<JobInfo> {
        let deadline = timeout.and_then(|t| Instant::now().checked_add(t));
        loop {
            self.reap_unrun(inner);
            let mut entries = self.entries.lock();
            let info = entries.get(&id)?.info(id);
            if info.state.is_finished() {
                return Some(info);
            }
            let wait = match deadline {
                Some(d) => match d.checked_duration_since(Instant::now()) {
                    Some(rest) if !rest.is_zero() => rest.min(WAIT_POLL),
                    _ => return Some(info),
                },
                None => WAIT_POLL,
            };
            // finish は entries のロックを離してから知らせるので、ここで entries のロックを持ったまま
            // 待ってよい（知らせを失っても WAIT_POLL で確かめ直す）。
            self.changed.wait_for(&mut entries, wait);
        }
    }
}

/// 実行中のジョブの文脈（取り消しの確認と進捗の通知）。
pub(crate) struct JobCtx<'a> {
    pub id: u64,
    pub inner: &'a Arc<Inner>,
    token: &'a CancellationToken,
}

impl JobCtx<'_> {
    /// 取り消しトークン（ワーカー・パイプラインに渡す）。
    pub fn token(&self) -> &CancellationToken {
        self.token
    }

    /// 取り消されたか。
    pub fn is_cancelled(&self) -> bool {
        self.token.is_cancelled()
    }

    /// 進捗を知らせる（本体の処理）。
    pub fn progress(&self, done: u64, total: u64) {
        self.progress_stage(None, done, total);
    }

    /// 段階 `stage` の進捗を知らせる（`None` は本体の処理。[`JobStage`]）。
    pub fn progress_stage(&self, stage: Option<JobStage>, done: u64, total: u64) {
        self.progress_item(stage, None, done, total);
    }

    /// 段階 `stage` の進捗を、いま処理している（最後に処理した）もの `item`（取り込みではファイルの名前）と
    /// 一緒に知らせる。`item` は次に知らせるまで覚える（`None` で消す）。
    pub fn progress_item(
        &self,
        stage: Option<JobStage>,
        item: Option<&str>,
        done: u64,
        total: u64,
    ) {
        if let Some(kind) = self.inner.jobs.progress(self.id, stage, item, done, total) {
            self.inner.events.emit(Event::JobProgress {
                job_id: self.id,
                kind,
                stage,
                item: item.map(str::to_owned),
                done,
                total,
            });
        }
    }
}

impl JobResult {
    /// 取り消されて途中で終わった結果か。
    pub(crate) fn was_cancelled(&self) -> bool {
        match self {
            JobResult::Import(r) => r.cancelled,
            JobResult::Export(r) => r.cancelled,
            JobResult::HashFiles(r) => r.cancelled,
            JobResult::MoveFiles(r) => r.cancelled,
            JobResult::CheckMissing(r) => r.cancelled,
            JobResult::RelinkCandidates(r) => r.cancelled,
            JobResult::Composite(r) => r.cancelled,
            JobResult::AutoTone(r) => r.cancelled,
            JobResult::CullingAssist(r) => r.cancelled,
            _ => false,
        }
    }
}

/// ジョブを実行するスケジューラ（[`spawn_job_on`]）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum JobQueue {
    /// バックグラウンドのスケジューラ（取り込み・書き出し・プレビューの作り直しなど）。
    Background,
    /// ファイルの内容のハッシュの計算の 1 本のスレッド（[`Inner`] の `maintenance`。`identity` の doc）。
    Maintenance,
    /// 動画の再生用のファイルの作成の 1 本のスレッド（[`Inner`] の `video`。`playback` の doc）。
    Video,
}

/// ジョブの一覧に出るジョブ（[`spawn_job_on`]）を投入する優先度。
///
/// 写真ごとの L0 / L1 の作り直し（[`crate::previews`] の `schedule_regenerate`。一覧に出ない）は
/// [`PER_PHOTO_REGEN_PRIORITY`] で同じバックグラウンドのスケジューラに入る。同じ優先度だと先に頼んだものから
/// 動くので、現像設定をまとめて保存した後（一括の自動補正など）に取り込みを始めると、何百枚もの作り直しが
/// 終わるまで取り込みが「準備中…」のまま待っていた。利用者が始めて一覧で進み具合を見るジョブを、裏の作り直し
/// より先に動かす（作り直しは、空いた枠でそのまま続く）。
pub(crate) const LISTED_JOB_PRIORITY: genzo_jobs::Priority = genzo_jobs::Priority::P2;

/// 写真ごとの L0 / L1 の作り直しを、バックグラウンドのスケジューラに予約する優先度
/// （[`LISTED_JOB_PRIORITY`] の doc）。
pub(crate) const PER_PHOTO_REGEN_PRIORITY: genzo_jobs::Priority = genzo_jobs::Priority::P3;

/// ジョブを投入する（[`Inner`] のバックグラウンドのスケジューラ）。ジョブの ID を返す。
pub(crate) fn spawn_job<F>(inner: &Arc<Inner>, kind: JobKind, label: &str, run: F) -> u64
where
    F: FnOnce(&JobCtx<'_>) -> Result<JobResult, ApiError> + Send + 'static,
{
    spawn_job_on(inner, JobQueue::Background, kind, label, run)
}

/// ジョブを、`queue` のスケジューラに [`LISTED_JOB_PRIORITY`] で投入する。ジョブの ID を返す。
pub(crate) fn spawn_job_on<F>(
    inner: &Arc<Inner>,
    queue: JobQueue,
    kind: JobKind,
    label: &str,
    run: F,
) -> u64
where
    F: FnOnce(&JobCtx<'_>) -> Result<JobResult, ApiError> + Send + 'static,
{
    let token = CancellationToken::new();
    let id = inner.jobs.register(kind, token.clone());
    let weak = Arc::downgrade(inner);
    let scheduler = match queue {
        JobQueue::Background => &inner.background,
        JobQueue::Maintenance => &inner.maintenance,
        JobQueue::Video => &inner.video,
    };
    let handle = scheduler.submit_with(
        genzo_jobs::JobOptions::new(LISTED_JOB_PRIORITY)
            .parent(&token)
            .label(label),
        move |sctx| {
            let Some(inner) = weak.upgrade() else {
                return Ok(());
            };
            // スケジューラのトークンは、記録したトークン（取り消しの操作）の子なので、どちらの取り消し
            // （利用者の取り消し・スケジューラの終了）も届く。
            let job_token = sctx.token();
            let ctx = JobCtx {
                id,
                inner: &inner,
                token: job_token,
            };
            let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| run(&ctx)));
            let (state, result, error) = match outcome {
                Ok(Ok(result)) => {
                    let state = if result.was_cancelled() || job_token.is_cancelled() {
                        JobState::Cancelled
                    } else {
                        JobState::Succeeded
                    };
                    (state, Some(result), None)
                }
                Ok(Err(e)) if e.is_cancelled() => (JobState::Cancelled, None, Some(e.info())),
                Ok(Err(e)) => (JobState::Failed, None, Some(e.info())),
                Err(panic) => {
                    let message = panic
                        .downcast_ref::<&str>()
                        .map(|s| (*s).to_owned())
                        .or_else(|| panic.downcast_ref::<String>().cloned())
                        .unwrap_or_else(|| "不明".to_owned());
                    let e = ApiError::Internal(format!("ジョブがパニックしました: {message}"));
                    (JobState::Failed, None, Some(e.info()))
                }
            };
            inner
                .jobs
                .finish_and_notify(&inner, id, state, result, error);
            Ok(())
        },
    );
    inner.jobs.set_handle(id, handle);
    // 記録してからハンドルを入れるまでの間に取り消された（キューから実行されずに外れた）場合。
    if token.is_cancelled() {
        inner.jobs.reap_unrun(inner);
    }
    id
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registry_records_progress_and_results() {
        let r = JobRegistry::default();
        let id = r.register(JobKind::Import, CancellationToken::new());
        assert_eq!(r.info(id).unwrap().state, JobState::Running);
        assert_eq!(r.progress(id, None, None, 1, 4), Some(JobKind::Import));
        let info = r.info(id).unwrap();
        assert_eq!((info.done, info.total), (1, 4));
        assert_eq!((info.stage, info.item), (None, None));
        // 段階と処理中の名前は、次の進捗で置き換える（`None` で消す）。
        r.progress(id, Some(JobStage::Prepare), Some("DSC00001.ARW"), 2, 4);
        let info = r.info(id).unwrap();
        assert_eq!(info.stage, Some(JobStage::Prepare));
        assert_eq!(info.item.as_deref(), Some("DSC00001.ARW"));
        r.progress(id, None, None, 1, 4);
        let info = r.info(id).unwrap();
        assert_eq!((info.stage, info.item, info.done), (None, None, 1));
        assert_eq!(r.running_count(), 1);
        assert!(r.cancel(id));
        assert!(!r.cancel(id + 100));
        r.finish(id, JobState::Cancelled, None, None);
        assert_eq!(r.info(id).unwrap().state, JobState::Cancelled);
        // 終わった後の進捗・2 回目の終了は記録しない。
        assert!(r.progress(id, None, None, 2, 4).is_none());
        assert!(r.finish(id, JobState::Succeeded, None, None).is_none());
        assert_eq!(r.running_count(), 0);
    }

    #[test]
    fn listed_jobs_run_before_per_photo_regeneration() {
        // 一覧に出るジョブ（取り込みなど）は、先に予約された写真ごとの作り直しを待たない。
        assert!(LISTED_JOB_PRIORITY.rank() < PER_PHOTO_REGEN_PRIORITY.rank());
        let scheduler =
            genzo_jobs::Scheduler::new(genzo_jobs::SchedulerConfig::new(1, 1 << 30)).unwrap();
        let (release, gate) = std::sync::mpsc::channel::<()>();
        let order = Arc::new(Mutex::new(Vec::new()));
        // 1 本のスレッドを塞いでから、作り直し → 一覧に出るジョブの順に頼む。
        let blocker = scheduler.submit(PER_PHOTO_REGEN_PRIORITY, move |_| {
            let _ = gate.recv();
            Ok(())
        });
        let handles: Vec<_> = [
            ("regen", PER_PHOTO_REGEN_PRIORITY),
            ("import", LISTED_JOB_PRIORITY),
        ]
        .into_iter()
        .map(|(name, priority)| {
            let order = Arc::clone(&order);
            scheduler.submit(priority, move |_| {
                order.lock().push(name);
                Ok(())
            })
        })
        .collect();
        release.send(()).unwrap();
        blocker.wait().unwrap();
        for h in handles {
            h.wait().unwrap();
        }
        assert_eq!(*order.lock(), ["import", "regen"]);
    }

    #[test]
    fn old_finished_jobs_are_forgotten() {
        let r = JobRegistry::default();
        let ids: Vec<u64> = (0..FINISHED_JOBS_KEPT + 3)
            .map(|_| {
                let id = r.register(JobKind::Export, CancellationToken::new());
                r.finish(id, JobState::Succeeded, None, None);
                id
            })
            .collect();
        assert!(r.info(ids[0]).is_none());
        assert!(r.info(*ids.last().unwrap()).is_some());
    }
}
