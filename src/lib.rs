#![forbid(unsafe_code)]
pub mod assets;
#[cfg(target_arch = "wasm32")]
mod browser;
pub mod quest;
pub mod quest_data;
pub mod quest_party;
pub mod scene;
pub mod serialization;

pub mod checkpoint;
pub use game_logic::quest as quest_runtime;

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
