//! Atomic root-session FIFO. Strict requests run alone. Two explicitly compatible
//! Codex HTTP requests may overlap on one reserved account, with ordinary leases.
//! Queue updates and token transfers run under one shard lock, never a node lock.
use compact_str::CompactString;
use dashmap::DashMap;
use dashmap::mapref::entry::{Entry, OccupiedEntry};
use scheduler_proto::{GateTimeout, NodeKey, ScheduleError, ScopedSessionKey};
use std::collections::VecDeque;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use tokio::sync::oneshot;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Hash)]
pub struct GateToken(pub u64);

#[derive(Clone, Debug)]
pub struct Lane {
    pub owner: CompactString,
    pub id: CompactString,
}

impl Lane {
    fn compatible(&self, other: &Lane) -> bool {
        self.owner == other.owner
            && if self.id == "cache" || other.id == "cache" {
                self.id == other.id
            } else {
                self.id != other.id
            }
    }
}

pub type AccountHome = (NodeKey, CompactString);

struct Grant {
    token: GateToken,
    home: Option<AccountHome>,
}
struct GateWaiter {
    waiter_id: u64,
    tx: oneshot::Sender<Grant>,
    lane: Option<Lane>,
    ready: bool,
}
#[derive(Default)]
pub struct SessionGateState {
    holder: Option<GateToken>,
    lane: Option<Lane>,
    home: Option<AccountHome>,
    sibling: Option<GateToken>,
    waiters: VecDeque<GateWaiter>,
}

#[derive(Debug, Default)]
pub struct SessionGateMetrics {
    pub reject_in_flight: AtomicU64,
    pub reject_queue_full: AtomicU64,
    pub reject_timeout: AtomicU64,
}

pub struct SessionGateTable {
    gates: DashMap<ScopedSessionKey, SessionGateState>,
    next_token: AtomicU64,
    next_waiter_id: AtomicU64,
    pub metrics: SessionGateMetrics,
}

impl Default for SessionGateTable {
    fn default() -> Self {
        Self::new()
    }
}

impl SessionGateTable {
    pub fn new() -> Self {
        Self {
            gates: DashMap::new(),
            next_token: AtomicU64::new(1),
            next_waiter_id: AtomicU64::new(1),
            metrics: SessionGateMetrics::default(),
        }
    }

    #[inline]
    fn alloc_token(&self) -> GateToken {
        GateToken(self.next_token.fetch_add(1, Ordering::Relaxed))
    }

    #[inline]
    fn alloc_waiter_id(&self) -> u64 {
        self.next_waiter_id.fetch_add(1, Ordering::Relaxed)
    }

    /// Read-only peek for `/explain` dry-run; never blocks or mutates state.
    pub fn peek(&self, key: &ScopedSessionKey) -> (bool, usize) {
        match self.gates.get(key) {
            Some(entry) => (
                entry.holder.is_some() || entry.sibling.is_some(),
                entry.waiters.len(),
            ),
            None => (false, 0),
        }
    }

    pub fn active_count(&self) -> usize {
        self.gates.len()
    }

    /// Acquire exclusive single-session gate in strict FIFO order.
    pub async fn acquire(
        self: &Arc<Self>,
        key: &ScopedSessionKey,
        no_queue: bool,
        queue_max: u32,
        timeout_ms: u64,
    ) -> Result<GateHoldGuard, ScheduleError> {
        self.acquire_lane(key, no_queue, queue_max, timeout_ms, None)
            .await
    }

    pub async fn acquire_lane(
        self: &Arc<Self>,
        key: &ScopedSessionKey,
        no_queue: bool,
        queue_max: u32,
        timeout_ms: u64,
        lane: Option<Lane>,
    ) -> Result<GateHoldGuard, ScheduleError> {
        let delay = lane.as_ref().is_some_and(|l| l.id == "cache");
        let waiter = {
            match self.gates.entry(key.clone()) {
                Entry::Vacant(v) => {
                    let token = self.alloc_token();
                    v.insert(SessionGateState {
                        holder: Some(token),
                        lane,
                        ..Default::default()
                    });
                    return Ok(GateHoldGuard::new(self.clone(), key.clone(), token, None));
                }
                Entry::Occupied(mut occ) => {
                    if no_queue {
                        self.metrics
                            .reject_in_flight
                            .fetch_add(1, Ordering::Relaxed);
                        return Err(ScheduleError::SessionInFlight);
                    }
                    if occ.get().waiters.len() >= queue_max as usize {
                        self.metrics
                            .reject_queue_full
                            .fetch_add(1, Ordering::Relaxed);
                        return Err(ScheduleError::SessionQueueFull);
                    }
                    let (waiter, guard) = self.make_waiter(key, lane, !delay);
                    occ.get_mut().waiters.push_back(waiter);
                    self.dispatch(occ);
                    guard
                }
            }
        };
        self.wait(waiter, timeout_ms, delay, None).await
    }

