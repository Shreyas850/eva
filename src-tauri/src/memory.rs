use crate::types::{MemoryChunk, MemoryStatus};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

/// Notes memory — the user's notes folder is Eva's source of truth.
/// Indexes .md/.markdown/.txt files, chunks by heading/paragraph, retrieves
/// with BM25 blended with optional embedding similarity (hybrid search).
const SUPPORTED: [&str; 3] = ["md", "markdown", "txt"];
const MAX_FILE_BYTES: u64 = 512 * 1024;
const MAX_CHUNK_CHARS: usize = 1800;

#[derive(Debug, Clone)]
struct IndexedChunk {
    id: String,
    path: String,
    title: String,
    text: String,
    tokens: Vec<String>,
}

fn tokenize(text: &str) -> Vec<String> {
    text.to_lowercase()
        .replace(|c: char| !c.is_alphanumeric() && c != '-', " ")
        .split_whitespace()
        .filter(|t| t.len() > 1)
        .map(|t| t.to_string())
        .collect()
}

fn cosine(a: &[f64], b: &[f64]) -> f64 {
    let (mut dot, mut na, mut nb) = (0.0, 0.0, 0.0);
    for i in 0..a.len().min(b.len()) {
        dot += a[i] * b[i];
        na += a[i] * a[i];
        nb += b[i] * b[i];
    }
    if na == 0.0 || nb == 0.0 { 0.0 } else { dot / (na.sqrt() * nb.sqrt()) }
}

fn chunk_text(path: &str, title: &str, text: &str) -> Vec<IndexedChunk> {
    let mut chunks = Vec::new();
    // Split on headings (#..### at line start), then hard-wrap long sections.
    let mut sections: Vec<String> = Vec::new();
    let mut current = String::new();
    for line in text.lines() {
        let trimmed = line.trim_start();
        let heading = (trimmed.starts_with("# ") || trimmed.starts_with("## ") || trimmed.starts_with("### "))
            && !current.is_empty();
        if heading {
            sections.push(std::mem::take(&mut current));
        }
        current.push_str(line);
        current.push('\n');
    }
    if !current.trim().is_empty() {
        sections.push(current);
    }

    let mut i = 0;
    for section in &sections {
        let trimmed = section.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed.chars().count() <= MAX_CHUNK_CHARS {
            chunks.push(IndexedChunk {
                id: format!("{path}#{i}"),
                path: path.into(),
                title: title.into(),
                text: trimmed.into(),
                tokens: tokenize(trimmed),
            });
            i += 1;
        } else {
            let mut buf = String::new();
            for para in trimmed.split("\n\n") {
                if buf.chars().count() + para.chars().count() > MAX_CHUNK_CHARS && !buf.is_empty() {
                    chunks.push(IndexedChunk {
                        id: format!("{path}#{i}"),
                        path: path.into(),
                        title: title.into(),
                        text: buf.clone(),
                        tokens: tokenize(&buf),
                    });
                    i += 1;
                    buf = para.to_string();
                } else {
                    if !buf.is_empty() {
                        buf.push_str("\n\n");
                    }
                    buf.push_str(para);
                }
            }
            if !buf.is_empty() {
                chunks.push(IndexedChunk {
                    id: format!("{path}#{i}"),
                    path: path.into(),
                    title: title.into(),
                    text: buf.clone(),
                    tokens: tokenize(&buf),
                });
                i += 1;
            }
        }
    }
    chunks
}

pub struct NotesMemory {
    folder: String,
    chunks: Vec<IndexedChunk>,
    vectors: HashMap<String, Vec<f64>>,
    doc_freq: HashMap<String, usize>,
    avg_len: f64,
    error: Option<String>,
}

impl Default for NotesMemory {
    fn default() -> Self {
        Self {
            folder: String::new(),
            chunks: Vec::new(),
            vectors: HashMap::new(),
            doc_freq: HashMap::new(),
            avg_len: 0.0,
            error: None,
        }
    }
}

impl NotesMemory {
    pub fn load(&mut self, folder: &str) -> MemoryStatus {
        self.folder = folder.to_string();
        self.chunks.clear();
        self.vectors.clear();
        self.doc_freq.clear();
        self.error = None;

        if folder.is_empty() {
            self.error = Some("No notes folder configured. Set one in Settings → Memory.".into());
            return self.status();
        }
        if !Path::new(folder).exists() {
            self.error = Some(format!("Notes folder does not exist: {folder}"));
            return self.status();
        }

        let mut files = Vec::new();
        collect(Path::new(folder), &mut files);
        for file in files {
            let Ok(meta) = std::fs::metadata(&file) else { continue };
            if meta.len() > MAX_FILE_BYTES {
                continue;
            }
            let Ok(text) = std::fs::read_to_string(&file) else { continue };
            let title = title_for(&file, &text);
            let rel = file
                .strip_prefix(folder)
                .map(|p| p.to_string_lossy().replace('\\', "/"))
                .unwrap_or_else(|_| file.to_string_lossy().to_string());
            self.chunks.extend(chunk_text(&rel, &title, &text));
        }
        self.build_index();
        self.status()
    }

