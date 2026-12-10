use super::Catalog;
use serde_json::{Value, json};

impl Catalog {
    fn quest_attack_effect_id(
        &self,
        quest_id: u32,
        actor_id: u32,
        ally: bool,
    ) -> Result<Option<i32>, String> {
        let sources = self.verified_quest_sources()?;
        let animationeffect = if ally {
            if !sources.characters.contains_key(&actor_id) {
                return Err("Unknown Quest CharacterID".into());
            }
            sources
                .character_attack_effects
                .get(&actor_id)
                .copied()
                .flatten()
        } else {
            sources
                .quest_metadata
                .get(&quest_id)
                .and_then(|metadata| metadata.enemy(actor_id))
                .ok_or("Verified Quest enemy metadata is unavailable")?
                .animationeffect
        };
        Ok(animationeffect)
    }

    pub fn quest_attack_effect(
        &self,
        quest_id: u32,
        actor_id: u32,
        ally: bool,
        mut display: Value,
        available: Option<&Value>,
    ) -> Result<Value, String> {
        let animationeffect = self.quest_attack_effect_id(quest_id, actor_id, ally)?;
        let input = display
            .as_object_mut()
            .ok_or("Invalid attack display input")?;
        input.insert("animationEffect".into(), json!(animationeffect));
        crate::presentation::attack_effect::select(&display, available).map_err(str::to_owned)
    }

    #[cfg(target_arch = "wasm32")]
    pub fn quest_normal_effects(
        &self,
        wave: &crate::quest::checkpoint::RestoredWave,
    ) -> Result<Value, String> {
        use crate::presentation::attack_effect::{FALLBACK, candidate_name};
        use std::collections::BTreeSet;

        let mut names = BTreeSet::new();
        for ally in &wave.roster.allies {
            let effect =
                self.quest_attack_effect_id(wave.quest_id(), ally.battle.actor.id, true)?;
            names.insert(candidate_name(effect, false, "r"));
        }
        for enemy in wave.plans.iter().flat_map(|plan| &plan.enemies) {
            let effect =
                self.quest_attack_effect_id(wave.quest_id(), enemy.identity.enemy_id, false)?;
            names.insert(candidate_name(effect, false, "l"));
            if enemy.bosstype.is_some_and(|boss| boss > 1) {
                names.insert(candidate_name(effect, true, "l"));
            }
        }
        Ok(json!({"primary":names,"fallback":FALLBACK}))
    }
    pub fn quest_skill_voice(&self, skill_id: u32) -> Result<Option<i32>, String> {
        let candidate = self.verified_quest_sources()?;
        if !candidate.skill_battle_values.contains_key(&skill_id) {
            return Err("Unknown Quest SkillID".into());
        }
        Ok(candidate
            .skill_voices
            .get(&skill_id)
            .copied()
            .flatten()
            .filter(|voice| *voice > 0))
    }

    #[cfg(target_arch = "wasm32")]
    pub fn quest_voice_references(
        &self,
        wave: &crate::quest::checkpoint::RestoredWave,
    ) -> Result<Value, String> {
        use crate::presentation::characters::voice::{QUEST_VOICE_NUMBERS, reference};
        use std::collections::BTreeSet;

        let sources = self.verified_quest_sources()?;
        let mut references = BTreeSet::new();
        for ally in &wave.roster.allies {
            let id = ally.battle.actor.id;
            let character = sources
                .characters
                .get(&id)
                .ok_or("Unknown Quest CharacterID")?;
            let skill_voices = character
                .loadout
                .skill_ids()
                .into_iter()
                .filter_map(|skill| {
                    sources
                        .skill_voices
                        .get(&skill)
                        .copied()
                        .flatten()
                        .filter(|number| *number > 0)
                        .map(i64::from)
                });
            references.extend(
                QUEST_VOICE_NUMBERS
                    .into_iter()
                    .chain(skill_voices)
                    .map(|number| reference(id, number, false)),
            );
        }
        Ok(json!(references))
    }

    pub fn quest_skill_timing(&self, skill_id: u32) -> Result<Value, String> {
        use crate::assets::skill_code::{AttackRange, MainEffect};
        let candidate = self.verified_quest_sources()?;
        let source = candidate
            .skill_battle_values
            .get(&skill_id)
            .ok_or("Unknown Quest SkillID")?;
        let MainEffect::Attack(attack) = source.main else {
            return Err("Quest Skill has no attack timing".into());
        };
        let (gate, range) = match attack.range {
            AttackRange::Random { .. } => (1, "other"),
            AttackRange::Horizontal => (0, "horizontal_row"),
            AttackRange::Vertical => (0, "vertical_column"),
            AttackRange::Cross => (0, "cross_shape"),
            AttackRange::DiagonalCross => (0, "x_shape"),
            AttackRange::AllEnemies | AttackRange::OneEnemy => (0, "other"),
        };
        Ok(json!({"timingGate":gate,"range":range}))
    }
}
