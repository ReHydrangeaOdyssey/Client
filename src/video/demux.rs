use super::utf;
use serde_json::{Value, json};

#[derive(Default)]
pub struct Demux {
    at: u64,
    videos: Vec<Value>,
    audios: Vec<Value>,
    ignored: Vec<String>,
    pending: Option<(String, u8)>,
}
impl Demux {
    pub fn header(&mut self, data: &[u8], total: u64) -> Result<Value, &'static str> {
        if self.pending.is_some() {
            return Err("USM metadata must precede next header");
        }
        if data.len() != 32 || total.saturating_sub(self.at) < 32 {
            return Err("Truncated USM chunk header");
        }
        let tag = String::from_utf8(data[..4].to_vec()).map_err(|_| "Invalid USM chunk tag")?;
        if self.at == 0 && tag != "CRID" {
            return Err("USM CRID header missing");
        }
        let size = utf::be(data, 4, 4)?;
        let offset = utf::be(data, 8, 2)?;
        let padding = utf::be(data, 10, 2)?;
        let channel = data[12];
        let kind = data[15] & 3;
        // Chunk offsets are relative to the position immediately after tag and size (8 bytes).
        let next = self.at + 8 + size;
        let start = self.at + 8 + offset;
        let end = next
            .checked_sub(padding)
            .ok_or("Invalid USM chunk bounds")?;
        if size < 24 || offset < 24 || next > total || start > end || end < self.at + 32 {
            return Err("Invalid USM chunk bounds");
        }
        let metadata = if tag == "@SFV" || tag == "@SFA" {
            let streams = if tag == "@SFV" {
                &mut self.videos
            } else {
                &mut self.audios
            };
            let index = streams
                .iter()
                .position(|s| s["channel"] == channel)
                .unwrap_or_else(|| {
                    streams.push(json!({"channel":channel,"metadata":null,"packets":[]}));
                    streams.len() - 1
                });
            if kind == 0 {
                streams[index]["packets"].as_array_mut().ok_or("Invalid stream packets")?.push(json!({"start":start,"end":end,"time":utf::be(data,16,4)?,"rate":utf::be(data,20,4)?}));
            }
            kind == 1
        } else if tag == "CRID" {
            kind == 1 || self.at == 0
        } else {
            if !self.ignored.contains(&tag) {
                self.ignored.push(tag.clone());
            }
            false
        };
        if metadata {
            self.pending = Some((tag, channel));
        }
        self.at = next;
        Ok(json!({"next":next,"start":start,"end":end,"metadata":metadata}))
    }
    pub fn metadata(&mut self, data: &[u8]) -> Result<(), &'static str> {
        let value = utf::parse(data)?;
        let (tag, channel) = self.pending.take().ok_or("Unexpected USM metadata")?;
        if tag == "CRID" {
            return Ok(());
        }
        let streams = if tag == "@SFV" {
            &mut self.videos
        } else {
            &mut self.audios
        };
        let stream = streams
            .iter_mut()
            .find(|s| s["channel"] == channel)
            .ok_or("Unknown USM stream")?;
        if !stream["metadata"].is_null() {
            return Err("Duplicate USM stream header");
        }
        stream["metadata"] = value;
        Ok(())
    }
    pub fn finish(&self, total: u64) -> Result<Value, &'static str> {
        if self.at != total || self.pending.is_some() {
            return Err("Truncated USM input");
        }
        let select = |streams: &Vec<Value>| {
            streams
                .iter()
                .find(|s| s["channel"] == 0)
                .or_else(|| streams.first())
                .cloned()
                .unwrap_or(Value::Null)
        };
        let video = select(&self.videos);
        let audio = select(&self.audios);
        if video["metadata"].is_null() || video["packets"].as_array().is_none_or(|p| p.is_empty()) {
            return Err("USM video stream unavailable");
        }
        let m = &video["metadata"];
        if !matches!(m["mpeg_codec"].as_u64(), Some(5 | 9)) {
            return Err("Unsupported USM video codec");
        }
        if ["width", "height", "framerate_n", "framerate_d"]
            .iter()
            .any(|k| {
                !m[k]
                    .as_f64()
                    .is_some_and(|v| v > 0.0 && v <= 9_007_199_254_740_991.0 && v.fract() == 0.0)
            })
        {
            return Err("Invalid USM video dimensions or frame rate");
        }
        Ok(
            json!({"video":video,"audio":audio,"ignored":self.ignored,"videoChannels":self.videos.len(),"audioChannels":self.audios.len()}),
        )
    }
}
