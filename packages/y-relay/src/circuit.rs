use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Serialize;

/// Motif précis de délestage de capacité `surch` (`429 es_rejected_execution_exception`, R3).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QueueShedReason {
    QueueFull,
    QueueBytes,
    QueueWait,
}

/// État exposé du coupe-circuit B (sans aucun secret ni PII).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CircuitStateLabel {
    Closed,
    Open,
    HalfOpen,
    MemoryTripped,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AdmitOutcome {
    Admitted { is_probe: bool },
    RejectedOpen,
    RejectedHalfOpenBusy,
    RejectedMemoryTripped,
}

#[derive(Debug)]
enum State {
    Closed { consecutive_failures: u32 },
    Open { opened_until: Instant },
    HalfOpen { probe_in_flight: bool },
    MemoryTripped,
}

/// Coupe-circuit de panne B strictement séparé du délestage de capacité (v6.1 § 4.2 + R3) :
/// - `record_shed_queue` (`queue_full`, `queue_bytes`, `queue_wait`) N'INCÉMENTE JAMAIS
///   les échecs de panne et N'OUVRE JAMAIS le coupe-circuit.
/// - `record_fault` (connexion refusée, DNS/TCP, timeout > budget, 5xx, JSON invalide)
///   ouvre le coupe-circuit après `failure_threshold` (5) échecs consécutifs pendant
///   `open_duration` (30 s), puis laisse passer une sonde unique (*half-open*).
/// - `record_memory_trip` (`429 circuit_breaking_exception` / `memory_limit`) suspend
///   immédiatement les admissions jusqu'à réinitialisation explicite / redémarrage.
pub struct CircuitBreaker {
    failure_threshold: u32,
    open_duration: Duration,
    state: Mutex<State>,
    open_transitions: AtomicU64,
}

impl CircuitBreaker {
    pub fn new(failure_threshold: u32, open_duration: Duration) -> Self {
        Self {
            failure_threshold: failure_threshold.max(1),
            open_duration,
            state: Mutex::new(State::Closed {
                consecutive_failures: 0,
            }),
            open_transitions: AtomicU64::new(0),
        }
    }

    pub fn try_admit(&self) -> AdmitOutcome {
        self.try_admit_at(Instant::now())
    }

    pub fn try_admit_at(&self, now: Instant) -> AdmitOutcome {
        let mut st = self.state.lock().expect("circuit mutex poisoned");
        match *st {
            State::Closed { .. } => AdmitOutcome::Admitted { is_probe: false },
            State::Open { opened_until } => {
                if now >= opened_until {
                    *st = State::HalfOpen {
                        probe_in_flight: true,
                    };
                    AdmitOutcome::Admitted { is_probe: true }
                } else {
                    AdmitOutcome::RejectedOpen
                }
            }
            State::HalfOpen {
                probe_in_flight: true,
            } => AdmitOutcome::RejectedHalfOpenBusy,
            State::HalfOpen {
                probe_in_flight: false,
            } => {
                *st = State::HalfOpen {
                    probe_in_flight: true,
                };
                AdmitOutcome::Admitted { is_probe: true }
            }
            State::MemoryTripped => AdmitOutcome::RejectedMemoryTripped,
        }
    }

    pub fn record_success(&self) {
        let mut st = self.state.lock().expect("circuit mutex poisoned");
        if !matches!(*st, State::MemoryTripped) {
            *st = State::Closed {
                consecutive_failures: 0,
            };
        }
    }

    /// Délestage de file (`429 queue_full` / `queue_bytes` / `queue_wait`) :
    /// strictement hors coupe-circuit de panne (v6.1 § 4.2 + R3).
    pub fn record_shed_queue(&self) {
        let mut st = self.state.lock().expect("circuit mutex poisoned");
        if let State::HalfOpen { probe_in_flight } = &mut *st {
            // La sonde a reçu une réponse HTTP 429 de capacité valide :
            // libère le créneau sans comptabiliser d'échec ni rouvrir 30 s.
            *probe_in_flight = false;
        }
    }

    pub fn record_fault(&self) {
        self.record_fault_at(Instant::now());
    }

