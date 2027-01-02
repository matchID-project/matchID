use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use serde::Serialize;

use crate::circuit::{CircuitStateLabel, QueueShedReason};
use crate::comparator::{OrderKind, Verdict};

/// Compteurs atomiques sans verrou alignés sur v6.1 § 4.2, § 5 point 5 et R3.
/// Aucune empreinte utilisateur, requête ou UID n'est stockée ni exposée ici.
#[derive(Default)]
pub struct Metrics {
    pub requests_a_total: AtomicU64,
    pub routes_refused_total: AtomicU64,
    pub copy_candidates: AtomicU64,
    pub copy_sampled: AtomicU64,
    pub copy_refused_route: AtomicU64,
    pub copy_admitted: AtomicU64,
    pub copy_completed: AtomicU64,
    pub copy_inflight: AtomicU64,
    pub copy_inflight_peak: AtomicU64,
    pub copy_rejected_circuit: AtomicU64,
    pub shed_y_permits: AtomicU64,
    pub shed_y_buffers: AtomicU64,
    pub shed_y_size: AtomicU64,
    pub shed_surch_queue: AtomicU64,
    pub shed_surch_queue_full: AtomicU64,
    pub shed_surch_queue_bytes: AtomicU64,
    pub shed_surch_queue_wait: AtomicU64,
    pub shed_surch_memory: AtomicU64,
    pub b_errors_connect: AtomicU64,
    pub b_errors_timeout: AtomicU64,
    pub b_errors_5xx: AtomicU64,
    pub b_errors_invalid_body: AtomicU64,
    // Comparateur § 5 : paires comparées et verdicts par classe (compteurs seuls,
    // aucune empreinte ni donnée personnelle — § 5.4/§ 5.5).
    pub pairs_total: AtomicU64,
    pub pairs_comparable: AtomicU64,
    pub verdict_conformant: AtomicU64,
    pub verdict_total: AtomicU64,
    pub verdict_persons: AtomicU64,
    pub verdict_order_strict: AtomicU64,
    pub verdict_order_tie: AtomicU64,
    pub verdict_score: AtomicU64,
    pub verdict_aggregate: AtomicU64,
    pub verdict_indecisive: AtomicU64,
    // Bouton 0 % du socle (§ 8.2 local) : transitions explicites arrêt/reprise.
    pub copy_stop_total: AtomicU64,
    pub copy_resume_total: AtomicU64,
    pub copy_resume_rejected: AtomicU64,
    pub copy_stopped: AtomicBool,
}

#[derive(Debug, Clone, Serialize)]
pub struct MetricsSnapshot {
    pub requests_a_total: u64,
    pub routes_refused_total: u64,
    pub copy_candidates: u64,
    pub copy_sampled: u64,
    pub copy_refused_route: u64,
    pub copy_admitted: u64,
    pub copy_completed: u64,
    pub copy_inflight: u64,
    pub copy_inflight_peak: u64,
    pub copy_rejected_circuit: u64,
    pub shed_y_permits: u64,
    pub shed_y_buffers: u64,
    pub shed_y_size: u64,
    pub shed_surch_queue: u64,
    pub shed_surch_queue_full: u64,
    pub shed_surch_queue_bytes: u64,
    pub shed_surch_queue_wait: u64,
    pub shed_surch_memory: u64,
    pub b_errors_connect: u64,
    pub b_errors_timeout: u64,
    pub b_errors_5xx: u64,
    pub b_errors_invalid_body: u64,
    pub pairs_total: u64,
    pub pairs_comparable: u64,
    pub verdict_conformant: u64,
    pub verdict_total: u64,
    pub verdict_persons: u64,
    pub verdict_order_strict: u64,
    pub verdict_order_tie: u64,
    pub verdict_score: u64,
    pub verdict_aggregate: u64,
    pub verdict_indecisive: u64,
    /// Taux de paires comparables (§ 5 point 5) : `pairs_comparable / copy_sampled`
    /// en millièmes (0..=1000), 0 si aucune copie tirée.
    pub comparable_ratio_permille: u64,
    pub copy_stop_total: u64,
    pub copy_resume_total: u64,
    pub copy_resume_rejected: u64,
    pub copy_stopped: bool,
    pub copy_percent: u8,
    pub generation: u64,
    pub circuit_state: CircuitStateLabel,
    pub circuit_open_transitions: u64,
}

