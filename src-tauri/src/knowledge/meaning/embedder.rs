//! Turning a sentence into a vector, so that two sentences that say the same
//! thing in different words (or in different languages) end up close.
//!
//! The model is a sentence-embedding transformer in ONNX form, run with
//! `tract` like the voice model of speaker identification: pure Rust, on this
//! Mac, nothing sent anywhere. Everything model-specific is here and in
//! `models`; the rest of search by meaning only sees [`Embedder`].

use super::models::{MeaningModel, Sequence};
use parking_lot::Mutex;
use std::path::Path;
use tokenizers::Tokenizer;
use tract_onnx::prelude::*;

/// What a text is to the search. Some models are trained to tell the two
/// apart and want each announced with its own prefix.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TextKind {
    /// What the user typed.
    Query,
    /// A claim to be found.
    Passage,
}

pub(crate) trait Embedder: Send + Sync {
    /// Length of every vector.
    fn dim(&self) -> usize;
    /// The vector of `text`, of length 1.
    fn embed(&self, text: &str, kind: TextKind) -> Result<Vec<f32>, String>;
}

/// How alike two vectors of length 1 are: 1 the same, 0 unrelated.
pub(crate) fn similarity(a: &[f32], b: &[f32]) -> f32 {
    a.iter().zip(b).map(|(x, y)| x * y).sum()
}

/// A result has to be at least this much of the best one. Next to a claim
/// that says what was asked (0.8), one at the floor (0.35) is noise; next to
/// a best of 0.4 it is as good as anything found.
pub(crate) const NEAR_BEST: f32 = 0.5;

/// The results among `scored` (an id and how alike it is to the question),
/// best first, at most `limit`: at least `floor`, and at least
/// [`NEAR_BEST`] of the best. Equally alike: lower id first.
pub(crate) fn best_matches(mut scored: Vec<(i64, f32)>, floor: f32, limit: usize) -> Vec<(i64, f32)> {
    scored.retain(|(_, alike)| *alike >= floor);
    scored.sort_by(|a, b| b.1.total_cmp(&a.1).then(a.0.cmp(&b.0)));
    if let Some(best) = scored.first().map(|(_, alike)| *alike) {
        scored.retain(|(_, alike)| *alike >= best * NEAR_BEST);
    }
    scored.truncate(limit);
    scored
}

/// Scale `vector` to length 1. A vector of zeros (or with a number in it
/// that is not finite) stays zeros: it is then like nothing.
pub(crate) fn normalise(mut vector: Vec<f32>) -> Vec<f32> {
    let length = vector.iter().map(|x| f64::from(*x) * f64::from(*x)).sum::<f64>().sqrt();
    if !length.is_finite() || length < 1e-12 {
        vector.iter_mut().for_each(|x| *x = 0.0);
        return vector;
    }
    vector.iter_mut().for_each(|x| *x = (f64::from(*x) / length) as f32);
    vector
}

/// The mean of the rows of `tokens` (`rows` x `dim`, row after row) that
/// `mask` keeps. Padding is not part of the sentence and must not pull the
/// mean towards whatever the model wrote there.
pub(crate) fn mean_pool(tokens: &[f32], dim: usize, mask: &[i64]) -> Vec<f32> {
    let mut sum = vec![0f64; dim];
    let mut kept = 0usize;
    for (row, keep) in tokens.chunks_exact(dim).zip(mask) {
        if *keep == 0 {
            continue;
        }
        kept += 1;
        for (total, value) in sum.iter_mut().zip(row) {
            *total += f64::from(*value);
        }
    }
    let count = kept.max(1) as f64;
    sum.into_iter().map(|total| (total / count) as f32).collect()
}

type Plan = SimplePlan<TypedFact, Box<dyn TypedOp>, Graph<TypedFact, Box<dyn TypedOp>>>;

/// Which of the tokenizer's outputs an input of the model takes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Feed {
    Ids,
    Mask,
    Types,
}

fn feed_for(input_name: &str) -> Option<Feed> {
    match input_name {
        "input_ids" => Some(Feed::Ids),
        "attention_mask" => Some(Feed::Mask),
        "token_type_ids" => Some(Feed::Types),
        _ => None,
    }
}

/// The network of an ONNX file that has been read.
///
/// An export can carry the shape of every value inside the network, worked
/// out for a batch of any size. Those notes contradict the one sentence at a
/// time this is run with, and the engine then refuses the file (the 8-bit
/// variants of the catalogue's model do it). It works the shapes out again
/// from the inputs, so the notes are dropped.
pub(crate) fn network_from(mut proto: tract_onnx::pb::ModelProto) -> TractResult<InferenceModel> {
    if let Some(graph) = proto.graph.as_mut() {
        graph.value_info.clear();
    }
    tract_onnx::onnx().model_for_proto_model(&proto)
}

