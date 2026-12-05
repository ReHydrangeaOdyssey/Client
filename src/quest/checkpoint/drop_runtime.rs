use super::{DropHistory, DropResult, EvaluatedEnemy, MAX_DROP_SLOTS, WavePlan};
use crate::quest::{data::MAX_OFFLINE_AMOUNT, metadata::Metadata};
use game_logic::{Error, pseudorandom::Random};

pub(super) fn evaluate_enemy(
    history: &mut DropHistory,
    plans: &[WavePlan],
    metadata: &Metadata,
    wave: u32,
    instance_id: u32,
    random: &mut Random,
) -> Result<(), Error> {
    let enemy = plans
        .iter()
        .find(|plan| plan.wave_index == wave)
        .and_then(|plan| {
            plan.enemies
                .iter()
                .find(|enemy| enemy.identity.character_instance_id == instance_id)
        })
        .ok_or(Error::InvalidFormation)?;
    let key = EvaluatedEnemy {
        wave_index: wave,
        enemy_position: enemy.identity.formation_slot_id,
    };
    if history.drop_evaluated_enemies.contains(&key) {
        return Ok(());
    }
    let object = metadata
        .enemy(enemy.identity.enemy_id)
        .ok_or(Error::InvalidValue("Quest reward enemy metadata"))?
        .objecttype;
    let eligible =
        plans.last().is_some_and(|plan| plan.wave_index == wave) && matches!(object, 0 | 2);
    let mut candidates = Vec::new();
    for (item, drop) in &enemy.drop {
        let item = crate::serialization::json::canonical_u32(item)
            .map_err(|_| Error::InvalidValue("Quest drop ItemID"))?;
        if item == 0
            || !(1..=MAX_OFFLINE_AMOUNT).contains(&drop.count)
            || !(0.0..=1.0).contains(&drop.probability)
        {
            return Err(Error::InvalidValue("Quest drop candidate"));
        }
        candidates.push((item, drop));
    }
    candidates.sort_by_key(|(item, _)| *item);
    for (item_id, drop) in candidates {
        if !random.probability(drop.probability) {
            continue;
        }
        let guaranteed =
            history.final_wave_guaranteed_drop_reserved && eligible && drop.probability == 1.0;
        let limit = MAX_DROP_SLOTS
            - usize::from(
                history.final_wave_guaranteed_drop_reserved
                    && !history.final_wave_guaranteed_drop_claimed
                    && !guaranteed,
            );
        if history.drop_results.len() < limit {
            history.drop_results.push(DropResult {
                wave_index: wave,
                enemy_position: key.enemy_position,
                item_id,
                count: drop.count,
            });
            history.final_wave_guaranteed_drop_claimed |= guaranteed;
        }
    }
    history.drop_slot_count = history.drop_results.len();
    history.drop_evaluated_enemies.push(key);
    Ok(())
}