impl Metrics {
    pub fn record_inflight_enter(&self) {
        let current = self.copy_inflight.fetch_add(1, Ordering::Relaxed) + 1;
        let mut peak = self.copy_inflight_peak.load(Ordering::Relaxed);
        while current > peak {
            match self.copy_inflight_peak.compare_exchange_weak(
                peak,
                current,
                Ordering::Relaxed,
                Ordering::Relaxed,
            ) {
                Ok(_) => break,
                Err(actual) => peak = actual,
            }
        }
    }

    pub fn record_inflight_exit(&self) {
        self.copy_inflight.fetch_sub(1, Ordering::Relaxed);
    }

    pub fn record_surch_queue_shed(&self, reason: QueueShedReason) {
        self.shed_surch_queue.fetch_add(1, Ordering::Relaxed);
        match reason {
            QueueShedReason::QueueFull => {
                self.shed_surch_queue_full.fetch_add(1, Ordering::Relaxed);
            }
            QueueShedReason::QueueBytes => {
                self.shed_surch_queue_bytes.fetch_add(1, Ordering::Relaxed);
            }
            QueueShedReason::QueueWait => {
                self.shed_surch_queue_wait.fetch_add(1, Ordering::Relaxed);
            }
        }
    }

    /// Enregistre le verdict d'une paire comparée par le comparateur § 5.
    /// Une paire est « comparable » si le verdict est déterministe (conforme ou
    /// divergence qualifiée) ; les indécis restent au dénominateur via `copy_sampled`.
    pub fn record_pair(&self, verdict: Verdict) {
        self.pairs_total.fetch_add(1, Ordering::Relaxed);
        match verdict {
            Verdict::Conformant => {
                self.pairs_comparable.fetch_add(1, Ordering::Relaxed);
                self.verdict_conformant.fetch_add(1, Ordering::Relaxed);
            }
            Verdict::Total => {
                self.pairs_comparable.fetch_add(1, Ordering::Relaxed);
                self.verdict_total.fetch_add(1, Ordering::Relaxed);
            }
            Verdict::Persons => {
                self.pairs_comparable.fetch_add(1, Ordering::Relaxed);
                self.verdict_persons.fetch_add(1, Ordering::Relaxed);
            }
            Verdict::Order(kind) => {
                self.pairs_comparable.fetch_add(1, Ordering::Relaxed);
                match kind {
                    OrderKind::Strict => {
                        self.verdict_order_strict.fetch_add(1, Ordering::Relaxed);
                    }
                    OrderKind::TiePermutation => {
                        self.verdict_order_tie.fetch_add(1, Ordering::Relaxed);
                    }
                }
            }
            Verdict::Score => {
                self.pairs_comparable.fetch_add(1, Ordering::Relaxed);
                self.verdict_score.fetch_add(1, Ordering::Relaxed);
            }
            Verdict::Aggregate => {
                self.pairs_comparable.fetch_add(1, Ordering::Relaxed);
                self.verdict_aggregate.fetch_add(1, Ordering::Relaxed);
            }
            Verdict::Indecisive => {
                self.verdict_indecisive.fetch_add(1, Ordering::Relaxed);
            }
        }
    }

