//! 搜尋 daemon 的訊息存檔。
//!
//! LINE 伺服器對次要裝置只留約兩週的歷史，這份存檔是唯一的長期紀錄（從 daemon 開始
//! 跑的那天算起）。平常問 daemon 的 `search`；daemon 是舊版（不認得 search）或沒在跑時，
//! 才自己讀 state 目錄的存檔，結果一樣。

use crate::client;
use serde_json::Value;
use std::collections::HashMap;
use std::path::Path;

#[derive(Clone, Debug)]
pub struct Hit {
    pub id: String,
    pub chat: String,
    pub from_name: String,
    pub text: String,
    pub time: i64,
}

#[derive(Default)]
pub struct Found {
    /// 新到舊，可能只有前面一段
    pub hits: Vec<Hit>,
    /// 符合的總數
    pub total: usize,
    /// 存檔裡有文字的共幾則
    pub searched: usize,
    /// 存檔裡加密過但解不開、所以沒搜到的行數
    pub unreadable: usize,
    /// 搜不了的原因。有這個就不能說「沒有符合的訊息」。
    pub error: Option<String>,
}

pub fn search(query: &str, limit: usize) -> Found {
    let result = match client::search(query, limit) {
        Ok(v) => Ok(reply(&v)),
        Err(e) if e.starts_with("不認得的指令") || e.starts_with("daemon 沒在跑") => {
            search_file(&client::state_dir().join("archive.jsonl"), query)
        }
        Err(e) => Err(e),
    };
    result.unwrap_or_else(|e| Found { error: Some(e), ..Found::default() })
}

/// daemon 的回應。
fn reply(v: &Value) -> Found {
    let count = |k: &str| v.get(k).and_then(Value::as_u64).unwrap_or(0) as usize;
    let rows = v.get("messages").and_then(Value::as_array);
    let hits: Vec<Hit> = rows.into_iter().flatten().filter_map(hit).collect();
    let unreadable = count("unreadable");
    // 一筆都沒有時，不能說成沒有符合的；有找到就照常列出，行數另外顯示
    let error = (unreadable > 0 && hits.is_empty()).then(|| format!("存檔有 {unreadable} 行加密過但解不開，其他的沒有符合"));
    Found { hits, total: count("total"), searched: count("searched"), unreadable, error }
}

fn search_file(path: &Path, query: &str) -> Result<Found, String> {
    let all = load(path)?;
    let hits: Vec<Hit> = find(&all, query).into_iter().cloned().collect();
    Ok(Found { total: hits.len(), hits, searched: all.len(), ..Found::default() })
}

/// 純文字訊息是 text；FLEX 的內容在 flexText，其次 altText。都沒有（圖片之類）就不收。
fn hit(m: &Value) -> Option<Hit> {
    let text = ["text", "flexText", "altText"].iter().map(|k| s(m, k)).find(|t| !t.is_empty())?;
    Some(Hit {
        id: s(m, "id"),
        chat: s(m, "chat"),
        from_name: s(m, "fromName"),
        text: text.replace('\n', " "),
        time: m.get("time").and_then(Value::as_i64).unwrap_or(0),
    })
}

/// 讀進整份存檔，新到舊。同一個 id 可能有好幾筆（重連重寫、編輯後的新版）：內容用最後一個
/// 解得開的版本，時間用第一筆 —— 跟 daemon 的 archive.ts 同一套。
fn load(path: &Path) -> Result<Vec<Hit>, String> {
    // 斷電留下的半行可能斷在一個中文字中間，不能因為那幾個位元組就整份讀不進來。
    let raw = match std::fs::read(path) {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => vec![], // 還沒有存檔
        Err(e) => return Err(format!("存檔讀不了：{e}")),
    };
    let raw = String::from_utf8_lossy(&raw);
    let mut at: HashMap<String, usize> = HashMap::new();
    let mut rows: Vec<Value> = Vec::new();
    for line in raw.lines() {
        if encrypted(line) {
            return Err("存檔已加密，要由 daemon 讀：請先啟動 daemon；開著的話請更新它".into());
        }
        let Ok(mut m) = serde_json::from_str::<Value>(line) else { continue };
        if !m.is_object() {
            continue;
        }
        let id = s(&m, "id");
        match at.get(&id).copied() {
            None => {
                at.insert(id, rows.len());
                rows.push(m);
            }
            Some(i) => {
                if !failed(&m) || failed(&rows[i]) {
                    m["time"] = rows[i]["time"].clone();
                    rows[i] = m;
                }
            }
        }
    }
    let mut hits: Vec<Hit> = rows.iter().filter_map(hit).collect();
    hits.sort_by(|a, b| b.time.cmp(&a.time));
    Ok(hits)
}

fn failed(m: &Value) -> bool {
    m.get("decryptFailed").and_then(Value::as_bool) == Some(true)
}

/// 加密過的行：enil<數字>.
fn encrypted(line: &str) -> bool {
    line.strip_prefix("enil")
        .and_then(|rest| rest.split_once('.'))
        .is_some_and(|(v, _)| !v.is_empty() && v.bytes().all(|b| b.is_ascii_digit()))
}

