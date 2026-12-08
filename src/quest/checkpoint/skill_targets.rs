use super::RestoredWave;
use crate::quest::runtime::queue::Side;
use game_logic::{
    Error,
    composite_skill::SkillEffectComponent,
    formation::{GRID_SIZE, Position},
    model::{SkillEffectID, SkillTargetRange},
    pseudorandom::Random,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SkillTargetCell {
    pub position: Position,
    pub instance_id: u32,
}

pub struct AttackSkillTargets {
    cells: Vec<SkillTargetCell>,
    remaining_random: u32,
    next_fixed: usize,
}

impl AttackSkillTargets {
    pub(super) fn random_hits_remaining(&self) -> u32 {
        self.remaining_random
    }

    /// Pull one target immediately before resolving its hit, keeping target and damage draws interleaved.
    pub fn next_target(&mut self, random: &mut Random) -> Option<SkillTargetCell> {
        if self.remaining_random > 0 {
            self.remaining_random -= 1;
            let index = random.next_bounded(self.cells.len() as u32) as usize;
            return self.cells.get(index).copied();
        }
        let result = self.cells.get(self.next_fixed).copied()?;
        self.next_fixed += 1;
        Some(result)
    }
}

fn best_axis(
    cells: &[SkillTargetCell],
    axis: impl Fn(Position) -> u8,
    preferred: Option<u8>,
) -> u8 {
    (0..GRID_SIZE)
        .max_by_key(|&index| {
            (
                cells
                    .iter()
                    .filter(|cell| axis(cell.position) == index)
                    .count(),
                preferred == Some(index),
                std::cmp::Reverse(index),
            )
        })
        .unwrap_or(0)
}

impl RestoredWave {
    pub fn prepare_attack_skill_targets(
        &mut self,
        caster: u32,
        side: Side,
        component: &SkillEffectComponent,
    ) -> Result<AttackSkillTargets, Error> {
        let mut targets = self.attack_skill_target_pool(caster, side, component)?;
        if !targets.cells.is_empty() && component.effect.target_range == SkillTargetRange::Random {
            let (_, max) = component
                .random_hit_range
                .ok_or(Error::InvalidValue("Quest random Skill hit count"))?;
            let width = max - targets.remaining_random + 1;
            // Hit count = minimum + Uniform(0, maximum − minimum), with no draw for a fixed count.
            if width > 1 {
                targets.remaining_random += self.controls.random.next_bounded(width);
            }
        }
        Ok(targets)
    }

    pub(super) fn has_attack_skill_target(
        &self,
        caster: u32,
        side: Side,
        component: &SkillEffectComponent,
    ) -> bool {
        self.attack_skill_target_pool(caster, side, component)
            .is_ok_and(|targets| !targets.cells.is_empty())
    }

    fn attack_skill_target_pool(
        &self,
        caster: u32,
        side: Side,
        component: &SkillEffectComponent,
    ) -> Result<AttackSkillTargets, Error> {
        use SkillTargetRange as Range;
        if component.effect.effect_id != SkillEffectID::Attack {
            return Err(Error::InvalidValue("Quest attack Skill target plan"));
        }
        let (friends, enemies) = match side {
            Side::Ally => (&self.roster.allies, &self.roster.enemies),
            Side::Enemy => (&self.roster.enemies, &self.roster.allies),
        };
        let caster_slot = friends
            .iter()
            .find(|actor| actor.instance_id == caster)
            .ok_or(Error::InvalidFormation)?
            .formation_slot;
        let caster_position = Position::new(caster_slot)?;
        let mut cells = Vec::new();
        let mut chest = None;
        for target in enemies.iter().filter(|target| {
            target.battle.actor.hp.current_hp > 0.0 && !self.is_retired(target.instance_id)
        }) {
            if side == Side::Ally && component.code.ends_with("_CHEST_BONUS") {
                let metadata = self
                    .metadata
                    .enemy(target.battle.actor.id)
                    .ok_or(Error::InvalidValue("Quest chest metadata"))?;
                if metadata.objecttype != 0 {
                    chest = Some(SkillTargetCell {
                        position: Position::new(target.formation_slot)?,
                        instance_id: target.instance_id,
                    });
                }
            }
            for &slot in &target.occupied_slots {
                cells.push(SkillTargetCell {
                    position: Position::new(slot)?,
                    instance_id: target.instance_id,
                });
            }
        }
        cells.sort_unstable_by_key(|cell| cell.position);
        let mut targets = AttackSkillTargets {
            cells,
            remaining_random: 0,
            next_fixed: 0,
        };
        if targets.cells.is_empty() {
            return Ok(targets);
        }
        match component.effect.target_range {
            Range::Random => {
                let (min, max) = component
                    .random_hit_range
                    .ok_or(Error::InvalidValue("Quest random Skill hit count"))?;
                max.checked_sub(min)
                    .and_then(|value| value.checked_add(1))
                    .filter(|_| min > 0)
                    .ok_or(Error::InvalidValue("Quest random Skill hit count"))?;
                targets.remaining_random = min;
                targets.next_fixed = targets.cells.len();
            }
            Range::Single => {
                if let Some(chest) = chest {
                    targets.cells = vec![chest];
                } else {
                    targets.remaining_random = 1;
                    targets.next_fixed = targets.cells.len();
                }
            }
            Range::VerticalColumn => {
                let column = match chest {
                    Some(chest) => {
                        let chest_cells: Vec<_> = targets
                            .cells
                            .iter()
                            .copied()
                            .filter(|cell| cell.instance_id == chest.instance_id)
                            .collect();
                        best_axis(&chest_cells, Position::column, None)
                    }
                    None => best_axis(
                        &targets.cells,
                        Position::column,
                        Some(GRID_SIZE - 1 - caster_position.column()),
                    ),
                };
                targets
                    .cells
                    .retain(|cell| cell.position.column() == column);
            }
            Range::HorizontalRow => {
                let row = best_axis(&targets.cells, Position::row, None);
                targets.cells.retain(|cell| cell.position.row() == row);
            }
            Range::XShape => targets.cells.retain(|cell| {
                cell.position.row() == cell.position.column()
                    || cell.position.row() + cell.position.column() == GRID_SIZE - 1
            }),
            Range::CrossShape => targets.cells.retain(|cell| {
                cell.position.row() == GRID_SIZE / 2 || cell.position.column() == GRID_SIZE / 2
            }),
            Range::All => {}
        }
        Ok(targets)
    }
}
