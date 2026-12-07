use super::{NormalAction, RestoredWave};
use crate::assets::game_assets::Sources;
use crate::quest::runtime::{Panel, gauge, queue::Side};
use game_logic::{
    Error,
    damage::{self, Normal},
    model::{CharacterBattle, StatusAbnormalityID},
    party::formation::{self, Position},
    pseudorandom::Random,
    status_abnormality,
};

#[derive(Debug, PartialEq)]
pub struct NormalHitResult {
    pub target_instance: u32,
    pub damage: f32,
    pub hp_loss: f32,
    pub knocked_out: bool,
}

fn gauge_limit(actor: &CharacterBattle) -> u16 {
    // Gauge cap = 100 × occupied Skill slots.
    100 * (u16::from(actor.skill_state.skill_id != 0) + u16::from(actor.uf_skill_state.is_some()))
}

fn resolves_lethal_survival(
    actor: &mut CharacterBattle,
    sources: &Sources,
    random: &mut Random,
) -> Result<bool, Error> {
    for state in &mut actor.ability_states {
        if state.ability_id == 0 || state.activation_count != 0 || state.activated_this_turn {
            continue;
        }
        let source = sources
            .abilities
            .get(&state.ability_id)
            .ok_or(Error::InvalidValue("missing Quest Ability"))?;
        if source.effect != "SELF_SURVIVE_HP1" || source.condition != "ON_LETHAL_DAMAGE" {
            continue;
        }
        let rate = source
            .battle_values()
            .and_then(|values| values.probability_if_required)
            .ok_or(Error::InvalidValue(
                "missing Quest lethal survival probability",
            ))?;
        let activated = random.probability(rate);
        if activated {
            state.activation_count = 1;
            state.activated_this_turn = true;
        }
        return Ok(activated);
    }
    Ok(false)
}

impl RestoredWave {
    /// Resolves the occupied attack cells after the caller resolves any targeting origin.
    pub fn normal_target_cells(
        &self,
        action: &NormalAction,
        origin: Option<Position>,
    ) -> Result<Vec<(u8, u32)>, Error> {
        if self.active_normal != Some(action.instance_id) {
            return Err(Error::InvalidValue("active Quest normal action"));
        }
        let (attackers, defenders) = match action.side {
            Side::Ally => (&self.roster.allies, &self.roster.enemies),
            Side::Enemy => (&self.roster.enemies, &self.roster.allies),
        };
        let attacker = attackers
            .iter()
            .find(|placed| placed.instance_id == action.instance_id)
            .ok_or(Error::InvalidFormation)?;
        let mut positions = Vec::new();
        let mut occupants = Vec::new();
        for target in defenders.iter().filter(|placed| {
            placed.battle.actor.hp.current_hp > 0.0 && !self.is_retired(placed.instance_id)
        }) {
            for &slot in &target.occupied_slots {
                positions.push(Position::new(slot)?);
                occupants.push(target.instance_id);
            }
        }
        let single = status_abnormality::contains(
            &attacker.battle.actor,
            StatusAbnormalityID::RangeAttackDisabled,
        );
        Ok(formation::normal_targets(
            attacker.battle.actor.attribute,
            Position::new(attacker.formation_slot)?,
            &positions,
            origin,
            single,
        )
        .into_iter()
        .map(|index| (positions[index].value(), occupants[index]))
        .collect())
    }

    /// Executes one landed normal hit with the resolved attack and defense modifiers.
    pub fn apply_normal_hit(
        &mut self,
        action: &NormalAction,
        target_instance: u32,
        mut input: Normal,
        sources: &Sources,
    ) -> Result<NormalHitResult, Error> {
        if self.active_normal != Some(action.instance_id) {
            return Err(Error::InvalidValue("active Quest normal action"));
        }
        let (attackers, defenders, target_side) = match action.side {
            Side::Ally => (
                &mut self.roster.allies,
                &mut self.roster.enemies,
                Side::Enemy,
            ),
            Side::Enemy => (
                &mut self.roster.enemies,
                &mut self.roster.allies,
                Side::Ally,
            ),
        };
        let source = attackers
            .iter_mut()
            .find(|placed| placed.instance_id == action.instance_id)
            .ok_or(Error::InvalidFormation)?;
        let target = defenders
            .iter_mut()
            .find(|placed| placed.instance_id == target_instance)
            .ok_or(Error::InvalidFormation)?;
        let before_hp = target.battle.actor.hp.current_hp;
        if !super::wave_actions::can_act(&source.battle.actor)
            || !before_hp.is_finite()
            || before_hp <= 0.0
            || before_hp > target.battle.actor.hp.max_hp
        {
            return Err(Error::InvalidValue("Quest normal hit actor or target"));
        }
        let mut random = self.controls.random.clone();
        let mut combo = self.combo;
        let before_combo = combo.value();
        let combo_multiplier = if action.side == Side::Ally {
            combo.normal_ally_hit()
        } else {
            1.0
        };
        let [_, attach, attack, critical, type_up, type_down] = input.multipliers;
        if [attach, attack]
            .into_iter()
            .any(|value| !value.is_finite() || value < 0.0)
        {
            return Err(Error::InvalidValue("damage input"));
        }
        // Fold C × attach × attack × M_next in f32 before the shared damage
        // calculation continues with critical × type_up × type_down.
        let prefix = ((combo_multiplier * attach) * attack) * action.next_attack_multiplier;
        input.multipliers = [prefix, critical, type_up, type_down, 1.0, 1.0];
        input.tray = match action.panel {
            Panel::DamageOneAndHalf => 1.5,
            Panel::DamageDouble => 2.0,
            _ => 1.0,
        };
        let damage = damage::normal(input, &mut random)?;
        let mut defender = target.battle.actor.clone();
        let survived =
            damage >= before_hp && resolves_lethal_survival(&mut defender, sources, &mut random)?;
        // Survival fixes HP at min(before, 1); otherwise HP drops by at most its current value.
        let next_hp = if survived {
            before_hp.min(1.0)
        } else {
            before_hp - before_hp.min(damage)
        };
        let hp_loss = before_hp - next_hp;
        let damage = if survived { hp_loss } else { damage };
        let knocked_out = next_hp == 0.0;
        if knocked_out && target_side == Side::Enemy {
            super::drop_runtime::evaluate_enemy(
                &mut self.drops,
                &self.plans,
                &self.metadata,
                self.wave_index,
                target_instance,
                &mut random,
            )?;
        }
        if knocked_out {
            self.queues
                .remove_incapacitated(target_instance, &mut random)?;
            self.reserved_skills.remove(&target_instance);
            self.controls.panels = *self.queues.panels();
            target.battle.timing.enabled = false;
        }
        source.battle.skill_gauge = gauge::add(
            source.battle.skill_gauge,
            gauge::normal_hit(action.side, before_combo),
            gauge_limit(&source.battle.actor),
        );
        target.battle.skill_gauge = gauge::add(
            target.battle.skill_gauge,
            gauge::damage_received(target_side, 1 << 5, damage),
            gauge_limit(&defender),
        );
        defender.hp.current_hp = next_hp;
        target.battle.actor = defender;
        self.combo = combo;
        self.controls.random = random;
        Ok(NormalHitResult {
            target_instance,
            damage: damage.trunc(),
            hp_loss,
            knocked_out,
        })
    }
}