pub(crate) struct TractEmbedder {
    tokenizer: Tokenizer,
    /// `tract` runs a plan from one thread at a time here: a query waits for
    /// the claim being prepared, which is a fraction of a second.
    plan: Mutex<Plan>,
    feeds: Vec<Feed>,
    sequence: Sequence,
    pad_id: i64,
    query_prefix: &'static str,
    passage_prefix: &'static str,
    dim: usize,
}

impl TractEmbedder {
    /// Load the model's two files from `dir`.
    pub(crate) fn load(dir: &Path, model: &'static MeaningModel) -> Result<Self, String> {
        let tokenizer = Tokenizer::from_file(dir.join(model.tokenizer.file_name))
            .map_err(|e| format!("Could not load the tokenizer of {}: {e}", model.name))?;
        let failed = |e: TractError| format!("Could not load {}: {e}", model.name);
        let proto = tract_onnx::onnx().proto_model_for_path(dir.join(model.network.file_name)).map_err(failed)?;
        let network = network_from(proto).map_err(failed)?;
        Self::build(tokenizer, network, model)
    }

    /// From a tokenizer and a network that are already in memory.
    pub(crate) fn build(
        mut tokenizer: Tokenizer,
        network: InferenceModel,
        model: &'static MeaningModel,
    ) -> Result<Self, String> {
        let failed = |e: TractError| format!("Could not load {}: {e}", model.name);

        tokenizer
            .with_truncation(Some(tokenizers::TruncationParams { max_length: model.max_tokens, ..Default::default() }))
            .map_err(|e| format!("Could not set up the tokenizer of {}: {e}", model.name))?;
        // Padding is done here, to the length the plan takes.
        tokenizer.with_padding(None);
        let pad_id = tokenizer.token_to_id(model.pad_token).map(i64::from).unwrap_or(0);

        let mut feeds = Vec::new();
        for outlet in network.input_outlets().map_err(failed)? {
            let name = &network.node(outlet.node).name;
            feeds.push(feed_for(name).ok_or_else(|| format!("{} has an input this app does not know: {name}", model.name))?);
        }
        if !feeds.contains(&Feed::Ids) {
            return Err(format!("{} takes no token ids", model.name));
        }

        // One sentence at a time. Its length is left open, so a short claim
        // costs a short run, unless the model has to be given a fixed one.
        let length: TDim = match model.sequence {
            Sequence::Open => network.symbols.sym("S").to_dim(),
            Sequence::Fixed(length) => length.to_dim(),
        };
        let mut network = network;
        for index in 0..feeds.len() {
            let fact = InferenceFact::dt_shape(i64::datum_type(), tvec![1.to_dim(), length.clone()]);
            network = network.with_input_fact(index, fact).map_err(failed)?;
        }
        let plan = network.into_optimized().and_then(|m| m.into_runnable()).map_err(failed)?;

        let mut embedder = Self {
            tokenizer,
            plan: Mutex::new(plan),
            feeds,
            sequence: model.sequence,
            pad_id,
            query_prefix: model.query_prefix,
            passage_prefix: model.passage_prefix,
            dim: 0,
        };
        // One run: finds the output size, and fails here rather than in the
        // middle of a search if the file is not this model.
        embedder.dim = embedder.run("a")?.len();
        if embedder.dim == 0 {
            return Err(format!("{} returned an empty vector", model.name));
        }
        if embedder.dim != model.dim {
            return Err(format!(
                "{} returned vectors of length {}, expected {}",
                model.name, embedder.dim, model.dim
            ));
        }
        Ok(embedder)
    }

