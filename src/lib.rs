#![forbid(unsafe_code)]
#[cfg(target_arch = "wasm32")]
mod browser;
pub mod json;
pub mod quest;
pub mod quest_data;
pub mod quest_party;
pub mod scene;

pub mod checkpoint;
pub use game_logic::quest as quest_runtime;

pub mod ability_source;
pub mod character_source;
pub mod csv;
pub mod formation_source;
pub mod gacha_source;
pub mod game_assets;
pub mod master_source;
pub mod offline_item_source;
pub mod skill_code;

#[cfg(target_arch = "wasm32")]
mod hca_audio;
#[cfg(target_arch = "wasm32")]
mod hca_keys;

pub mod public_api_codec;

#[cfg(all(feature = "contract-tests", target_arch = "wasm32"))]
#[path = "../GameLogic/tests/fixtures/quest_contract.rs"]
mod core_contract;

#[cfg(all(feature = "contract-tests", target_arch = "wasm32"))]
#[wasm_bindgen::prelude::wasm_bindgen]
pub fn verify_core_contract() {
    core_contract::queue_contract();
    core_contract::random_and_combo_contract();
    core_contract::packed_reference_contract();
}
