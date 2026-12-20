//! Which model search by meaning uses, where it comes from and where it is
//! kept. It is downloaded when the user asks for it, like the Whisper and
//! voice models, and never bundled with the app.

use std::path::{Path, PathBuf};

/// One file of a model.
pub(crate) struct ModelFile {
    pub file_name: &'static str,
    pub url: &'static str,
    pub size_bytes: u64,
    /// SHA-256 of the file, lowercase hex.
    pub sha256: &'static str,
}

/// How long a run of tokens the network is given.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Sequence {
    /// As long as the sentence is.
    Open,
    /// Always this many, padded. For an export that takes no other length;
    /// the catalogue has none today (padding costs time: see `MODEL`).
    #[cfg_attr(not(test), allow(dead_code))]
    Fixed(usize),
}

pub(crate) struct MeaningModel {
    /// Stable identifier. Part of what every vector is filed under: vectors
    /// of two models cannot be compared. It has to change with anything
    /// that changes the vectors: the files, `max_tokens`, a prefix.
    pub id: &'static str,
    /// Shown to the user.
    pub name: &'static str,
    /// The network, in ONNX form.
    pub network: ModelFile,
    /// Its tokenizer (`tokenizer.json`).
    pub tokenizer: ModelFile,
    pub licence: &'static str,
    /// Where the model and its licence are published.
    pub source: &'static str,
    /// Length of its vectors.
    pub dim: usize,
    /// A text is cut to this many tokens.
    pub max_tokens: usize,
    /// The tokenizer's padding token.
    pub pad_token: &'static str,
    pub sequence: Sequence,
    /// Written before what the user typed, for a model trained with one.
    pub query_prefix: &'static str,
    /// Written before a claim, for a model trained with one.
    pub passage_prefix: &'static str,
    /// The least a claim has to be like the question to be a result. Below
    /// it the model is only saying "both are sentences". (A result also has
    /// to be near the best one: `embedder::best_matches`.)
    pub floor: f32,
}

impl MeaningModel {
    pub(crate) fn files(&self) -> [&ModelFile; 2] {
        [&self.tokenizer, &self.network]
    }

    /// What a download of the model fetches.
    pub(crate) fn size_bytes(&self) -> u64 {
        self.files().iter().map(|file| file.size_bytes).sum()
    }
}

/// `sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2`, the
/// full-precision ONNX export, at one pinned revision.
///
/// Fetched and run on 2026-12-20. The sizes and hashes below are of the files
/// as downloaded, and equal the ones Hugging Face publishes for that revision.
/// What was measured with them, in this app's own engine (four x86 cores):
///
/// - about a second to load, about 20 ms a sentence, and close to 1.4 GB of
///   memory while loading (about 0.9 GB once loaded);
/// - the same sentence said another way, in English or Swedish, scores 0.5 to
///   0.9 against a claim; an unrelated question scores under 0.3, with a
///   handful between 0.3 and 0.4. Hence `floor`. A single word or a term of
///   art often scores under it against a claim that is about it: that is
///   what the search by words, which runs first, is for.
///
/// Two alternatives were run and left: the 8-bit variant of this model
/// (a quarter of the download, the same matches, but 35 times slower in this
/// engine), and `intfloat/multilingual-e5-small` (no better at ranking here,
/// and every question scores 0.7 to 0.85 against every claim, which leaves
/// no way to say "nothing matches").
///
/// The sequence is left open: padded to a fixed 128 tokens the same twelve
/// sentences took twenty times as long.
static MODEL: MeaningModel = MeaningModel {
    id: "paraphrase-multilingual-minilm-l12-v2",
    name: "Multilingual MiniLM (sentence meaning)",
    network: ModelFile {
        file_name: "model.onnx",
        url: "https://huggingface.co/sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2/resolve/e8f8c211226b894fcb81acc59f3b34ba3efd5f42/onnx/model.onnx",
        size_bytes: 470_301_610,
        sha256: "10f7a088420252b26caf819236ca2c9d2987afd0fc06fec7553b542a5655a05a",
    },
    tokenizer: ModelFile {
        file_name: "tokenizer.json",
        url: "https://huggingface.co/sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2/resolve/e8f8c211226b894fcb81acc59f3b34ba3efd5f42/tokenizer.json",
        size_bytes: 9_081_518,
        sha256: "2c3387be76557bd40970cec13153b3bbf80407865484b209e655e5e4729076b8",
    },
    licence: "Apache-2.0 (sentence-transformers)",
    source: "https://huggingface.co/sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2",
    dim: 384,
    max_tokens: 128,
    pad_token: "<pad>",
    sequence: Sequence::Open,
    query_prefix: "",
    passage_prefix: "",
    floor: 0.35,
};

/// The model search by meaning uses. One today.
pub(crate) fn catalogue() -> &'static MeaningModel {
    &MODEL
}

/// `~/.notesage/knowledge-models/`.
pub(crate) fn default_models_dir() -> PathBuf {
    dirs::home_dir().unwrap_or_else(|| PathBuf::from(".")).join(".notesage").join("knowledge-models")
}

/// `~/.notesage/knowledge-vectors.db`.
pub(crate) fn default_store_path() -> PathBuf {
    dirs::home_dir().unwrap_or_else(|| PathBuf::from(".")).join(".notesage").join("knowledge-vectors.db")
}

/// The folder the files of `model` are in.
pub(crate) fn model_dir(dir: &Path, model: &MeaningModel) -> PathBuf {
    dir.join(model.id)
}

pub(crate) fn file_path(dir: &Path, model: &MeaningModel, file: &ModelFile) -> PathBuf {
    model_dir(dir, model).join(file.file_name)
}

