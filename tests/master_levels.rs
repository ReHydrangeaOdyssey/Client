use reorsg_client::assets::{ability_source, master_source::parse_published_csv};

fn skill(effect: &str, main: &str, probability: &str) -> String {
    format!(
        "ID,Name,Description,MainEffect,SubEffect,MainEffectLevel,SubEffectLevel,ProbabilityLevel\n1,,,{effect},,{main},0,{probability}\n"
    )
}

#[test]
fn required_skill_levels_start_at_one() {
    for level in ["1", "7"] {
        assert!(parse_published_csv(&skill("ENEMY_ONE_ATTACK", level, "0")).is_ok());
    }
    for level in ["", "0", "8"] {
        assert!(parse_published_csv(&skill("ENEMY_ONE_ATTACK", level, "0")).is_err());
    }
    assert!(parse_published_csv(&skill("FRIEND_ONE_REVIVE", "3", "0")).is_ok());
    assert!(parse_published_csv(&skill("FRIEND_ONE_REVIVE", "4", "0")).is_err());
    for level in ["1", "5"] {
        assert!(parse_published_csv(&skill("ENEMY_STATUS_BLIND", "0", level)).is_ok());
    }
    for level in ["", "0", "6"] {
        assert!(parse_published_csv(&skill("ENEMY_STATUS_BLIND", "0", level)).is_err());
    }
}

#[test]
fn unused_skill_levels_preserve_zero_and_blank() {
    for level in ["0", ""] {
        let records = parse_published_csv(&skill("SELF_COUNTER", level, "0")).unwrap();
        assert_eq!(
            records[0].main_effect_level,
            if level.is_empty() { None } else { Some(0) }
        );
    }
}

#[test]
fn ability_source_retains_unspecified_and_checks_new_upper_bounds() {
    let csv = |effect, level| {
        format!(
            "ID,Name,Description,Effect,Condition,EffectLevel,Attribute\n1,Example ability,\"Synthetic, description\",{effect},ALWAYS,{level},\n"
        )
    };
    for level in [0, 1, 7] {
        let records = ability_source::parse(&csv("SELF_BUFF_ATK", level)).unwrap();
        assert_eq!(records[&1].effect_level, level);
        assert_eq!(records[&1].name, "Example ability");
        assert_eq!(records[&1].description, "Synthetic, description");
    }
    assert!(ability_source::parse(&csv("SELF_BUFF_ATK", 8)).is_err());
    assert!(ability_source::parse(&csv("SELF_EVADE", 5)).is_ok());
    assert!(ability_source::parse(&csv("SELF_EVADE", 6)).is_err());
}
#[test]
fn published_skill_preserves_quoted_display_text() {
    let records = parse_published_csv(concat!(
        "ID,Name,Description,MainEffect,SubEffect,MainEffectLevel,SubEffectLevel,ProbabilityLevel\n",
        "1,\"Synthetic, skill\",\"Text with \"\"quotes\"\"\",ENEMY_ONE_ATTACK,,1,0,0\n",
    )).unwrap();
    assert_eq!(records[0].name, "Synthetic, skill");
    assert_eq!(records[0].description, "Text with \"quotes\"");
}
#[test]
fn formation_display_text_uses_utf16_limits() {
    use reorsg_client::assets::formation_source::parse;
    let csv = |name: &str, description: &str| {
        format!(
            "ID,Name,Description,GridID1,Effect,GridID2,Effect,GridID3,Effect,GridID4,Effect,GridID5,Effect\n1,{name},{description},1,NONE,,,,,,,,\n"
        )
    };
    let name = "😀".repeat(10);
    let description = "😀".repeat(128);
    let catalog = parse(&csv(&name, &description)).unwrap();
    assert_eq!(catalog[&1].name, name);
    assert_eq!(catalog[&1].description, description);
    assert!(parse(&csv("", "")).is_err());
    assert!(parse(&csv(&format!("{name}x"), "")).is_err());
    assert!(parse(&csv(&name, &format!("{description}x"))).is_err());
}