    fn run(&self, text: &str) -> Result<Vec<f32>, String> {
        let encoding = self.tokenizer.encode(text, true).map_err(|e| format!("Could not tokenize: {e}"))?;
        let mut ids: Vec<i64> = encoding.get_ids().iter().map(|id| i64::from(*id)).collect();
        let mut mask: Vec<i64> = encoding.get_attention_mask().iter().map(|m| i64::from(*m)).collect();
        let mut types: Vec<i64> = encoding.get_type_ids().iter().map(|t| i64::from(*t)).collect();
        if ids.is_empty() {
            return Err("Could not tokenize: nothing came out".into());
        }
        if let Sequence::Fixed(length) = self.sequence {
            ids.resize(length, self.pad_id);
            mask.resize(length, 0);
            types.resize(length, 0);
        }
        let length = ids.len();

        let mut inputs: TVec<TValue> = tvec!();
        for feed in &self.feeds {
            let values = match feed {
                Feed::Ids => &ids,
                Feed::Mask => &mask,
                Feed::Types => &types,
            };
            let tensor =
                Tensor::from_shape(&[1, length], values).map_err(|e| format!("Embedding model input: {e}"))?;
            inputs.push(tensor.into());
        }
        let outputs = self.plan.lock().run(inputs).map_err(|e| format!("The embedding model failed: {e}"))?;
        let output = outputs.first().ok_or("The embedding model returned nothing")?;
        let view = output.to_array_view::<f32>().map_err(|e| format!("Embedding model output: {e}"))?;
        let values: Vec<f32> = view.iter().copied().collect();
        let pooled = match view.shape() {
            // One vector for each token: the sentence is their mean.
            [1, tokens, dim] if *tokens == length && *dim > 0 => mean_pool(&values, *dim, &mask),
            // Already one vector for the sentence.
            [1, _] => values,
            shape => return Err(format!("The embedding model returned an unexpected shape: {shape:?}")),
        };
        Ok(normalise(pooled))
    }
}

impl Embedder for TractEmbedder {
    fn dim(&self) -> usize {
        self.dim
    }

    fn embed(&self, text: &str, kind: TextKind) -> Result<Vec<f32>, String> {
        let prefix = match kind {
            TextKind::Query => self.query_prefix,
            TextKind::Passage => self.passage_prefix,
        };
        if prefix.is_empty() {
            self.run(text)
        } else {
            self.run(&format!("{prefix}{text}"))
        }
    }
}

#[cfg(test)]
pub(crate) mod testing {
    //! Stand-ins for the model: a real (tiny) network and tokenizer for the
    //! tests of [`TractEmbedder`], and a counting bag-of-words embedder for
    //! the tests of everything built on [`Embedder`].

    use super::*;
    use crate::knowledge::meaning::models::ModelFile;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tract_onnx::pb;

    pub(crate) const TINY_DIM: usize = 4;

    /// The words the tiny tokenizer knows, by id. Anything else is `[UNK]`.
    pub(crate) const TINY_VOCAB: &[&str] =
        &["[PAD]", "[CLS]", "[SEP]", "[UNK]", "tea", "coffee", "is", "warm", "cold", "query", "passage", ":"];

    const fn file(file_name: &'static str) -> ModelFile {
        ModelFile { file_name, url: "https://example.invalid/file", size_bytes: 5, sha256: "" }
    }

    pub(crate) static TINY_MODEL: MeaningModel = TINY_MODEL_COPY;
    pub(crate) static TINY_FIXED_MODEL: MeaningModel = MeaningModel { sequence: Sequence::Fixed(6), ..TINY_MODEL_COPY };
    pub(crate) static TINY_PREFIX_MODEL: MeaningModel =
        MeaningModel { query_prefix: "query: ", passage_prefix: "passage: ", max_tokens: 8, ..TINY_MODEL_COPY };
    /// A wrong idea of how long the vectors are.
    pub(crate) static TINY_WRONG_DIM_MODEL: MeaningModel = MeaningModel { dim: 7, ..TINY_MODEL_COPY };

    // A `static` cannot be spread into another one; a `const` can.
    const TINY_MODEL_COPY: MeaningModel = MeaningModel {
        id: "tiny-test-model",
        name: "Tiny test model",
        network: file("model.onnx"),
        tokenizer: file("tokenizer.json"),
        licence: "none",
        source: "https://example.invalid",
        dim: TINY_DIM,
        max_tokens: 6,
        pad_token: "[PAD]",
        sequence: Sequence::Open,
        query_prefix: "",
        passage_prefix: "",
        floor: 0.5,
    };

