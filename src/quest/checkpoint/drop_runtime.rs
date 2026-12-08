use super::{
    DropHistory, DropResult, EvaluatedEnemy, PlacedCombatant, PlannedDrop, PlannedEnemy, WavePlan,
};
use crate::quest::data::MAX_DROP_SLOTS;
use crate::quest::metadata::Metadata;
use game_logic::{Error, pseudorandom::Random};

pub(super) fn allows_guaranteed_drop(object_type: u8) -> bool {
    matches!(object_type, 0 | 2)
}

pub(super) fn has_guaranteed_drop(enemy: &PlannedEnemy) -> bool {
    enemy
        .drop
        .values()
        .any(|drop| is_guaranteed(drop.probability))
}

pub(super) fn is_guaranteed(probability: f32) -> bool {
    probability == 1.0
}

pub(super) fn drop_slot_limit(reserved: bool, claimed: bool) -> usize {
    // The slot limit is the full capacity minus one while a reserved slot is unclaimed.
    MAX_DROP_SLOTS - usize::from(reserved && !claimed)
}

pub(super) fn evaluate_initial_knockouts(
    history: &mut DropHistory,
    plans: &[WavePlan],
    metadata: &Metadata,
    wave: u32,
    enemies: &[PlacedCombatant],
    random: &mut Random,
) -> Result<(), Error> {
    for enemy in enemies
        .iter()
        .filter(|enemy| enemy.battle.actor.hp.current_hp == 0.0)
    {
        evaluate_enemy(history, plans, metadata, wave, enemy.instance_id, random)?;
    }
    Ok(())
}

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
        plans.last().is_some_and(|plan| plan.wave_index == wave) && allows_guaranteed_drop(object);
    for (item_id, drop) in ordered_candidates(enemy)? {
        if !random.probability(drop.probability) {
            continue;
        }
        let guaranteed = history.final_wave_guaranteed_drop_reserved
            && eligible
            && is_guaranteed(drop.probability);
        let limit = drop_slot_limit(
            history.final_wave_guaranteed_drop_reserved,
            history.final_wave_guaranteed_drop_claimed || guaranteed,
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

fn ordered_candidates(enemy: &PlannedEnemy) -> Result<Vec<(u32, &PlannedDrop)>, Error> {
    let mut candidates = Vec::with_capacity(enemy.drop.len());
    for (item, drop) in &enemy.drop {
        let item = crate::serialization::json::canonical_u32(item)
            .map_err(|_| Error::InvalidValue("Quest drop ItemID"))?;
        if item == 0 || !drop.is_valid() {
            return Err(Error::InvalidValue("Quest drop candidate"));
        }
        candidates.push((item, drop));
    }
    // Canonical ItemIDs are unique. Numeric order determines PRNG consumption.
    candidates.sort_unstable_by_key(|(item, _)| *item);
    Ok(candidates)
}