    fn make_waiter(
        self: &Arc<Self>,
        key: &ScopedSessionKey,
        lane: Option<Lane>,
        ready: bool,
    ) -> (GateWaiter, SessionWaitGuard) {
        let waiter_id = self.alloc_waiter_id();
        let (tx, rx) = oneshot::channel();
        (
            GateWaiter {
                waiter_id,
                tx,
                lane,
                ready,
            },
            SessionWaitGuard {
                table: self.clone(),
                gate_key: key.clone(),
                waiter_id,
                rx,
                completed: false,
            },
        )
    }

    async fn wait(
        self: &Arc<Self>,
        mut guard: SessionWaitGuard,
        timeout_ms: u64,
        delay: bool,
        sibling_rejection: Option<scheduler_proto::SiblingRejection>,
    ) -> Result<GateHoldGuard, ScheduleError> {
        let deadline = tokio::time::Instant::now() + Duration::from_millis(timeout_ms);
        let grant = tokio::select! {
            biased;
            g = &mut guard.rx => g.ok(),
            _ = tokio::time::sleep_until(deadline) => None,
            _ = tokio::time::sleep(Duration::from_secs(2)), if delay => {
                if let Entry::Occupied(mut occ) = self.gates.entry(guard.gate_key.clone()) {
                    if let Some(w) = occ.get_mut().waiters.iter_mut().find(|w| w.waiter_id == guard.waiter_id) {
                        w.ready = true;
                    }
                    self.dispatch(occ);
                }
                tokio::time::timeout_at(deadline, &mut guard.rx).await.ok().and_then(Result::ok)
            }
        };
        if let Some(g) = grant {
            guard.completed = true;
            Ok(GateHoldGuard::new(
                self.clone(),
                guard.gate_key.clone(),
                g.token,
                g.home,
            ))
        } else {
            self.metrics.reject_timeout.fetch_add(1, Ordering::Relaxed);
            // Snapshot under the same shard lock used by dispatch. A grant can race
            // the timer; report that race explicitly rather than invent a blocker.
            let mut d = GateTimeout {
                head_blocker: "state_changed".into(),
                queue_depth: 0,
                waiters_ahead: None,
                sibling_rejection,
            };
            if let Some(s) = self.gates.get(&guard.gate_key) {
                d.queue_depth = s.waiters.len();
                d.waiters_ahead = s
                    .waiters
                    .iter()
                    .position(|w| w.waiter_id == guard.waiter_id);
                if d.waiters_ahead.is_some() {
                    if let Some(head) = s.waiters.front() {
                        let reason = if s.sibling.is_some() {
                            "sibling_busy"
                        } else if s.holder.is_none() {
                            "state_changed"
                        } else if !head.ready && head.lane.as_ref().is_some_and(|l| l.id == "cache")
                        {
                            "cache_grace"
                        } else {
                            match (&s.lane, &head.lane) {
                                (_, None) => "strict_waiter",
                                (None, _) => "strict_holder",
                                (Some(a), Some(b)) if a.owner != b.owner => "different_owner",
                                (Some(a), Some(b)) if !a.compatible(b) => {
                                    if a.id == b.id {
                                        "same_lane"
                                    } else {
                                        "incompatible_lane"
                                    }
                                }
                                _ if s.home.is_none() => "home_not_published",
                                _ => "state_changed",
                            }
                        };
                        d.head_blocker = reason.into();
                    }
                }
            }
            Err(ScheduleError::SessionQueueTimeout(d))
        }
    }

    // The tentative sibling could not reserve the primary's node. Restore its
    // original position ahead of later arrivals, using the remaining deadline.
    pub async fn wait_exclusive(
        self: &Arc<Self>,
        mut g: GateHoldGuard,
        timeout_ms: u64,
        rejection: scheduler_proto::SiblingRejection,
    ) -> Result<GateHoldGuard, ScheduleError> {
        let (waiter, guard) = self.make_waiter(&g.gate_key, None, false);
        if let Entry::Occupied(mut occ) = self.gates.entry(g.gate_key.clone()) {
            debug_assert_eq!(occ.get().sibling, Some(g.token));
            occ.get_mut().waiters.push_front(waiter);
            occ.get_mut().sibling = None;
            g.armed = false;
            self.dispatch(occ);
        }
        self.wait(guard, timeout_ms, false, Some(rejection)).await
    }

    fn dispatch(&self, mut occ: OccupiedEntry<'_, ScopedSessionKey, SessionGateState>) {
        let s = occ.get_mut();
        while s.sibling.is_none() {
            let Some(head) = s.waiters.front() else { break };
            let home = if s.holder.is_none() {
                None
            } else if head.ready
                && s.lane
                    .as_ref()
                    .zip(head.lane.as_ref())
                    .is_some_and(|(a, b)| a.compatible(b))
            {
                let Some(home) = s.home.clone() else { break };
                Some(home)
            } else {
                break;
            };
            let w = s.waiters.pop_front().unwrap();
            let token = self.alloc_token();
            let sibling = home.is_some();
            if w.tx.send(Grant { token, home }).is_err() {
                continue;
            }
            if sibling {
                s.sibling = Some(token);
            } else {
                s.holder = Some(token);
                s.lane = w.lane;
                s.home = None;
            }
        }
        if s.holder.is_none() && s.sibling.is_none() && s.waiters.is_empty() {
            occ.remove();
        }
    }

