use std::collections::{BTreeMap, btree_map::Entry};

const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

pub struct RewardMember {
    pub character_id: u32,
    pub episode_effect_level: Option<u8>,
}

#[derive(Debug, PartialEq, Eq)]
pub struct RewardTotals {
    pub gold: u64,
    pub episode_pt_by_character_id: BTreeMap<u32, u64>,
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