    pub fn record_fault_at(&self, now: Instant) {
        let mut st = self.state.lock().expect("circuit mutex poisoned");
        match *st {
            State::Closed {
                consecutive_failures,
            } => {
                let next = consecutive_failures.saturating_add(1);
                if next >= self.failure_threshold {
                    *st = State::Open {
                        opened_until: now + self.open_duration,
                    };
                    self.open_transitions.fetch_add(1, Ordering::Relaxed);
                } else {
                    *st = State::Closed {
                        consecutive_failures: next,
                    };
                }
            }
            State::HalfOpen { .. } => {
                *st = State::Open {
                    opened_until: now + self.open_duration,
                };
                self.open_transitions.fetch_add(1, Ordering::Relaxed);
            }
            State::Open { .. } | State::MemoryTripped => {}
        }
    }

    /// Déclencheur mémoire immédiat (`429 circuit_breaking_exception` / `memory_limit`, § 4.2).
    pub fn record_memory_trip(&self) {
        let mut st = self.state.lock().expect("circuit mutex poisoned");
        if !matches!(*st, State::MemoryTripped) {
            *st = State::MemoryTripped;
            self.open_transitions.fetch_add(1, Ordering::Relaxed);
        }
    }

    /// Relâche un créneau half-open si une tâche admise est annulée avant appel réseau.
    pub fn release_unused_probe(&self, is_probe: bool) {
        if !is_probe {
            return;
        }
        let mut st = self.state.lock().expect("circuit mutex poisoned");
        if let State::HalfOpen { probe_in_flight } = &mut *st {
            *probe_in_flight = false;
        }
    }

    pub fn state_label(&self) -> CircuitStateLabel {
        let st = self.state.lock().expect("circuit mutex poisoned");
        match *st {
            State::Closed { .. } => CircuitStateLabel::Closed,
            State::Open { .. } => CircuitStateLabel::Open,
            State::HalfOpen { .. } => CircuitStateLabel::HalfOpen,
            State::MemoryTripped => CircuitStateLabel::MemoryTripped,
        }
    }

    pub fn open_transitions(&self) -> u64 {
        self.open_transitions.load(Ordering::Relaxed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn queue_shed_never_trips_circuit_breaker() {
        let cb = CircuitBreaker::new(5, Duration::from_secs(30));
        for _ in 0..100 {
            assert_eq!(cb.try_admit(), AdmitOutcome::Admitted { is_probe: false });
            cb.record_shed_queue();
        }
        assert_eq!(cb.state_label(), CircuitStateLabel::Closed);
        assert_eq!(cb.open_transitions(), 0);
    }

    #[test]
    fn five_consecutive_faults_open_then_half_open_probe_recovers() {
        let cb = CircuitBreaker::new(5, Duration::from_secs(30));
        let t0 = Instant::now();

        for _ in 0..4 {
            assert_eq!(
                cb.try_admit_at(t0),
                AdmitOutcome::Admitted { is_probe: false }
            );
            cb.record_fault_at(t0);
            assert_eq!(cb.state_label(), CircuitStateLabel::Closed);
        }

        // Un délestage intercalé ne remet ni n'ouvre le circuit
        cb.record_shed_queue();
        assert_eq!(cb.state_label(), CircuitStateLabel::Closed);

        // 5e panne -> ouverture 30 s
        cb.record_fault_at(t0);
        assert_eq!(cb.state_label(), CircuitStateLabel::Open);
        assert_eq!(cb.open_transitions(), 1);
        assert_eq!(
            cb.try_admit_at(t0 + Duration::from_secs(10)),
            AdmitOutcome::RejectedOpen
        );

        // Après 30 s -> une seule sonde half-open
        let t1 = t0 + Duration::from_secs(30);
        assert_eq!(
            cb.try_admit_at(t1),
            AdmitOutcome::Admitted { is_probe: true }
        );
        assert_eq!(cb.try_admit_at(t1), AdmitOutcome::RejectedHalfOpenBusy);

        // Succès de la sonde -> fermeture
        cb.record_success();
        assert_eq!(cb.state_label(), CircuitStateLabel::Closed);
    }

    #[test]
    fn memory_trip_is_immediate() {
        let cb = CircuitBreaker::new(5, Duration::from_secs(30));
        cb.record_memory_trip();
        assert_eq!(cb.state_label(), CircuitStateLabel::MemoryTripped);
        assert_eq!(cb.open_transitions(), 1);
        assert_eq!(cb.try_admit(), AdmitOutcome::RejectedMemoryTripped);
    }
}
