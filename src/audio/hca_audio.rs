//! Streaming PCM decoding. Key scoring follows the pinned vgmstream source, not the crate's 7-frame probe.
use cridecoder::hca::{ClHca, HcaDecoder, HcaInfo};
use std::io::Cursor;
use wasm_bindgen::prelude::*;

const SAMPLE_RATE: u32 = 22_050;
const MAX_PROBE_FRAMES: usize = 10;
const MAX_BLANK_FRAMES: usize = 1200;
const MAX_FRAME_SCORE: i32 = 600;
const SCORE_SCALE: i32 = 10;
const MAX_TOTAL_SCORE: i32 = MAX_PROBE_FRAMES as i32 * 50 * SCORE_SCALE;

fn playback_error(code: &str, detail: &str) -> JsValue {
    JsValue::from_str(&format!("{code}: {detail}"))
}

fn checked_info(bytes: &[u8]) -> Result<HcaInfo, &'static str> {
    let probe = HcaDecoder::from_reader(Cursor::new(bytes)).map_err(|_| "Invalid HCA header")?;
    let info = probe.info();
    if info.sampling_rate != SAMPLE_RATE
        || !(1..=2).contains(&info.channel_count)
        || info.block_count == 0
    {
        return Err("HCA requires 22050 Hz and one or two channels");
    }
    // The final frame ends at header size plus frame size times frame count.
    let end =
        u64::from(info.header_size) + u64::from(info.block_size) * u64::from(info.block_count);
    if end > bytes.len() as u64 {
        return Err("Truncated HCA");
    }
    Ok(info.clone())
}

#[wasm_bindgen]
pub fn validate_hca_import(bytes: &[u8]) -> Result<(), JsValue> {
    checked_info(bytes).map(|_| ()).map_err(JsValue::from_str)
}

fn combined_key(key: u64, subkey: u16) -> u64 {
    // CRI key = base * ((subkey << 16) | ((u16)~subkey + 2)), modulo 2^64.
    if subkey == 0 {
        key
    } else {
        key.wrapping_mul(((subkey as u64) << 16) | ((!subkey as u64) + 2))
    }
}
fn score(
    handle: &mut ClHca,
    bytes: &[u8],
    info: &HcaInfo,
    key: u64,
    subkey: u16,
    start: &mut usize,
) -> i32 {
    handle.set_key(combined_key(key, subkey));
    let mut offset = if *start == 0 {
        info.header_size as usize
    } else {
        *start
    };
    let (mut tested, mut current, mut blanks, mut total) = (0, 0, 0, 0);
    while tested < MAX_PROBE_FRAMES && current < info.block_count {
        let Some(end) = offset.checked_add(info.block_size as usize) else {
            break;
        };
        let Some(block) = bytes.get(offset..end) else {
            break;
        };
        let value = handle.test_block(&mut block.to_vec());
        if *start == 0 && value != 0 {
            *start = offset;
        }
        offset = end;
        if !(0..=MAX_FRAME_SCORE).contains(&value) {
            total = -1;
            break;
        }
        current += 1;
        if value == 0 && blanks < MAX_BLANK_FRAMES {
            blanks += 1;
            continue;
        }
        tested += 1;
        // Perfect frames score 1, interior blanks score 30, all other scores are multiplied by 10.
        total += match value {
            1 => 1,
            0 => 3 * SCORE_SCALE,
            _ => value * SCORE_SCALE,
        };
        if total > MAX_TOTAL_SCORE {
            break;
        }
    }
    if tested > 3 && total > 0 && total <= tested as i32 {
        total = 1;
    }
    handle.decode_reset();
    total
}
fn valid_samples(samples: &[f32]) -> bool {
    samples.iter().all(|sample| sample.is_finite())
}