    /// A word-level tokenizer: lowercase, split on spaces and punctuation,
    /// `[CLS] … [SEP]` around the sentence.
    pub(crate) fn tiny_tokenizer() -> Tokenizer {
        let vocab: Vec<String> = TINY_VOCAB.iter().enumerate().map(|(id, word)| format!("{word:?}: {id}")).collect();
        let special = |id: usize| {
            format!(
                r#"{{"id": {id}, "content": {:?}, "single_word": false, "lstrip": false, "rstrip": false, "normalized": false, "special": true}}"#,
                TINY_VOCAB[id]
            )
        };
        let json = format!(
            r#"{{
              "version": "1.0",
              "truncation": null,
              "padding": null,
              "added_tokens": [{}, {}, {}, {}],
              "normalizer": {{"type": "Lowercase"}},
              "pre_tokenizer": {{"type": "Whitespace"}},
              "post_processor": {{
                "type": "TemplateProcessing",
                "single": [
                  {{"SpecialToken": {{"id": "[CLS]", "type_id": 0}}}},
                  {{"Sequence": {{"id": "A", "type_id": 0}}}},
                  {{"SpecialToken": {{"id": "[SEP]", "type_id": 0}}}}
                ],
                "pair": [{{"Sequence": {{"id": "A", "type_id": 0}}}}, {{"Sequence": {{"id": "B", "type_id": 1}}}}],
                "special_tokens": {{
                  "[CLS]": {{"id": "[CLS]", "ids": [1], "tokens": ["[CLS]"]}},
                  "[SEP]": {{"id": "[SEP]", "ids": [2], "tokens": ["[SEP]"]}}
                }}
              }},
              "decoder": null,
              "model": {{"type": "WordLevel", "vocab": {{{}}}, "unk_token": "[UNK]"}}
            }}"#,
            special(0),
            special(1),
            special(2),
            special(3),
            vocab.join(", ")
        );
        json.parse().expect("the tiny tokenizer is valid")
    }

    fn value(name: &str, elem: pb::tensor_proto::DataType, dims: &[&str]) -> pb::ValueInfoProto {
        use pb::tensor_shape_proto::{dimension::Value, Dimension};
        let dim = dims
            .iter()
            .map(|dim| Dimension {
                denotation: String::new(),
                value: Some(match dim.parse::<i64>() {
                    Ok(size) => Value::DimValue(size),
                    Err(_) => Value::DimParam(dim.to_string()),
                }),
            })
            .collect();
        pb::ValueInfoProto {
            name: name.to_string(),
            r#type: Some(pb::TypeProto {
                denotation: String::new(),
                value: Some(pb::type_proto::Value::TensorType(pb::type_proto::Tensor {
                    elem_type: elem as i32,
                    shape: Some(pb::TensorShapeProto { dim }),
                })),
            }),
            doc_string: String::new(),
        }
    }

    fn node(op: &str, inputs: &[&str], output: &str, attribute: Vec<pb::AttributeProto>) -> pb::NodeProto {
        pb::NodeProto {
            input: inputs.iter().map(|name| name.to_string()).collect(),
            output: vec![output.to_string()],
            name: format!("{op}_{output}"),
            op_type: op.to_string(),
            attribute,
            ..Default::default()
        }
    }

    fn int_attr(name: &str, i: i64) -> pb::AttributeProto {
        pb::AttributeProto {
            name: name.to_string(),
            r#type: pb::attribute_proto::AttributeType::Int as i32,
            i,
            ..Default::default()
        }
    }

    fn floats(name: &str, dims: &[i64], data: Vec<f32>) -> pb::TensorProto {
        pb::TensorProto {
            dims: dims.to_vec(),
            data_type: pb::tensor_proto::DataType::Float as i32,
            float_data: data,
            name: name.to_string(),
            ..Default::default()
        }
    }

    /// The row of the tiny network's table for the word with this id. The
    /// words that matter to the tests each point their own way; `[PAD]`
    /// points somewhere loud, so that a test notices if padding is counted.
    pub(crate) fn tiny_row(id: usize) -> [f32; TINY_DIM] {
        match TINY_VOCAB[id] {
            "[PAD]" => [90.0, 90.0, 90.0, 90.0],
            "tea" => [4.0, 0.0, 0.0, 0.0],
            "coffee" => [0.0, 4.0, 0.0, 0.0],
            "warm" => [0.0, 0.0, 4.0, 0.0],
            "cold" => [0.0, 0.0, 0.0, 4.0],
            "query" => [-8.0, 0.0, 0.0, 0.0],
            "passage" => [0.0, -8.0, 0.0, 0.0],
            _ => [0.0; TINY_DIM],
        }
    }

    /// A network with the inputs and the output of a sentence-embedding
    /// transformer and none of its insides: a token's vector is its row of a
    /// table. Padding is NOT zeroed (a real model does not zero it either),
    /// so leaving it out of the mean is the pooling's job.
    pub(crate) fn tiny_network(inputs: &[&str]) -> InferenceModel {
        network_from(tiny_proto(inputs)).expect("the tiny network is valid")
    }

    /// [`tiny_network`] as the file it would be read from.
    pub(crate) fn tiny_proto(inputs: &[&str]) -> pb::ModelProto {
        use pb::tensor_proto::DataType::{Float, Int64};
        let table: Vec<f32> = (0..TINY_VOCAB.len()).flat_map(tiny_row).collect();
        let mut nodes = vec![node("Gather", &["table", "input_ids"], "tokens", vec![int_attr("axis", 0)])];
        let mut last = "tokens";
        if inputs.contains(&"token_type_ids") {
            nodes.push(node("Gather", &["types", "token_type_ids"], "kinds", vec![int_attr("axis", 0)]));
            nodes.push(node("Add", &[last, "kinds"], "typed", vec![]));
            last = "typed";
        }
        if inputs.contains(&"attention_mask") {
            // Used, so that the input is part of the graph, but only to add
            // zero: `(mask - mask)` as a number for every token.
            nodes.push(node("Sub", &["attention_mask", "attention_mask"], "zero_i", vec![]));
            nodes.push(node("Cast", &["zero_i"], "zero_f", vec![int_attr("to", Float as i64)]));
            nodes.push(node("Unsqueeze", &["zero_f", "axes"], "zero_u", vec![]));
            nodes.push(node("Add", &[last, "zero_u"], "masked", vec![]));
            last = "masked";
        }
        nodes.push(node("Identity", &[last], "last_hidden_state", vec![]));
        let graph = pb::GraphProto {
            name: "tiny".into(),
            node: nodes,
            initializer: vec![
                floats("table", &[TINY_VOCAB.len() as i64, TINY_DIM as i64], table),
                floats("types", &[2, TINY_DIM as i64], vec![0.0; 2 * TINY_DIM]),
                pb::TensorProto {
                    dims: vec![1],
                    data_type: Int64 as i32,
                    int64_data: vec![2],
                    name: "axes".into(),
                    ..Default::default()
                },
            ],
            input: inputs.iter().map(|name| value(name, Int64, &["batch", "sequence"])).collect(),
            output: vec![value("last_hidden_state", Float, &["batch", "sequence", "4"])],
            ..Default::default()
        };
        pb::ModelProto {
            ir_version: 8,
            opset_import: vec![pb::OperatorSetIdProto { domain: String::new(), version: 13 }],
            graph: Some(graph),
            ..Default::default()
        }
    }

    /// A shape note for a value inside the tiny network, of the kind an
    /// exporter leaves behind.
    pub(crate) fn tiny_note(name: &str, dims: &[&str]) -> pb::ValueInfoProto {
        value(name, pb::tensor_proto::DataType::Float, dims)
    }

    pub(crate) fn tiny_embedder(model: &'static MeaningModel) -> TractEmbedder {
        TractEmbedder::build(tiny_tokenizer(), tiny_network(&["input_ids", "attention_mask", "token_type_ids"]), model)
            .unwrap()
    }

    /// An embedder that needs no model: a text's vector counts its words,
    /// each word in a slot picked by its letters. Texts that share words are
    /// alike, texts that share none are not. It counts its runs.
    pub(crate) struct WordsEmbedder {
        pub(crate) runs: AtomicUsize,
        /// Fail on a text containing this.
        pub(crate) fail_on: Option<&'static str>,
    }

    /// Wide enough that two of the handful of words a test uses do not share a
    /// slot.
    pub(crate) const WORDS_DIM: usize = 1024;

    impl WordsEmbedder {
        pub(crate) fn new() -> Self {
            Self { runs: AtomicUsize::new(0), fail_on: None }
        }

        pub(crate) fn runs(&self) -> usize {
            self.runs.load(Ordering::SeqCst)
        }
    }

    impl Embedder for WordsEmbedder {
        fn dim(&self) -> usize {
            WORDS_DIM
        }

        fn embed(&self, text: &str, _kind: TextKind) -> Result<Vec<f32>, String> {
            self.runs.fetch_add(1, Ordering::SeqCst);
            if self.fail_on.is_some_and(|needle| text.contains(needle)) {
                return Err(format!("cannot embed {text:?}"));
            }
            let mut vector = vec![0f32; WORDS_DIM];
            for word in text.to_lowercase().split(|c: char| !c.is_alphanumeric()).filter(|word| !word.is_empty()) {
                // FNV-1a.
                let slot = word.bytes().fold(0xcbf2_9ce4_8422_2325u64, |acc, byte| (acc ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)) as usize;
                vector[slot % WORDS_DIM] += 1.0;
            }
            Ok(normalise(vector))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::testing::*;
    use super::*;

    fn close(a: &[f32], b: &[f32]) -> bool {
        a.len() == b.len() && a.iter().zip(b).all(|(x, y)| (x - y).abs() < 1e-5)
    }

    #[test]
    fn normalising_gives_length_one_and_leaves_nothing_as_nothing() {
        let unit = normalise(vec![3.0, 4.0]);
        assert!(close(&unit, &[0.6, 0.8]));
        assert_eq!(normalise(vec![0.0, 0.0]), vec![0.0, 0.0]);
        assert_eq!(normalise(vec![f32::NAN, 1.0]), vec![0.0, 0.0]);
        assert_eq!(normalise(vec![f32::INFINITY, 1.0]), vec![0.0, 0.0]);
        assert!((similarity(&unit, &unit) - 1.0).abs() < 1e-6);
        assert_eq!(similarity(&normalise(vec![1.0, 0.0]), &normalise(vec![0.0, 5.0])), 0.0);
    }

    #[test]
    fn a_result_is_over_the_floor_and_not_far_behind_the_best() {
        let scored = vec![(1, 0.36), (2, 0.80), (3, 0.41), (4, 0.34), (5, 0.80)];
        // 0.36 is over the floor, but under half of the best.
        assert_eq!(best_matches(scored.clone(), 0.35, 10), vec![(2, 0.80), (5, 0.80), (3, 0.41)]);
        assert_eq!(best_matches(scored.clone(), 0.35, 2), vec![(2, 0.80), (5, 0.80)]);
        // With no strong result, what is over the floor is what was found.
        assert_eq!(best_matches(vec![(1, 0.36), (3, 0.41), (4, 0.34)], 0.35, 10), vec![(3, 0.41), (1, 0.36)]);
        assert!(best_matches(vec![(4, 0.34)], 0.35, 10).is_empty());
        assert!(best_matches(Vec::new(), 0.35, 10).is_empty());
    }

    #[test]
    fn the_mean_leaves_out_what_the_mask_leaves_out() {
        let tokens = [1.0, 2.0, 3.0, 4.0, 100.0, 100.0];
        assert_eq!(mean_pool(&tokens, 2, &[1, 1, 0]), vec![2.0, 3.0]);
        assert_eq!(mean_pool(&tokens, 2, &[1, 1, 1]), vec![104.0 / 3.0, 106.0 / 3.0]);
        // Nothing kept is nothing, not a division by zero.
        assert_eq!(mean_pool(&tokens, 2, &[0, 0, 0]), vec![0.0, 0.0]);
    }

    #[test]
    fn a_sentence_is_the_mean_of_its_tokens_at_length_one() {
        let embedder = tiny_embedder(&TINY_MODEL);
        assert_eq!(embedder.dim(), TINY_DIM);

        // [CLS] tea is warm [SEP]: only "tea" and "warm" point anywhere.
        let tea_warm = embedder.embed("Tea is warm", TextKind::Passage).unwrap();
        let half = std::f32::consts::FRAC_1_SQRT_2;
        assert!(close(&tea_warm, &[half, 0.0, half, 0.0]), "{tea_warm:?}");

        // The same again, and whichever kind of text it is called.
        assert_eq!(tea_warm, embedder.embed("Tea is warm", TextKind::Passage).unwrap());
        assert_eq!(tea_warm, embedder.embed("tea   is  WARM", TextKind::Query).unwrap());

        let coffee_cold = embedder.embed("coffee is cold", TextKind::Passage).unwrap();
        let tea_cold = embedder.embed("tea is cold", TextKind::Passage).unwrap();
        assert!(similarity(&tea_warm, &tea_cold) > similarity(&tea_warm, &coffee_cold));
        assert_eq!(similarity(&tea_warm, &coffee_cold), 0.0);
    }

    #[test]
    fn a_long_text_is_cut_to_what_the_model_takes() {
        // Six tokens: [CLS] + four words + [SEP]. "cold" is the fifth word.
        let embedder = tiny_embedder(&TINY_MODEL);
        let cut = embedder.embed("tea is is warm cold cold cold", TextKind::Passage).unwrap();
        assert!(close(&cut, &embedder.embed("tea is is warm", TextKind::Passage).unwrap()), "{cut:?}");
    }

    #[test]
    fn a_text_of_unknown_words_or_of_nothing_is_like_nothing() {
        let embedder = tiny_embedder(&TINY_MODEL);
        assert_eq!(embedder.embed("zebra crossing", TextKind::Passage).unwrap(), vec![0.0; TINY_DIM]);
        assert_eq!(embedder.embed("", TextKind::Passage).unwrap(), vec![0.0; TINY_DIM]);
    }

    #[test]
    fn padding_to_a_fixed_length_does_not_change_the_vector() {
        let open = tiny_embedder(&TINY_MODEL);
        let fixed = tiny_embedder(&TINY_FIXED_MODEL);
        for text in ["tea", "tea is warm", "coffee is cold cold", "tea is is warm cold cold cold"] {
            let a = open.embed(text, TextKind::Passage).unwrap();
            let b = fixed.embed(text, TextKind::Passage).unwrap();
            assert!(close(&a, &b), "{text}: {a:?} vs {b:?}");
        }
    }

    #[test]
    fn a_model_that_wants_its_texts_announced_gets_the_prefix() {
        let embedder = tiny_embedder(&TINY_PREFIX_MODEL);
        let query = embedder.embed("tea", TextKind::Query).unwrap();
        let passage = embedder.embed("tea", TextKind::Passage).unwrap();
        // "query" points against "tea"; "passage" points another way.
        assert!(query[0] < 0.0 && query[1] == 0.0, "{query:?}");
        assert!(passage[0] > 0.0 && passage[1] < 0.0, "{passage:?}");
    }

    #[test]
    fn a_model_without_token_types_or_mask_is_fed_what_it_takes() {
        let embedder =
            TractEmbedder::build(tiny_tokenizer(), tiny_network(&["input_ids", "attention_mask"]), &TINY_MODEL)
                .unwrap();
        let ids_only = TractEmbedder::build(tiny_tokenizer(), tiny_network(&["input_ids"]), &TINY_MODEL).unwrap();
        let full = tiny_embedder(&TINY_MODEL);
        let expected = full.embed("tea is cold", TextKind::Passage).unwrap();
        assert!(close(&embedder.embed("tea is cold", TextKind::Passage).unwrap(), &expected));
        assert!(close(&ids_only.embed("tea is cold", TextKind::Passage).unwrap(), &expected));
    }

    #[test]
    fn a_network_that_is_not_the_catalogues_model_is_refused_when_it_is_loaded() {
        let unknown_input = TractEmbedder::build(tiny_tokenizer(), tiny_network(&["input_ids", "pixels"]), &TINY_MODEL);
        assert!(unknown_input.err().unwrap().contains("pixels"));

        let wrong_dim = TractEmbedder::build(
            tiny_tokenizer(),
            tiny_network(&["input_ids", "attention_mask", "token_type_ids"]),
            &TINY_WRONG_DIM_MODEL,
        );
        assert!(wrong_dim.err().unwrap().contains("length 4, expected 7"));
    }

    #[test]
    fn files_that_are_not_a_model_are_an_error_not_a_panic() {
        let dir = tempfile::tempdir().unwrap();
        assert!(TractEmbedder::load(dir.path(), &TINY_MODEL).err().unwrap().contains("tokenizer"));

        std::fs::write(dir.path().join("tokenizer.json"), tiny_tokenizer().to_string(false).unwrap()).unwrap();
        std::fs::write(dir.path().join("model.onnx"), b"this is not an onnx file").unwrap();
        assert!(TractEmbedder::load(dir.path(), &TINY_MODEL).err().unwrap().starts_with("Could not load Tiny test model"));
    }

    #[test]
    fn shape_notes_an_exporter_left_in_the_file_do_not_stop_it_loading() {
        // "tokens" is [1, sequence, 4] the way this app runs the network; the
        // note says its first size is whatever "batch" is and its last is 9.
        let mut proto = tiny_proto(&["input_ids", "attention_mask", "token_type_ids"]);
        proto.graph.as_mut().unwrap().value_info.push(tiny_note("tokens", &["batch", "sequence", "9"]));

        // Taken at its word, the file cannot be built...
        let as_written = tract_onnx::onnx()
            .model_for_proto_model(&proto)
            .map_err(|e| e.to_string())
            .and_then(|network| TractEmbedder::build(tiny_tokenizer(), network, &TINY_MODEL).map(|_| ()));
        assert!(as_written.is_err(), "the note is expected to contradict the network");

        // ...and read the way a model file is read, it gives the same
        // vectors as a file without the note.
        let noted = TractEmbedder::build(tiny_tokenizer(), network_from(proto).unwrap(), &TINY_MODEL).unwrap();
        let plain = tiny_embedder(&TINY_MODEL);
        let text = "warm tea";
        assert!(close(&noted.embed(text, TextKind::Passage).unwrap(), &plain.embed(text, TextKind::Passage).unwrap()));
    }

    /// The catalogue's model itself. Not run by a plain `cargo test` (it
    /// shows as ignored): the model is a 479 MB download. To run it, put the
    /// two files in a folder under their catalogue names and
    ///
    /// ```text
    /// NOTESAGE_MEANING_MODEL_DIR=<folder> cargo test the_real_model -- --ignored
    /// ```
    #[test]
    #[ignore = "needs the downloaded model: set NOTESAGE_MEANING_MODEL_DIR"]
    fn the_real_model_tells_meaning_apart() {
        use sha2::{Digest, Sha256};
        let dir = std::path::PathBuf::from(
            std::env::var_os("NOTESAGE_MEANING_MODEL_DIR").expect("NOTESAGE_MEANING_MODEL_DIR names the model's folder"),
        );
        let model = crate::knowledge::meaning::models::catalogue();

        // The files are the ones the catalogue pins.
        for file in model.files() {
            let bytes = std::fs::read(dir.join(file.file_name)).unwrap();
            assert_eq!(bytes.len() as u64, file.size_bytes, "{}", file.file_name);
            let hash: String = Sha256::digest(&bytes).iter().map(|byte| format!("{byte:02x}")).collect();
            assert_eq!(hash, file.sha256, "{}", file.file_name);
        }

        let started = std::time::Instant::now();
        let embedder = TractEmbedder::load(&dir, model).unwrap();
        eprintln!("loaded in {} ms", started.elapsed().as_millis());
        assert_eq!(embedder.dim(), model.dim);

        let claims = [
            "Coffee late in the day delays sleep.",
            "Koffein sent på dagen gör det svårare att somna.",
            "The central bank left the policy rate unchanged in November.",
            "Solar panels produce half as much electricity in December.",
            "Sourdough needs at least twelve hours of fermentation at room temperature.",
            "The night train from Stockholm to Narvik takes nineteen hours.",
        ];
        let started = std::time::Instant::now();
        let vectors: Vec<Vec<f32>> =
            claims.iter().map(|claim| embedder.embed(claim, TextKind::Passage).unwrap()).collect();
        eprintln!("{} claims in {} ms", claims.len(), started.elapsed().as_millis());
        let found = |question: &str| -> Vec<i64> {
            let query = embedder.embed(question, TextKind::Query).unwrap();
            let scored: Vec<(i64, f32)> =
                vectors.iter().enumerate().map(|(index, vector)| (index as i64, similarity(&query, vector))).collect();
            eprintln!("{question}: {scored:?}");
            best_matches(scored, model.floor, 10).into_iter().map(|(index, _)| index).collect()
        };

        // Other words, and the other language, find the claim; no word of
        // either question is in the claims it finds.
        let mut caffeine = found("Does caffeine keep you awake?");
        caffeine.sort_unstable();
        assert_eq!(caffeine, vec![0, 1]);
        let mut kaffe = found("Håller kaffe en vaken på kvällen?");
        kaffe.sort_unstable();
        assert_eq!(kaffe, vec![0, 1]);
        assert_eq!(found("How do photovoltaics do in winter?"), vec![3]);
        assert_eq!(found("tåg till Norge"), vec![5]);
        // A question about nothing in there finds nothing.
        assert_eq!(found("how to tie a bowline knot"), Vec::<i64>::new());
        assert_eq!(found("the weather on Mars"), Vec::<i64>::new());

        // A text far longer than the model reads is cut, not refused.
        let long = "Coffee late in the day delays sleep. ".repeat(200);
        assert_eq!(embedder.embed(&long, TextKind::Passage).unwrap().len(), model.dim);
        // And nothing at all is still a vector.
        assert_eq!(embedder.embed("", TextKind::Query).unwrap().len(), model.dim);
    }

    #[test]
    fn the_words_embedder_puts_texts_that_share_words_closer() {
        let embedder = WordsEmbedder::new();
        let a = embedder.embed("green tea is warm", TextKind::Passage).unwrap();
        let b = embedder.embed("Warm green tea", TextKind::Query).unwrap();
        let c = embedder.embed("quarterly revenue forecast", TextKind::Passage).unwrap();
        assert!(similarity(&a, &b) > 0.8);
        assert!(similarity(&a, &c) < 0.2);
        assert_eq!(embedder.runs(), 3);
        assert_eq!(a.len(), WORDS_DIM);
    }
}
