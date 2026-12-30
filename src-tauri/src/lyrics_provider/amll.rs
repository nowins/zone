use serde::Serialize;
use serde_json::Value;

/// Drop unused fields before serialization. The consumer still applies
/// filename validation, whitespace handling and artist formatting.
#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) struct IndexRow {
    raw_lyric_file: String,
    title: Option<String>,
    artists: Vec<String>,
    album: Option<String>,
    netease_id: Option<String>,
}

pub(crate) fn project_index(content: &str) -> Vec<IndexRow> {
    content
        .trim_start_matches('\u{feff}')
        .lines()
        .filter_map(|line| {
            let mut row: Value = serde_json::from_str(line).ok()?;
            let Value::String(raw_lyric_file) = row.get_mut("rawLyricFile")?.take() else {
                return None;
            };
            let mut entry = IndexRow {
                raw_lyric_file,
                ..IndexRow::default()
            };
            for pair in row.get_mut("metadata")?.as_array_mut()? {
                let Some([key, values]) = pair.as_array_mut().map(Vec::as_mut_slice) else {
                    continue;
                };
                let (Some(key), Value::Array(values)) = (key.as_str(), values.take()) else {
                    continue;
                };
                let mut strings = values.into_iter().filter_map(|v| match v {
                    Value::String(s) => Some(s),
                    _ => None,
                });
                // As in the raw reader, the last well-formed pair wins,
                // even if its value array contains no strings.
                match key {
                    "musicName" => entry.title = strings.next(),
                    "artists" => entry.artists = strings.collect(),
                    "album" => entry.album = strings.next(),
                    "ncmMusicId" => entry.netease_id = strings.next(),
                    _ => {}
                }
            }
            Some(entry)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn projects_only_search_metadata_without_changing_last_key_semantics() {
        let input = json!({
            "rawLyricFile":"001.ttml", "unrelated":true, "metadata":[
                ["unused",["irrelevant"]],["musicName",["first"]],["musicName",[1,"second"]],
                ["album",["one"]],["album",[]],["album","bad"],["artists",[true,"A","B"]],
                ["ncmMusicId",["42"]],["artists",["C"],3], null
            ]
        });
        let source = format!("\u{feff}{input}\r\nnull\n[]\n{{}}\ninvalid\n{input}");
        let rows = project_index(&source);
        assert_eq!(rows.len(), 2);
        let expected = json!({"rawLyricFile":"001.ttml", "title":"second",
            "artists":["A","B"], "album":null, "neteaseId":"42"});
        assert_eq!(
            serde_json::to_value(rows).unwrap(),
            json!([expected, expected])
        );
    }
}