fn validate_decode(bytes: &[u8], key: u64, subkey: u16) -> Result<(), String> {
    let mut decoder =
        HcaDecoder::from_reader(Cursor::new(bytes)).map_err(|_| "Invalid HCA header")?;
    let blocks = decoder.info().block_count;
    let channels = decoder.info().channel_count as usize;
    decoder.set_encryption_key(key, subkey as u64);
    for _ in 0..blocks {
        let (pcm, count) = decoder
            .decode_frame()
            .map_err(|_| "HCA frame decode failed")?;
        // Interleaved sample count = decoded frame count * channel count.
        if !pcm.get(..count * channels).is_some_and(valid_samples) {
            return Err("Invalid HCA PCM".into());
        }
    }
    Ok(())
}
fn find_key(bytes: &[u8], info: &HcaInfo, cached: &str, subkey: u16) -> Result<u64, JsValue> {
    let mut handle = Box::new(ClHca::new());
    handle
        .decode_header(&bytes[..info.header_size as usize])
        .map_err(|_| playback_error("header_invalid", "Invalid HCA header"))?;
    if let Ok(key) = cached.parse::<u64>()
        && key.to_string() == cached
        && score(&mut handle, bytes, info, key, subkey, &mut 0) > 0
        && validate_decode(bytes, key, subkey).is_ok()
    {
        return Ok(key);
    }
    let (mut start, mut best_score, mut best_key) = (0, 0, 0);
    for &key in crate::audio::hca_keys::KEYS {
        let value = score(&mut handle, bytes, info, key, subkey, &mut start);
        if value >= 0 && (best_score <= 0 || (value < best_score && value > 0)) {
            best_score = value;
            best_key = key;
        }
        if best_score == 1 {
            break;
        }
    }
    if best_score <= 0 {
        return Err(playback_error(
            "key_not_found",
            "HCA key verification failed",
        ));
    }
    validate_decode(bytes, best_key, subkey).map_err(|error| JsValue::from_str(&error))?;
    Ok(best_key)
}

#[wasm_bindgen]
pub struct HcaStream {
    decoder: HcaDecoder<Cursor<Vec<u8>>>,
    blocks_left: u32,
    key: Option<u64>,
}
#[wasm_bindgen]
impl HcaStream {
    pub fn pull_pcm(&mut self) -> Result<Vec<f32>, JsValue> {
        crate::audio::pcm::collect(self.sample_rate(), || {
            if self.finished() {
                Ok(None)
            } else {
                self.next_pcm().map(Some)
            }
        })
    }
    #[wasm_bindgen(constructor)]
    pub fn new(bytes: Vec<u8>, cached_key: &str, subkey: u16) -> Result<HcaStream, JsValue> {
        let info = checked_info(&bytes).map_err(|error| playback_error("header_invalid", error))?;
        let key = if info.encryption_enabled {
            Some(find_key(&bytes, &info, cached_key, subkey)?)
        } else {
            None
        };
        let mut decoder = HcaDecoder::from_reader(Cursor::new(bytes)).map_err(|error| {
            if key.is_some() {
                playback_error(
                    "pcm_decode_failed",
                    &format!("HCA decoder initialization failed (復号/フレームDecodeの原因未分離): {error}"),
                )
            } else {
                playback_error("header_invalid", &format!("HCA initialization failed: {error}"))
            }
        })?;
        if let Some(key) = key {
            decoder.set_encryption_key(key, subkey as u64);
        }
        Ok(Self {
            decoder,
            blocks_left: info.block_count,
            key,
        })
    }
    pub fn verified_key(&self) -> String {
        self.key.map(|key| key.to_string()).unwrap_or_default()
    }
    pub fn channel_count(&self) -> u32 {
        self.decoder.info().channel_count
    }
    pub fn sample_rate(&self) -> u32 {
        self.decoder.info().sampling_rate
    }
    pub fn reset(&mut self) {
        self.decoder.reset();
        self.blocks_left = self.decoder.info().block_count;
    }
    pub fn finished(&self) -> bool {
        self.blocks_left == 0
    }
    pub fn next_pcm(&mut self) -> Result<Vec<f32>, JsValue> {
        if self.blocks_left == 0 {
            return Ok(Vec::new());
        }
        let channels = self.decoder.info().channel_count as usize;
        let (samples, count) = self.decoder.decode_frame().map_err(|error| {
            let context = if self.key.is_some() {
                "HCA frame decode failed (復号/フレームDecodeの原因未分離)"
            } else {
                "HCA frame decode failed"
            };
            playback_error("pcm_decode_failed", &format!("{context}: {error}"))
        })?;
        self.blocks_left -= 1;
        let mut stereo = Vec::with_capacity(count * 2);
        for sample in samples[..count * channels].chunks_exact(channels) {
            if !valid_samples(sample) {
                return Err(playback_error("pcm_decode_failed", "Invalid HCA PCM"));
            }
            stereo.extend_from_slice(&[sample[0], sample[channels - 1]]);
        }
        Ok(stereo)
    }
}
