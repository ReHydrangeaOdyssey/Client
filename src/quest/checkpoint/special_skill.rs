use super::{RestoredWave, SavedNextAttack, SavedTemporarySkill};
use crate::{
    assets::{master_source::SkillSource, skill_code::MainEffect},
    quest::{data::F32Bits, runtime::queue::Side},
};
use game_logic::{Error, model::AbilityEffectID};

impl RestoredWave {
    /// Applies a confirmed self-targeted special Skill without a probability roll.
    pub fn apply_primary_special(
        &mut self,
        caster: u32,
        side: Side,
        skill: &SkillSource,
        skill_power: f32,
    ) -> Result<bool, Error> {
        let values = skill
            .battle_values()
            .map_err(|_| Error::InvalidValue("Quest special Skill"))?;
        let roster = match side {
            Side::Ally => &mut self.roster.allies,
            Side::Enemy => &mut self.roster.enemies,
        };
        let target = roster
            .iter_mut()
            .find(|target| target.instance_id == caster)
            .ok_or(Error::InvalidFormation)?;
        let battle = &mut target.battle;
        if !std::iter::once(&battle.actor.skill_state)
            .chain(battle.actor.uf_skill_state.iter())
            .any(|slot| slot.skill_id == skill.id)
        {
            return Err(Error::InvalidValue("Quest special Skill is not equipped"));
        }
        if battle.actor.hp.current_hp == 0.0 {
            return Ok(false);
        }
        let effect_id = match values.main {
            MainEffect::Counter => AbilityEffectID::Counter,
            MainEffect::Taunt => AbilityEffectID::DrawAggro,
            MainEffect::FollowUpFriend => AbilityEffectID::Pursuit,
            MainEffect::NextNormalAttackDamage => {
                if !skill_power.is_finite() || !(0.5..=1.5).contains(&skill_power) {
                    return Err(Error::InvalidValue("Quest next attack Skill power"));
                }
                if battle
                    .next_normal_attack
                    .iter()
                    .any(|effect| effect.source_skill_id == skill.id)
                {
                    return Ok(false);
                }
                let bonus = values
                    .main_value
                    .ok_or(Error::InvalidValue("Quest next attack magnitude"))?;
                // Next normal attack multiplier = 1 + ((level - 1) × 0.35) × Skill power.
                let multiplier = F32Bits::new(1.0 + bonus * skill_power)
                    .map_err(|_| Error::ArithmeticOverflow)?;
                battle.next_normal_attack.push(SavedNextAttack {
                    source_skill_id: skill.id,
                    damage_multiplier: multiplier,
                });
                return Ok(true);
            }
            _ => return Err(Error::InvalidValue("Quest special Skill effect")),
        } as u32;
        if battle
            .temporary_skills
            .iter()
            .any(|effect| effect.ability_effect_id == effect_id)
        {
            return Ok(false);
        }
        battle.temporary_skills.push(SavedTemporarySkill {
            source_skill_id: skill.id,
            ability_effect_id: effect_id,
            remaining_turns: 10,
        });
        Ok(true)
    }
}
