//! stdin frames (`u8 type | u32 len | payload`, little endian) and the gzip "JSDT" timeline file.
use flate2::{write::GzEncoder, Compression};
use std::io::{ErrorKind, Read, Write};

pub const SEGMENT: u8 = 1;
pub const END: u8 = 2;
/// 30 s of PCM is ~1 MB; anything far larger is a broken pipe or a protocol mismatch.
const MAX_PAYLOAD: u32 = 16 << 20;

#[derive(Debug)]
pub struct Segment {
    pub seq: u32,
    pub mp3_bytes: u32,
    pub pcm: Vec<i16>,
    /// Pre-processing linear mean-square energy per 10 ms; NaN = paused / invalid.
    pub loud: Vec<f32>,
}

#[derive(Debug)]
pub enum Frame {
    Segment(Segment),
    End,
}

struct Cursor<'a>(&'a [u8]);

impl Cursor<'_> {
    fn take(&mut self, n: usize) -> Result<&[u8], String> {
        if self.0.len() < n {
            return Err("segment payload truncated".into());
        }
        let (a, b) = self.0.split_at(n);
        self.0 = b;
        Ok(a)
    }
    fn u32(&mut self) -> Result<u32, String> {
        Ok(u32::from_le_bytes(self.take(4)?.try_into().unwrap()))
    }
}

pub fn read_frame(r: &mut impl Read) -> Result<Frame, String> {
    let mut head = [0u8; 5];
    r.read_exact(&mut head).map_err(|e| match e.kind() {
        ErrorKind::UnexpectedEof => "stdin closed before END".to_string(),
        _ => format!("stdin: {e}"),
    })?;
    let len = u32::from_le_bytes(head[1..].try_into().unwrap());
    if len > MAX_PAYLOAD {
        return Err(format!("frame too large: {len}"));
    }
    let mut payload = vec![0u8; len as usize];
    r.read_exact(&mut payload).map_err(|e| format!("stdin payload: {e}"))?;
    match head[0] {
        END if len == 0 => Ok(Frame::End),
        SEGMENT => {
            let mut c = Cursor(&payload);
            let (seq, mp3_bytes, n) = (c.u32()?, c.u32()?, c.u32()? as usize);
            let pcm = c.take(n.checked_mul(2).ok_or("bad nSamples")?)?
                .chunks_exact(2)
                .map(|b| i16::from_le_bytes([b[0], b[1]]))
                .collect();
            let m = c.u32()? as usize;
            let loud = c.take(m.checked_mul(4).ok_or("bad nLoud")?)?
                .chunks_exact(4)
                .map(|b| f32::from_le_bytes(b.try_into().unwrap()))
                .collect();
            if !c.0.is_empty() {
                return Err("segment payload has trailing bytes".into());
            }
            Ok(Frame::Segment(Segment { seq, mp3_bytes, pcm, loud }))
        }
        t => Err(format!("unknown frame type {t} (len {len})")),
    }
}

#[derive(Debug, PartialEq)]
pub struct Timeline {
    pub header: serde_json::Value,
    pub segments: Vec<[u32; 3]>,
    pub turns: Vec<(u32, u32, u8)>,
    pub silences: Vec<(u32, u32)>,
}

pub fn encode(t: &Timeline) -> Vec<u8> {
    let header = serde_json::to_vec(&t.header).unwrap();
    let mut raw = b"JSDT".to_vec();
    raw.push(1);
    raw.extend((header.len() as u32).to_le_bytes());
    raw.extend(header);
    raw.extend((t.segments.len() as u32).to_le_bytes());
    t.segments.iter().flatten().for_each(|x| raw.extend(x.to_le_bytes()));
    raw.extend((t.turns.len() as u32).to_le_bytes());
    for &(a, b, r) in &t.turns {
        raw.extend(a.to_le_bytes());
        raw.extend(b.to_le_bytes());
        raw.push(r);
    }
    raw.extend((t.silences.len() as u32).to_le_bytes());
    for &(a, b) in &t.silences {
        raw.extend(a.to_le_bytes());
        raw.extend(b.to_le_bytes());
    }
    let mut gz = GzEncoder::new(vec![], Compression::best());
    gz.write_all(&raw).unwrap();
    gz.finish().unwrap()
}

