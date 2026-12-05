use super::{data::MAX_OFFLINE_AMOUNT, runtime::placement::BOARD_SIZE};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Drop {
    pub probability: f32,
    pub count: u64,
}

impl Drop {
    pub(crate) fn is_valid(&self) -> bool {
        (0.0..=1.0).contains(&self.probability) && (1..=MAX_OFFLINE_AMOUNT).contains(&self.count)
    }
}

pub struct Enemy {
    pub id: u32,
    pub drop: BTreeMap<u32, Drop>,
}

pub struct FixedEnemy {
    pub enemy: Enemy,
    pub slot: u8,
    pub multi: Vec<u8>,
}

pub enum Placement {
    Fixed(Vec<FixedEnemy>),
    Auto {
        min_count: u8,
        max_count: u8,
        candidates: Vec<Enemy>,
    },
}

impl Placement {
    pub(super) fn validate(&self) -> Result<(), &'static str> {
        match self {
            Self::Fixed(enemies) => {
                if enemies.is_empty() || enemies.len() > usize::from(BOARD_SIZE) {
                    return Err("Invalid fixed Quest enemy count");
                }
                let mut occupied = BTreeSet::new();
                for enemy in enemies {
                    for &slot in std::iter::once(&enemy.slot).chain(&enemy.multi) {
                        if !(1..=BOARD_SIZE).contains(&slot) || !occupied.insert(slot) {
                            return Err("Invalid fixed Quest enemy occupancy");
                        }
                    }
                }
            }
            Self::Auto {
                min_count,
                max_count,
                candidates,
            } => {
                if *min_count == 0
                    || min_count > max_count
                    || *max_count > BOARD_SIZE
                    || candidates.is_empty()
                    || u32::try_from(candidates.len()).is_err()
                {
                    return Err("Invalid automatic Quest placement");
                }
            }
        }
        Ok(())
    }
}