    pub fn snapshot(
        &self,
        copy_percent: u8,
        generation: u64,
        circuit_state: CircuitStateLabel,
        circuit_open_transitions: u64,
    ) -> MetricsSnapshot {
        MetricsSnapshot {
            requests_a_total: self.requests_a_total.load(Ordering::Relaxed),
            routes_refused_total: self.routes_refused_total.load(Ordering::Relaxed),
            copy_candidates: self.copy_candidates.load(Ordering::Relaxed),
            copy_sampled: self.copy_sampled.load(Ordering::Relaxed),
            copy_refused_route: self.copy_refused_route.load(Ordering::Relaxed),
            copy_admitted: self.copy_admitted.load(Ordering::Relaxed),
            copy_completed: self.copy_completed.load(Ordering::Relaxed),
            copy_inflight: self.copy_inflight.load(Ordering::Relaxed),
            copy_inflight_peak: self.copy_inflight_peak.load(Ordering::Relaxed),
            copy_rejected_circuit: self.copy_rejected_circuit.load(Ordering::Relaxed),
            shed_y_permits: self.shed_y_permits.load(Ordering::Relaxed),
            shed_y_buffers: self.shed_y_buffers.load(Ordering::Relaxed),
            shed_y_size: self.shed_y_size.load(Ordering::Relaxed),
            shed_surch_queue: self.shed_surch_queue.load(Ordering::Relaxed),
            shed_surch_queue_full: self.shed_surch_queue_full.load(Ordering::Relaxed),
            shed_surch_queue_bytes: self.shed_surch_queue_bytes.load(Ordering::Relaxed),
            shed_surch_queue_wait: self.shed_surch_queue_wait.load(Ordering::Relaxed),
            shed_surch_memory: self.shed_surch_memory.load(Ordering::Relaxed),
            b_errors_connect: self.b_errors_connect.load(Ordering::Relaxed),
            b_errors_timeout: self.b_errors_timeout.load(Ordering::Relaxed),
            b_errors_5xx: self.b_errors_5xx.load(Ordering::Relaxed),
            b_errors_invalid_body: self.b_errors_invalid_body.load(Ordering::Relaxed),
            pairs_total: self.pairs_total.load(Ordering::Relaxed),
            pairs_comparable: self.pairs_comparable.load(Ordering::Relaxed),
            verdict_conformant: self.verdict_conformant.load(Ordering::Relaxed),
            verdict_total: self.verdict_total.load(Ordering::Relaxed),
            verdict_persons: self.verdict_persons.load(Ordering::Relaxed),
            verdict_order_strict: self.verdict_order_strict.load(Ordering::Relaxed),
            verdict_order_tie: self.verdict_order_tie.load(Ordering::Relaxed),
            verdict_score: self.verdict_score.load(Ordering::Relaxed),
            verdict_aggregate: self.verdict_aggregate.load(Ordering::Relaxed),
            verdict_indecisive: self.verdict_indecisive.load(Ordering::Relaxed),
            comparable_ratio_permille: {
                let sampled = self.copy_sampled.load(Ordering::Relaxed);
                self.pairs_comparable
                    .load(Ordering::Relaxed)
                    .checked_mul(1000)
                    .and_then(|n| n.checked_div(sampled))
                    .unwrap_or(0)
                    .min(1000)
            },
            copy_stop_total: self.copy_stop_total.load(Ordering::Relaxed),
            copy_resume_total: self.copy_resume_total.load(Ordering::Relaxed),
            copy_resume_rejected: self.copy_resume_rejected.load(Ordering::Relaxed),
            copy_stopped: self.copy_stopped.load(Ordering::Relaxed),
            copy_percent,
            generation,
            circuit_state,
            circuit_open_transitions,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn order_kinds_have_separate_counters() {
        let metrics = Metrics::default();
        metrics.record_pair(Verdict::Order(OrderKind::Strict));
        metrics.record_pair(Verdict::Order(OrderKind::Strict));
        metrics.record_pair(Verdict::Order(OrderKind::TiePermutation));
        metrics.record_pair(Verdict::Score);
        metrics.record_pair(Verdict::Conformant);
        metrics.record_pair(Verdict::Indecisive);

        let snap = metrics.snapshot(0, 1, CircuitStateLabel::Closed, 0);
        assert_eq!(snap.verdict_order_strict, 2);
        assert_eq!(snap.verdict_order_tie, 1);
        assert_eq!(snap.verdict_score, 1);
        assert_eq!(snap.verdict_conformant, 1);
        assert_eq!(snap.verdict_indecisive, 1);
        assert_eq!(snap.pairs_total, 6);
        assert_eq!(snap.pairs_comparable, 5);
    }
}