/// The partial file a download of `file` is written to (and continued from).
pub(crate) fn temp_path(dir: &Path, model: &MeaningModel, file: &ModelFile) -> PathBuf {
    model_dir(dir, model).join(format!("{}.downloading", file.file_name))
}

fn file_installed(dir: &Path, model: &MeaningModel, file: &ModelFile) -> bool {
    std::fs::metadata(file_path(dir, model, file))
        .map(|meta| meta.is_file() && meta.len() == file.size_bytes)
        .unwrap_or(false)
}

/// A model counts as installed when each of its files is there with the
/// catalogue size (the hash was checked when it was downloaded).
pub(crate) fn is_installed(dir: &Path, model: &MeaningModel) -> bool {
    model.files().iter().all(|file| file_installed(dir, model, file))
}

/// The files of `model` that still have to be downloaded.
pub(crate) fn missing_files<'m>(dir: &Path, model: &'m MeaningModel) -> Vec<&'m ModelFile> {
    model.files().into_iter().filter(|file| !file_installed(dir, model, file)).collect()
}

/// Remove the model's files and partial downloads, and its folder when that
/// leaves it empty.
pub(crate) fn delete(dir: &Path, model: &MeaningModel) -> Result<(), String> {
    for file in model.files() {
        let temp = temp_path(dir, model, file);
        for path in [file_path(dir, model, file), temp.clone()] {
            match std::fs::remove_file(&path) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(format!("Could not delete {}: {e}", path.display())),
            }
        }
        // The record of which version a partial download held goes with it.
        let _ = std::fs::remove_file(crate::commands::transcribe::model_download::validator_path(&temp));
    }
    // Only when empty: anything else in there is not ours to delete.
    let _ = std::fs::remove_dir(model_dir(dir, model));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::knowledge::meaning::embedder::testing::TINY_MODEL;

    fn install(dir: &Path, model: &MeaningModel) {
        std::fs::create_dir_all(model_dir(dir, model)).unwrap();
        for file in model.files() {
            let handle = std::fs::File::create(file_path(dir, model, file)).unwrap();
            handle.set_len(file.size_bytes).unwrap();
        }
    }

    #[test]
    fn a_model_is_installed_when_every_file_has_its_size() {
        let dir = tempfile::tempdir().unwrap();
        assert!(!is_installed(dir.path(), &TINY_MODEL));
        assert_eq!(missing_files(dir.path(), &TINY_MODEL).len(), 2);

        install(dir.path(), &TINY_MODEL);
        assert!(is_installed(dir.path(), &TINY_MODEL));
        assert!(missing_files(dir.path(), &TINY_MODEL).is_empty());

        // A truncated copy of one file is not the model.
        std::fs::write(file_path(dir.path(), &TINY_MODEL, &TINY_MODEL.network), b"abc").unwrap();
        assert!(!is_installed(dir.path(), &TINY_MODEL));
        let missing = missing_files(dir.path(), &TINY_MODEL);
        assert_eq!(missing.len(), 1);
        assert_eq!(missing[0].file_name, TINY_MODEL.network.file_name);
    }

    #[test]
    fn deleting_takes_the_files_the_partials_and_the_empty_folder() {
        let dir = tempfile::tempdir().unwrap();
        install(dir.path(), &TINY_MODEL);
        let temp = temp_path(dir.path(), &TINY_MODEL, &TINY_MODEL.network);
        std::fs::write(&temp, b"partial").unwrap();
        std::fs::write(crate::commands::transcribe::model_download::validator_path(&temp), b"etag").unwrap();

        delete(dir.path(), &TINY_MODEL).unwrap();
        assert!(!model_dir(dir.path(), &TINY_MODEL).exists());
        // Nothing to delete is not an error.
        delete(dir.path(), &TINY_MODEL).unwrap();
    }

    #[test]
    fn deleting_leaves_a_file_that_is_not_the_models() {
        let dir = tempfile::tempdir().unwrap();
        install(dir.path(), &TINY_MODEL);
        let other = model_dir(dir.path(), &TINY_MODEL).join("notes.txt");
        std::fs::write(&other, b"keep").unwrap();
        delete(dir.path(), &TINY_MODEL).unwrap();
        assert!(other.exists());
        assert!(!is_installed(dir.path(), &TINY_MODEL));
    }

    #[test]
    fn the_catalogue_is_well_formed() {
        let model = catalogue();
        assert!(!model.id.is_empty() && !model.name.is_empty());
        assert!(!model.licence.is_empty() && model.source.starts_with("https://"));
        assert!(model.dim > 0 && model.max_tokens > 8);
        assert!(model.floor > 0.0 && model.floor < 1.0);
        for file in model.files() {
            // Only ever from Hugging Face, where the account plumbing sends
            // the request, and at a pinned revision: the hash is of that file.
            assert!(crate::commands::hf_account::is_hf_url(file.url), "{}", file.url);
            assert!(file.url.contains("/resolve/") && !file.url.contains("/resolve/main/"), "{}", file.url);
            assert!(file.url.ends_with(file.file_name), "{}", file.url);
            assert_eq!(file.sha256.len(), 64, "{}", file.file_name);
            assert!(file.sha256.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));
            assert!(file.size_bytes > 100_000, "{}", file.file_name);
        }
        assert_ne!(model.network.file_name, model.tokenizer.file_name);
    }

    #[test]
    fn the_size_of_a_model_is_the_size_of_its_files() {
        assert_eq!(TINY_MODEL.size_bytes(), 10);
    }
}