    pub fn reload(&mut self) -> MemoryStatus {
        let folder = self.folder.clone();
        self.load(&folder)
    }

    pub fn status(&self) -> MemoryStatus {
        let files = self.chunks.iter().map(|c| &c.path).collect::<HashSet<_>>().len();
        MemoryStatus {
            folder: self.folder.clone(),
            files,
            chunks: self.chunks.len(),
            ready: self.error.is_none() && !self.chunks.is_empty(),
            error: self.error.clone(),
        }
    }

    pub fn folder_path(&self) -> &str {
        &self.folder
    }

    pub fn search(&self, query: &str, top_k: usize, query_vector: Option<&[f64]>) -> Vec<MemoryChunk> {
        if self.chunks.is_empty() {
            return Vec::new();
        }
        let q_tokens = tokenize(query);
        if q_tokens.is_empty() {
            return Vec::new();
        }
        let n = self.chunks.len() as f64;
        let (k1, b) = (1.4f64, 0.75f64);
        let mut scored: Vec<(f64, &IndexedChunk)> = Vec::new();

        for chunk in &self.chunks {
            let mut tf: HashMap<&str, usize> = HashMap::new();
            for t in &chunk.tokens {
                *tf.entry(t.as_str()).or_default() += 1;
            }
            let dl = chunk.tokens.len().max(1) as f64;
            let mut score = 0.0;
            for qt in &q_tokens {
                if let Some(f) = tf.get(qt.as_str()) {
                    let f = *f as f64;
                    let df = *self.doc_freq.get(qt).unwrap_or(&0) as f64;
                    let idf = (1.0 + (n - df + 0.5) / (df + 0.5)).ln();
                    score += idf * ((f * (k1 + 1.0)) / (f + k1 * (1.0 - b + (b * dl) / self.avg_len.max(1.0))));
                }
            }
            let title_tokens = tokenize(&chunk.title);
            for qt in &q_tokens {
                if title_tokens.contains(qt) {
                    score += 2.5;
                }
            }
            if let (Some(vec), Some(qv)) = (self.vectors.get(&chunk.id), query_vector) {
                score = score * 0.6 + cosine(qv, vec) * 6.0;
            }
            if score > 0.0 {
                scored.push((score, chunk));
            }
        }
        scored.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
        scored
            .into_iter()
            .take(top_k)
            .map(|(score, c)| MemoryChunk {
                id: c.id.clone(),
                path: c.path.clone(),
                title: c.title.clone(),
                text: c.text.clone(),
                score: (score * 100.0).round() / 100.0,
            })
            .collect()
    }

    pub fn format_context(chunks: &[MemoryChunk]) -> String {
        chunks
            .iter()
            .map(|c| format!("--- Note: {} ({}) ---\n{}", c.path, c.title, c.text))
            .collect::<Vec<_>>()
            .join("\n\n")
    }

    /// Append a fact to eva-memory.md in the notes folder and reindex.
    pub fn remember(&mut self, fact: &str) -> Result<String, String> {
        if self.folder.is_empty() || !Path::new(&self.folder).exists() {
            return Err("No notes folder configured. Set one in Settings → Memory first.".into());
        }
        let file = Path::new(&self.folder).join("eva-memory.md");
        let date = iso_date();
        let entry = format!("\n- [{date}] {}\n", fact.trim());
        if !file.exists() {
            std::fs::write(&file, format!("# Eva's memory\n\nFacts Eva has remembered at the user's request.\n{entry}"))
                .map_err(|e| e.to_string())?;
        } else {
            use std::io::Write;
            let mut f = std::fs::OpenOptions::new().append(true).open(&file).map_err(|e| e.to_string())?;
            f.write_all(entry.as_bytes()).map_err(|e| e.to_string())?;
        }
        self.reload();
        Ok(file.to_string_lossy().to_string())
    }

    pub fn set_vectors(&mut self, vectors: HashMap<String, Vec<f64>>) {
        self.vectors = vectors;
    }

    pub fn set_vector(&mut self, id: String, vector: Vec<f64>) {
        self.vectors.insert(id, vector);
    }

    pub fn chunks_for_embedding(&self) -> Vec<(String, String)> {
        self.chunks
            .iter()
            .filter(|c| !self.vectors.contains_key(&c.id))
            .map(|c| (c.id.clone(), format!("{}\n{}", c.title, c.text)))
            .collect()
    }

