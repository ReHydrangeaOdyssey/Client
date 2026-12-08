use game_logic::{
    Error,
    damage::{self, Normal, Samples},
};

const DEF_COEFFICIENT: f32 = f32::from_bits(0x3eaa_aaab);

pub(super) fn defense_term(defense: f32) -> f32 {
    // F = DEF × the rounded binary32 coefficient for 1/3.
    defense * DEF_COEFFICIENT
}

pub(super) fn normal(input: Normal, samples: &mut impl Samples) -> Result<f32, Error> {
    let values = [
        input.attack,
        input.defense,
        input.hp_bonus,
        input.tray,
        input.reduction,
    ];
    if values
        .into_iter()
        .chain(input.multipliers)
        .any(|value| !value.is_finite() || value < 0.0)
    {
        return Err(Error::InvalidValue("damage input"));
    }
    // B = (ATK − F) × R + HP bonus; D = min(MinimumAdjust(B × M) × tray, cap) × reduction factor.
    let base = (input.attack - defense_term(input.defense)) * damage::multiplier(samples)?
        + input.hp_bonus;
    let modifiers = input
        .multipliers
        .into_iter()
        .fold(1.0, |product, value| product * value);
    let adjusted = damage::minimum_adjust(base * modifiers, samples)?;
    let capped = (adjusted * input.tray).min(damage::MAX_DAMAGE);
    Ok(capped * (1.0 - input.reduction).max(0.0))
}

pub(super) fn secondary(
    attack: f32,
    defense: f32,
    samples: &mut impl Samples,
) -> Result<f32, Error> {
    if [attack, defense]
        .into_iter()
        .any(|value| !value.is_finite() || value < 0.0)
    {
        return Err(Error::InvalidValue("damage input"));
    }
    // D = min(MinimumAdjust((ATK − F) × R), cap) for Quest's unmodified reactions.
    let base = (attack - defense_term(defense)) * damage::multiplier(samples)?;
    Ok(damage::minimum_adjust(base, samples)?.min(damage::MAX_DAMAGE))
}
