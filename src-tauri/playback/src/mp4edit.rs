//! Symphonia 0.5 exposes the media timeline, without applying the movie's
//! edit list. Read just one continuous, unit-rate edit. Leave multi-track,
//! empty, repeated or otherwise complex edits to the compatibility player.
use crate::{Failure, Result};
use std::io::{Read, Seek, SeekFrom};
use std::ops::Range;

fn bytes<const N: usize>(file: &mut impl Read) -> Result<[u8; N]> {
    let mut data = [0; N];
    file.read_exact(&mut data).map_err(|_| Failure::Corrupt)?;
    Ok(data)
}

fn child(
    file: &mut (impl Read + Seek),
    parent: Range<u64>,
    name: &[u8; 4],
) -> Result<Option<Range<u64>>> {
    let mut at = parent.start;
    for _ in 0..256 {
        if at == parent.end {
            return Ok(None);
        }
        if parent.end - at < 8 {
            return Err(Failure::Corrupt);
        }
        file.seek(SeekFrom::Start(at)).map_err(|_| Failure::Io)?;
        let size = u32::from_be_bytes(bytes(file)?);
        let kind = bytes::<4>(file)?;
        let (length, header) = match size {
            0 => (parent.end - at, 8),
            1 if parent.end - at >= 16 => (u64::from_be_bytes(bytes(file)?), 16),
            _ => (u64::from(size), 8),
        };
        if length < header || length > parent.end - at {
            return Err(Failure::Corrupt);
        }
        if &kind == name {
            return Ok(Some(at + header..at + length));
        }
        at += length;
    }
    Err(Failure::Unsupported)
}

pub(super) fn presentation(
    file: &mut (impl Read + Seek),
    size: u64,
    rate: u32,
    frames: u64,
) -> Result<Range<u64>> {
    let movie = child(file, 0..size, b"moov")?.ok_or(Failure::Unsupported)?;
    let track = child(file, movie.clone(), b"trak")?.ok_or(Failure::Corrupt)?;
    let Some(edits) = child(file, track, b"edts")? else {
        return Ok(0..frames);
    };
    let list = child(file, edits, b"elst")?.ok_or(Failure::Corrupt)?;
    let mut entry = file.take(list.end - list.start);
    let version = bytes::<4>(&mut entry)?[0];
    if u32::from_be_bytes(bytes(&mut entry)?) != 1 {
        return Err(Failure::Unsupported);
    }
    let (ticks, start) = match version {
        0 => (
            u64::from(u32::from_be_bytes(bytes(&mut entry)?)),
            u64::from(u32::from_be_bytes(bytes(&mut entry)?)),
        ),
        1 => (
            u64::from_be_bytes(bytes(&mut entry)?),
            u64::from_be_bytes(bytes(&mut entry)?),
        ),
        _ => return Err(Failure::Unsupported),
    };
    // A negative media time is an empty edit. Also avoid unbounded pre-roll.
    if start >= u64::from(rate) || u32::from_be_bytes(bytes(&mut entry)?) != 0x10000 {
        return Err(Failure::Unsupported);
    }
    let mvhd = child(file, movie, b"mvhd")?.ok_or(Failure::Corrupt)?;
    let mut header = file.take(mvhd.end - mvhd.start);
    match bytes::<4>(&mut header)?[0] {
        0 => {
            bytes::<8>(&mut header)?;
        }
        1 => {
            bytes::<16>(&mut header)?;
        }
        _ => return Err(Failure::Unsupported),
    }
    let scale = u64::from(u32::from_be_bytes(bytes(&mut header)?));
    if scale == 0 {
        return Err(Failure::Corrupt);
    }
    let length = ticks
        .checked_mul(rate.into())
        .and_then(|v| v.checked_add(scale / 2))
        .ok_or(Failure::Corrupt)?
        / scale;
    let end = start
        .checked_add(length)
        .ok_or(Failure::Corrupt)?
        .min(frames);
    if end <= start {
        return Err(Failure::Unsupported);
    }
    Ok(start..end)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn atom(name: &[u8; 4], body: &[u8]) -> Vec<u8> {
        [
            ((body.len() + 8) as u32).to_be_bytes().as_slice(),
            name,
            body,
        ]
        .concat()
    }

    #[test]
    fn bounds_every_atom_and_rejects_unsupported_timelines() {
        let edit = |count: u32, start: u64| {
            let record = [
                1u32 << 24,
                count,
                0,
                1500,
                (start >> 32) as u32,
                start as u32,
                65536,
            ];
            let body: Vec<_> = record.into_iter().flat_map(u32::to_be_bytes).collect();
            let header = atom(b"mvhd", &[&[0; 12][..], &1000u32.to_be_bytes()].concat());
            let track = atom(b"trak", &atom(b"edts", &atom(b"elst", &body)));
            atom(b"moov", &[header, track].concat())
        };
        let read =
            |data: &[u8]| presentation(&mut Cursor::new(data), data.len() as u64, 48000, 96000);
        let normal = edit(1, 1024);
        assert_eq!(read(&normal), Ok(1024..73024));
        for n in 0..normal.len() {
            assert!(read(&normal[..n]).is_err());
        }
        assert_eq!(read(&edit(2, 0)), Err(Failure::Unsupported));
        assert_eq!(read(&edit(1, u64::MAX)), Err(Failure::Unsupported));
        assert!(read(&[0, 0, 0, 1, b'm', b'o', b'o', b'v']).is_err());
    }
}
