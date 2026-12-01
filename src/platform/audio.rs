use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub struct AdxStream(crate::audio::adx::AdxDecoder);

#[wasm_bindgen]
impl AdxStream {
    #[wasm_bindgen(constructor)]
    pub fn new(bytes: Vec<u8>) -> Result<AdxStream, JsValue> {
        crate::audio::adx::AdxDecoder::new(bytes)
            .map(Self)
            .map_err(|error| error.into())
    }
    pub fn sample_rate(&self) -> u32 {
        self.0.sample_rate()
    }
    pub fn channel_count(&self) -> usize {
        self.0.channel_count()
    }
    pub fn verified_key(&self) -> String {
        String::new()
    }
    pub fn finished(&self) -> bool {
        self.0.finished()
    }
    pub fn reset(&mut self) {
        self.0.reset();
    }
    pub fn next_pcm(&mut self) -> Result<Vec<f32>, JsValue> {
        self.0.next_pcm().map_err(|error| error.into())
    }
}