#[cfg(test)] // the reader lives in the cloud; this one keeps the round trip honest
pub fn decode(data: &[u8]) -> Result<Timeline, String> {
    let mut raw = vec![];
    flate2::read::GzDecoder::new(data).read_to_end(&mut raw).map_err(|e| format!("gzip: {e}"))?;
    let mut c = Cursor(&raw);
    if c.take(4)? != b"JSDT" || c.take(1)? != [1] {
        return Err("not a JSDT v1 timeline".into());
    }
    let hl = c.u32()? as usize;
    let header = serde_json::from_slice(c.take(hl)?).map_err(|e| format!("header: {e}"))?;
    let n = c.u32()?;
    let segments = (0..n).map(|_| Ok([c.u32()?, c.u32()?, c.u32()?])).collect::<Result<_, String>>()?;
    let n = c.u32()?;
    let turns = (0..n).map(|_| Ok((c.u32()?, c.u32()?, c.take(1)?[0]))).collect::<Result<_, String>>()?;
    let n = c.u32()?;
    let silences = (0..n).map(|_| Ok((c.u32()?, c.u32()?))).collect::<Result<_, String>>()?;
    if !c.0.is_empty() {
        return Err("timeline has trailing bytes".into());
    }
    Ok(Timeline { header, segments, turns, silences })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn segment_bytes(seq: u32, pcm: &[i16], loud: &[f32]) -> Vec<u8> {
        let mut p = vec![];
        p.extend(seq.to_le_bytes());
        p.extend(777u32.to_le_bytes());
        p.extend((pcm.len() as u32).to_le_bytes());
        pcm.iter().for_each(|x| p.extend(x.to_le_bytes()));
        p.extend((loud.len() as u32).to_le_bytes());
        loud.iter().for_each(|x| p.extend(x.to_le_bytes()));
        let mut f = vec![SEGMENT];
        f.extend((p.len() as u32).to_le_bytes());
        f.extend(p);
        f
    }

    #[test]
    fn parses_segment_then_end() {
        let mut bytes = segment_bytes(3, &[1, -2, 32767], &[0.5, f32::NAN]);
        bytes.extend([END, 0, 0, 0, 0]);
        let mut r = bytes.as_slice();
        let Frame::Segment(s) = read_frame(&mut r).unwrap() else { panic!() };
        assert_eq!((s.seq, s.mp3_bytes, s.pcm), (3, 777, vec![1, -2, 32767]));
        assert_eq!(s.loud[0], 0.5);
        assert!(s.loud[1].is_nan());
        assert!(matches!(read_frame(&mut r).unwrap(), Frame::End));
        assert!(read_frame(&mut r).unwrap_err().contains("before END"));
    }

    #[test]
    fn rejects_bad_frames() {
        let mut bytes = segment_bytes(0, &[1, 2], &[]);
        bytes[1] -= 1; // payload length one short → loud count truncated
        bytes.pop();
        assert!(read_frame(&mut bytes.as_slice()).is_err());
        assert!(read_frame(&mut [9u8, 0, 0, 0, 0].as_slice()).unwrap_err().contains("unknown"));
        assert!(read_frame(&mut [SEGMENT, 0, 0, 0, 0x7f].as_slice()).unwrap_err().contains("too large"));
        assert!(read_frame(&mut [SEGMENT, 1].as_slice()).is_err());
    }

    #[test]
    fn timeline_round_trip() {
        let t = Timeline {
            header: serde_json::json!({"naming": "loudness", "sims": null, "nSamples": 123}),
            segments: vec![[0, 10, 480000], [1, 9, 1600]],
            turns: vec![(0, 100, 0), (100, 4000, 1)],
            silences: vec![(5000, 9000)],
        };
        assert_eq!(decode(&encode(&t)).unwrap(), t);
        assert!(decode(b"junk").is_err());
    }
}