/// 空白分開的每個詞都要出現（不分大小寫），發話者名字也算。
fn find<'a>(all: &'a [Hit], query: &str) -> Vec<&'a Hit> {
    let terms: Vec<String> = query.split_whitespace().map(str::to_lowercase).collect();
    if terms.is_empty() {
        return vec![];
    }
    all.iter()
        .filter(|h| {
            let hay = format!("{} {}", h.text, h.from_name).to_lowercase();
            terms.iter().all(|t| hay.contains(t.as_str()))
        })
        .collect()
}

fn s(v: &Value, k: &str) -> String {
    v.get(k).and_then(Value::as_str).unwrap_or("").to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn load_and_find() {
        let path = std::env::temp_dir().join(format!("enil-archive-test-{}.jsonl", std::process::id()));
        std::fs::write(
            &path,
            [
                r#"{"id":"1","chat":"cA","fromName":"Alice","text":"明天開會\n記得帶筆電","time":100}"#,
                r#"{"id":"2","chat":"cA","fromName":"Bob","text":"","flexText":"訂單已出貨","altText":"您有新訊息","time":200}"#,
                r#"{"id":"1","chat":"cA","fromName":"Alice","text":"明天開會\n記得帶筆電","time":100}"#,
                r#"{"id":"3","chat":"cB","fromName":"Alice","text":"","contentType":"IMAGE","time":300}"#,
                "壞掉的一行",
                r#"{"id":"4","chat":"cB","fromName":"Carol","text":"MEETING moved","time":400}"#,
            ]
            .join("\n"),
        )
        .unwrap();
        let all = load(&path).unwrap();
        std::fs::remove_file(&path).unwrap();

        // 去重、沒有文字的（圖片）不收、壞掉的行跳過、新到舊、換行壓成空白。
        let ids: Vec<i64> = all.iter().map(|h| h.time).collect();
        assert_eq!(ids, [400, 200, 100]);
        assert_eq!(all[2].text, "明天開會 記得帶筆電");
        // FLEX 用 flexText，不是「您有新訊息」。
        assert_eq!(all[1].text, "訂單已出貨");

        assert_eq!(find(&all, "meeting").len(), 1); // 不分大小寫
        assert_eq!(find(&all, "開會 筆電").len(), 1); // 每個詞都要有
        assert_eq!(find(&all, "開會 出貨").len(), 0);
        assert_eq!(find(&all, "alice").len(), 1); // 發話者名字也算
        assert!(find(&all, "   ").is_empty());
    }

    #[test]
    fn unreadable_lines() {
        let hit = serde_json::json!({ "id": "1", "chat": "c", "fromName": "a", "text": "x", "time": 1 });
        let some = reply(&serde_json::json!({ "total": 1, "searched": 5, "unreadable": 2, "messages": [hit] }));
        assert_eq!((some.hits.len(), some.unreadable, some.error), (1, 2, None));
        let none = reply(&serde_json::json!({ "total": 0, "searched": 5, "unreadable": 2, "messages": [] }));
        assert!(none.error.is_some_and(|e| e.contains("2 行")));
        // 舊 daemon 沒有這個欄位
        let old = reply(&serde_json::json!({ "total": 0, "searched": 5, "messages": [] }));
        assert_eq!((old.unreadable, old.error), (0, None));
    }

    #[test]
    fn edited_and_encrypted() {
        let path = std::env::temp_dir().join(format!("enil-archive-test2-{}.jsonl", std::process::id()));
        let rows = [
            r#"{"id":"1","chat":"cA","fromName":"Alice","text":"七點見","time":100}"#,
            r#"{"id":"2","chat":"cA","fromName":"Bob","text":"好","time":200}"#,
            r#"{"id":"1","chat":"cA","fromName":"Alice","text":"八點見","time":999}"#,
            r#"{"id":"2","chat":"cA","fromName":"Bob","text":"","decryptFailed":true,"time":200}"#,
        ]
        .join("\n");
        std::fs::write(&path, &rows).unwrap();
        // 編輯過的找得到新版、找不到舊版，位置不變；解不開的後來版本不蓋掉看得懂的。
        assert_eq!(search_file(&path, "八點").unwrap().hits[0].time, 100);
        assert_eq!(search_file(&path, "七點").unwrap().total, 0);
        let bob = search_file(&path, "bob").unwrap();
        assert_eq!((bob.total, bob.searched), (1, 2));

        // 有加密的行：講清楚，不是 0 筆。
        std::fs::write(&path, format!("{rows}\nenil1.abcd1234.xxxx")).unwrap();
        let err = search_file(&path, "八點").err();
        std::fs::remove_file(&path).unwrap();
        assert!(err.is_some_and(|e| e.contains("已加密")));
        // 還沒有存檔是 0 筆；有卻讀不了（這裡拿目錄當檔案）要講。
        assert_eq!(search_file(&path, "八點").unwrap().total, 0);
        let err = search_file(&std::env::temp_dir(), "八點").err();
        assert!(err.is_some_and(|e| e.contains("存檔讀不了")));
        assert!(encrypted("enil2.k.x") && !encrypted("enil.k") && !encrypted("enilx.k") && !encrypted("壞掉的一行"));
    }
}