    pub fn publish_home(
        &self,
        key: &ScopedSessionKey,
        token: GateToken,
        home: &AccountHome,
    ) -> bool {
        if let Entry::Occupied(mut occ) = self.gates.entry(key.clone()) {
            if occ.get().holder == Some(token) && occ.get().lane.is_some() {
                occ.get_mut().home = Some(home.clone());
                self.dispatch(occ);
                return true;
            }
        }
        false
    }

    fn release_locked(
        &self,
        mut occ: OccupiedEntry<'_, ScopedSessionKey, SessionGateState>,
        token: GateToken,
    ) {
        let s = occ.get_mut();
        if s.holder == Some(token) {
            s.holder = None;
            s.lane = None;
            s.home = None;
        } else if s.sibling == Some(token) {
            s.sibling = None;
        } else {
            return;
        }
        self.dispatch(occ);
    }

    pub fn release(&self, key: &ScopedSessionKey, token: GateToken) {
        if let Entry::Occupied(occ) = self.gates.entry(key.clone()) {
            self.release_locked(occ, token);
        }
    }

    // A shared grant may never move to another node. Atomically close the
    // primary to new siblings before switching away from its reserved home.
    pub fn can_switch(&self, key: &ScopedSessionKey, token: GateToken) -> bool {
        if let Some(mut s) = self.gates.get_mut(key) {
            if s.holder != Some(token) || s.sibling.is_some() {
                return false;
            }
            s.home = None;
            s.lane = None;
            return true;
        }
        false
    }

    /// Re-arm a `GateHoldGuard` from an immutable `(gate_key, gate_token)` extracted from
    /// an `ActiveLease` during `/schedule/switch` (never releases the gate!).
    pub fn rearm_guard(
        self: &Arc<Self>,
        gate_key: ScopedSessionKey,
        token: GateToken,
    ) -> GateHoldGuard {
        GateHoldGuard::new(Arc::clone(self), gate_key, token, None)
    }
}

/// RAII guard for an active gate holder prior to committing into `ActiveLease`.
/// Automatically releases the gate if planning fails, errors, or the request future is aborted.
pub struct GateHoldGuard {
    table: Arc<SessionGateTable>,
    gate_key: ScopedSessionKey,
    token: GateToken,
    pub sibling_home: Option<AccountHome>,
    armed: bool,
}

impl GateHoldGuard {
    fn new(
        table: Arc<SessionGateTable>,
        gate_key: ScopedSessionKey,
        token: GateToken,
        sibling_home: Option<AccountHome>,
    ) -> Self {
        Self {
            table,
            gate_key,
            token,
            sibling_home,
            armed: true,
        }
    }

    pub fn gate_key(&self) -> &ScopedSessionKey {
        &self.gate_key
    }

    pub fn token(&self) -> GateToken {
        self.token
    }

    /// Disarm RAII drop and transfer immutable ownership into `ActiveLease`.
    pub fn disarm_into_parts(mut self) -> (ScopedSessionKey, GateToken) {
        self.armed = false;
        (self.gate_key.clone(), self.token)
    }
}

impl Drop for GateHoldGuard {
    fn drop(&mut self) {
        if self.armed {
            self.armed = false;
            self.table.release(&self.gate_key, self.token);
        }
    }
}

/// RAII cancellation guard for a queued FIFO waiter.
/// Guarantees zero deadlocks and zero lost wakeups on timeout or HTTP client abort.
struct SessionWaitGuard {
    table: Arc<SessionGateTable>,
    gate_key: ScopedSessionKey,
    waiter_id: u64,
    rx: oneshot::Receiver<Grant>,
    completed: bool,
}

impl Drop for SessionWaitGuard {
    fn drop(&mut self) {
        if self.completed {
            return;
        }
        // 1. Close `rx` BEFORE taking the shard lock so any concurrent releaser sees send failure
        //    and skips us, while preserving any token ALREADY sent before `close()`.
        self.rx.close();

        // 2. Enter the exact same DashMap shard lock.
        if let Entry::Occupied(mut occ) = self.table.gates.entry(self.gate_key.clone()) {
            let state = occ.get_mut();
            if let Some(pos) = state
                .waiters
                .iter()
                .position(|w| w.waiter_id == self.waiter_id)
            {
                state.waiters.remove(pos);
                self.table.dispatch(occ);
            } else if let Ok(tok) = self.rx.try_recv() {
                // Race fallback: previous holder already popped us and handed off `tok` before
                // `rx.close()`. Relay `tok` directly to the next FIFO waiter (or remove if empty)
                // within this exact same `OccupiedEntry` shard lock!
                self.table.release_locked(occ, tok.token);
            }
        }
    }
}