    fn build_index(&mut self) {
        self.doc_freq.clear();
        let mut total = 0usize;
        for chunk in &self.chunks {
            total += chunk.tokens.len();
            let seen: HashSet<&String> = chunk.tokens.iter().collect();
            for t in seen {
                *self.doc_freq.entry(t.clone()).or_default() += 1;
            }
        }
        self.avg_len = if self.chunks.is_empty() { 0.0 } else { total as f64 / self.chunks.len() as f64 };
    }
}

fn iso_date() -> String {
    // YYYY-MM-DD from unix time without external crates.
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let days = (secs / 86400) as i64;
    // civil-from-days algorithm (Howard Hinnant)
    let z = days + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!("{y:04}-{m:02}-{d:02}")
}

fn collect(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') {
            continue;
        }
        let path = entry.path();
        if path.is_dir() {
            collect(&path, out);
        } else if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
            if SUPPORTED.contains(&ext.to_lowercase().as_str()) {
                out.push(path);
            }
        }
    }
}

fn title_for(file: &Path, text: &str) -> String {
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix("# ") {
            return rest.trim().to_string();
        }
    }
    file.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write as _;

    fn fixture(test_name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("eva-notes-test-{}-{}", std::process::id(), test_name));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        let mut f = std::fs::File::create(dir.join("aurora.md")).unwrap();
        writeln!(f, "# Aurora\n\nThe Aurora launch date is March 15. The dashboard is for indie creators.\n\n## Database\n\nThe database migration deadline is Friday and must not slip.").unwrap();
        let mut f = std::fs::File::create(dir.join("prefs.md")).unwrap();
        writeln!(f, "# Preferences\n\nBe concise. Use bullet points for lists. Never commit without asking.").unwrap();
        let mut f = std::fs::File::create(dir.join("sub/standup.md")).unwrap();
        writeln!(f, "# Standup\n\nStandup is at 9:30 every weekday.").unwrap();
        dir
    }

    #[test]
    fn indexes_markdown_recursively() {
        let mut mem = NotesMemory::default();
        let status = mem.load(fixture("index").to_str().unwrap());
        assert!(status.ready);
        assert_eq!(status.files, 3);
        assert!(status.chunks >= 3);
    }

    #[test]
    fn retrieves_most_relevant_chunk() {
        let mut mem = NotesMemory::default();
        mem.load(fixture("relevant").to_str().unwrap());
        let hits = mem.search("when is the Aurora launch date?", 3, None);
        assert!(!hits.is_empty());
        assert!(hits[0].text.contains("March 15"));
    }

    #[test]
    fn title_matches_rank_higher() {
        let mut mem = NotesMemory::default();
        mem.load(fixture("title").to_str().unwrap());
        let hits = mem.search("standup time", 3, None);
        assert!(!hits.is_empty());
        assert_eq!(hits[0].title, "Standup");
    }

    #[test]
    fn unrelated_query_returns_empty() {
        let mut mem = NotesMemory::default();
        mem.load(fixture("unrelated").to_str().unwrap());
        assert!(mem.search("quantum chromodynamics", 3, None).is_empty());
    }

    #[test]
    fn missing_folder_errors() {
        let mut mem = NotesMemory::default();
        let status = mem.load("/definitely/not/a/real/path");
        assert!(!status.ready);
        assert!(status.error.is_some());
    }

    #[test]
    fn semantic_blend_ranks_by_vector() {
        let mut mem = NotesMemory::default();
        mem.load(fixture("semantic").to_str().unwrap());
        // Fake vectors: chunks about the launch get [1,0], others [0,1].
        let vectors: HashMap<String, Vec<f64>> = mem
            .chunks
            .iter()
            .map(|c| {
                let v = if c.text.to_lowercase().contains("launch") { vec![1.0, 0.0] } else { vec![0.0, 1.0] };
                (c.id.clone(), v)
            })
            .collect();
        mem.set_vectors(vectors);
        let hits = mem.search("when is the release?", 3, Some(&[1.0, 0.0]));
        assert!(!hits.is_empty());
        assert!(hits[0].text.contains("March 15"));
    }

    #[test]
    fn remember_appends_and_reindexes() {
        let dir = fixture("remember");
        let mut mem = NotesMemory::default();
        mem.load(dir.to_str().unwrap());
        let file = mem.remember("The staging server is called borealis.").unwrap();
        assert!(file.ends_with("eva-memory.md"));
        let hits = mem.search("staging server borealis", 3, None);
        assert!(!hits.is_empty());
        assert!(hits[0].text.contains("borealis"));
    }
}
