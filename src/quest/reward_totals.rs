use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, btree_map::Entry};

const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
const GOLD_ITEM_ID: u32 = 2;

pub struct RewardMember {
    pub character_id: u32,
    pub episode_effect_level: Option<u8>,
}

#[derive(Debug, PartialEq, Eq)]
pub struct RewardTotals {
    pub gold: u64,
    pub episode_pt_by_character_id: BTreeMap<u32, u64>,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct RewardLine {
    pub item_id: u32,
    pub count: u64,
}

#[derive(Debug, Serialize)]
pub struct FinalizedRewards {
    pub fixed_rewards: Vec<RewardLine>,
    pub drops: Vec<RewardLine>,
    pub gold_reward: Option<RewardLine>,
    pub episode_pt_by_character_id: BTreeMap<u32, u64>,
}

pub fn finalize(
    enemy_gold: u64,
    fixed: &[RewardLine],
    drops: &[RewardLine],
    gold_effect_levels: &[u8],
    members: &[RewardMember],
) -> Result<FinalizedRewards, String> {
    if drops.len() > 4 || enemy_gold > MAX_SAFE_INTEGER {
        return Err("Invalid Quest reward input".into());
    }
    // Unmodified Gold = eligible enemy Gold + fixed Gold + adopted drop Gold.
    let mut base_gold = enemy_gold;
    for line in fixed.iter().chain(drops) {
        if line.item_id == 0 || !(1..=MAX_SAFE_INTEGER).contains(&line.count) {
            return Err("Invalid Quest reward line".into());
        }
        if line.item_id == GOLD_ITEM_ID {
            base_gold = base_gold
                .checked_add(line.count)
                .filter(|total| *total <= MAX_SAFE_INTEGER)
                .ok_or("Quest Gold exceeds the safe integer limit")?;
        }
    }
    let totals = calculate(base_gold, gold_effect_levels, members)?;
    let non_gold = |lines: &[RewardLine]| {
        lines
            .iter()
            .copied()
            .filter(|line| line.item_id != GOLD_ITEM_ID)
            .collect()
    };
    Ok(FinalizedRewards {
        fixed_rewards: non_gold(fixed),
        drops: non_gold(drops),
        gold_reward: (totals.gold > 0).then_some(RewardLine {
            item_id: GOLD_ITEM_ID,
            count: totals.gold,
        }),
        episode_pt_by_character_id: totals.episode_pt_by_character_id,
    })
}

pub(super) fn calculate(
    base_gold: u64,
    gold_effect_levels: &[u8],
    members: &[RewardMember],
) -> Result<RewardTotals, String> {
    if base_gold > MAX_SAFE_INTEGER || members.is_empty() {
        return Err("Invalid Quest reward input".into());
    }
    // Gold = floor(base gold × (10 + sum of all active effect levels) / 10).
    let gold_factor = 10
        + gold_effect_levels
            .iter()
            .map(|&level| u128::from(level))
            .sum::<u128>();
    let gold = u128::from(base_gold) * gold_factor / 10;
    if gold > u128::from(MAX_SAFE_INTEGER) {
        return Err("Quest Gold exceeds the safe integer limit".into());
    }
    let mut episode_pt_by_character_id = BTreeMap::new();
    for member in members {
        if member.character_id == u32::MAX {
            return Err("Invalid reward Character ID".into());
        }
        let Entry::Vacant(entry) = episode_pt_by_character_id.entry(member.character_id) else {
            return Err("Duplicate reward Character ID".into());
        };
        // Episode Pt = 100 + 25 × this character's effect level (zero if unequipped).
        entry.insert(100 + 25 * u64::from(member.episode_effect_level.unwrap_or(0)));
    }
    Ok(RewardTotals {
        gold: gold as u64,
        episode_pt_by_character_id,
    })
}
