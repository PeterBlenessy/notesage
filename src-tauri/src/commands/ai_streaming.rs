use serde::{Deserialize, Serialize};
use serde_json;
use tauri::Emitter;
use futures::StreamExt;
use super::ChatMessage;
use super::ai::{ToolCall, ToolDefinition};
use super::constants;
use super::tool_execution::*;
use super::segment_builder::*;
use super::utf8_chunk_decoder::{floor_char_boundary, Utf8ChunkDecoder};

/// Build a per-stream event name so concurrent direct-API generations don't
/// cross-contaminate the global event bus. The frontend passes a unique
/// `streamId` per request and listens on the suffixed names; an empty
/// `stream_id` yields the legacy global name (back-compat for callers that
/// don't supply one).
pub fn stream_event(base: &str, stream_id: &str) -> String {
    if stream_id.is_empty() {
        base.to_string()
    } else {
        format!("{}:{}", base, stream_id)
    }
}

/// Convert tool definitions to Anthropic's native format (name, description, input_schema).
fn tools_to_anthropic_format(tools: &[ToolDefinition]) -> Vec<serde_json::Value> {
    tools.iter().map(|t| {
        serde_json::json!({
            "name": t.name,
            "description": t.description,
            "input_schema": t.input_schema
        })
    }).collect()
}

/// Map an OpenAI-style `response_format` value into the shape Ollama's `format`
/// field expects.
///
/// Callers send the OpenAI envelope: `{ "type": "json_schema", "json_schema": { "schema": {...} } }`
/// or `{ "type": "json_object" }`. Ollama wants the bare schema object — or the
/// literal string `"json"` for "any valid JSON". Anything else passes through.
pub fn ollama_response_format(rf: &serde_json::Value) -> serde_json::Value {
    match rf.get("type").and_then(|v| v.as_str()) {
        Some("json_schema") => rf
            .get("json_schema")
            .and_then(|js| js.get("schema"))
            .cloned()
            .unwrap_or_else(|| rf.clone()),
        Some("json_object") => serde_json::Value::String("json".into()),
        _ => rf.clone(),
    }
}

/// Convert tool definitions to the OpenAI Chat Completions function-calling
/// format (used by Ollama, OpenAI-compatible, and local bundled providers).
/// The OpenAI Responses API takes `tools_to_openai_responses_format` instead.
pub fn tools_to_openai_format(tools: &[ToolDefinition]) -> Vec<serde_json::Value> {
    tools.iter().map(|t| {
        serde_json::json!({
            "type": "function",
            "function": {
                "name": t.name,
                "description": t.description,
                "parameters": t.input_schema
            }
        })
    }).collect()
}

/// Citation data emitted to the frontend via the `ai-citation` event.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Citation {
    pub url: String,
    pub title: String,
    pub cited_text: String,
}

/// Parse SSE events from a buffer. Extracts complete events (terminated by \n\n)
/// and returns them as (event_type, data) pairs. Mutates the buffer to remove
/// consumed events.
fn parse_sse_events(buffer: &mut String) -> Vec<(String, String)> {
    let mut events = Vec::new();

    while let Some(event_end) = buffer.find("\n\n") {
        let event_block = buffer[..event_end].to_string();
        *buffer = buffer[event_end + 2..].to_string();

        let mut event_type = String::new();
        let mut data = String::new();

        for line in event_block.lines() {
            if let Some(et) = line.strip_prefix("event: ") {
                event_type = et.to_string();
            } else if let Some(d) = line.strip_prefix("data: ") {
                data = d.to_string();
            }
        }

        if !data.is_empty() {
            events.push((event_type, data));
        }
    }

    events
}

/// How much of `buf` can be emitted while a thinking tag might still be
/// arriving: everything except the last `tag.len() - 1` bytes, which could be
/// the start of `tag`. The split is moved back to a char boundary — slicing a
/// `String` at the raw byte offset panics when a multibyte character (å, CJK,
/// emoji) straddles it, which killed the stream without an `ai-stream-done`.
fn tag_hold_split(buf: &str, tag: &str) -> usize {
    let hold = tag.len().saturating_sub(1);
    floor_char_boundary(buf, buf.len().saturating_sub(hold))
}

/// Whether a provider would reject `text` as empty content.
fn is_blank(text: &str) -> bool {
    text.trim().is_empty()
}

/// Result sent for a tool call the history holds no result for. Providers
/// reject a request in which a call is left unanswered.
const MISSING_TOOL_RESULT: &str = "No result was recorded for this tool call.";

/// A tool call's arguments as a JSON object. Arguments that failed to parse
/// reach the history as `null` (or as the raw string), and both the Messages
/// API `input` and the Responses API `arguments` must be an object.
fn tool_arguments_object(arguments: &serde_json::Value) -> serde_json::Value {
    match arguments {
        serde_json::Value::Object(_) => arguments.clone(),
        serde_json::Value::String(raw) => serde_json::from_str::<serde_json::Value>(raw)
            .ok()
            .filter(|v| v.is_object())
            .unwrap_or_else(|| serde_json::json!({})),
        _ => serde_json::json!({}),
    }
}

/// The `tool` messages that directly follow one assistant message's tool
/// calls, sorted into what the provider needs to see.
struct ToolTurn<'a> {
    /// Exactly one `(call id, text, is_error)` per tool call: the results in
    /// the order they arrived, then a stand-in for every call left unanswered.
    results: Vec<(&'a str, &'a str, bool)>,
    /// Text of tool messages that answer none of the calls.
    stray: Vec<&'a str>,
    /// How many messages of `following` belong to this turn.
    consumed: usize,
}

fn collect_tool_turn<'a>(calls: &'a [ToolCall], following: &'a [ChatMessage]) -> ToolTurn<'a> {
    let mut answered = vec![false; calls.len()];
    let mut turn = ToolTurn { results: Vec::new(), stray: Vec::new(), consumed: 0 };

    for message in following.iter().take_while(|m| m.role == "tool") {
        turn.consumed += 1;
        let call_id = message.tool_call_id.as_deref().unwrap_or("");
        let open_call = calls
            .iter()
            .enumerate()
            .position(|(i, call)| !answered[i] && call.id == call_id);
        match open_call {
            Some(i) => {
                answered[i] = true;
                turn.results.push((calls[i].id.as_str(), message.content.as_str(), false));
            }
            None if !is_blank(&message.content) => turn.stray.push(message.content.as_str()),
            None => {}
        }
    }

    for (call, _) in calls.iter().zip(&answered).filter(|(_, done)| !**done) {
        turn.results.push((call.id.as_str(), MISSING_TOOL_RESULT, true));
    }
    turn
}

/// Map the chat history to the Anthropic Messages API `messages` array.
///
/// The frontend records a tool-calling turn the OpenAI way: an assistant
/// message carrying `tool_calls`, then one `role: "tool"` message per result.
/// The Messages API has no `tool` role. Tool calls are `tool_use` blocks in
/// the assistant message, and every result of that turn is a `tool_result`
/// block in the single user message that follows it.
fn anthropic_messages(messages: &[ChatMessage]) -> Vec<serde_json::Value> {
    let mut out: Vec<serde_json::Value> = Vec::new();
    let mut i = 0;

    while i < messages.len() {
        let m = &messages[i];
        i += 1;

        match m.role.as_str() {
            // Sent as the top-level `system` parameter.
            "system" => continue,
            // A tool message that does not follow its tool calls: a
            // `tool_result` without a matching `tool_use` is rejected.
            "tool" => {
                if !is_blank(&m.content) {
                    out.push(serde_json::json!({
                        "role": "user",
                        "content": [{ "type": "text", "text": m.content }]
                    }));
                }
                continue;
            }
            _ => {}
        }

        let images = m.images.as_deref().unwrap_or(&[]);
        let calls: &[ToolCall] = if m.role == "assistant" {
            m.tool_calls.as_deref().unwrap_or(&[])
        } else {
            &[]
        };

        let mut blocks: Vec<serde_json::Value> = images.iter().map(|img| {
            serde_json::json!({
                "type": "image",
                "source": {
                    "type": "base64",
                    "media_type": img.mime_type,
                    "data": img.data
                }
            })
        }).collect();
        // An empty text block is rejected, and so is a message with no content.
        if !is_blank(&m.content) {
            blocks.push(serde_json::json!({ "type": "text", "text": m.content }));
        }
        for call in calls {
            blocks.push(serde_json::json!({
                "type": "tool_use",
                "id": call.id,
                "name": call.name,
                "input": tool_arguments_object(&call.arguments)
            }));
        }
        if blocks.is_empty() {
            continue;
        }

        if images.is_empty() && calls.is_empty() {
            out.push(serde_json::json!({ "role": m.role, "content": m.content }));
        } else {
            out.push(serde_json::json!({ "role": m.role, "content": blocks }));
        }
        if calls.is_empty() {
            continue;
        }

        let turn = collect_tool_turn(calls, &messages[i..]);
        i += turn.consumed;

        let mut result_blocks: Vec<serde_json::Value> = turn.results.iter().map(|(call_id, text, is_error)| {
            let mut block = serde_json::json!({ "type": "tool_result", "tool_use_id": call_id });
            if !is_blank(text) {
                block["content"] = serde_json::json!(text);
            }
            if *is_error {
                block["is_error"] = serde_json::json!(true);
            }
            block
        }).collect();
        // Text may only come after the tool results in this message.
        result_blocks.extend(
            turn.stray.iter().map(|text| serde_json::json!({ "type": "text", "text": text })),
        );
        out.push(serde_json::json!({ "role": "user", "content": result_blocks }));
    }

    out
}

/// Convert tool definitions to the OpenAI Responses API format, where a
/// function tool carries its name, description and parameters at the top
/// level (Chat Completions nests them under `function`).
fn tools_to_openai_responses_format(tools: &[ToolDefinition]) -> Vec<serde_json::Value> {
    tools.iter().map(|t| {
        serde_json::json!({
            "type": "function",
            "name": t.name,
            "description": t.description,
            "parameters": t.input_schema
        })
    }).collect()
}

/// A plain user message item for the Responses API `input` array.
fn openai_responses_user_text(text: &str) -> serde_json::Value {
    serde_json::json!({
        "type": "message",
        "role": "user",
        "content": text
    })
}

/// Build the request body for the OpenAI Responses API (`POST /v1/responses`).
fn openai_responses_body(
    messages: &[ChatMessage],
    model: &str,
    web_search_enabled: bool,
    tools: &Option<Vec<ToolDefinition>>,
    temperature: Option<f64>,
    max_tokens: Option<u32>,
) -> serde_json::Value {
    // Extract system message as top-level `instructions` (Responses API pattern)
    let instructions: Option<String> = messages
        .iter()
        .find(|m| m.role == "system")
        .map(|m| m.content.clone());

    // Build input array. Messages are `{ type: "message", role, content }`
    // items; a tool call is a `function_call` item and its result a
    // `function_call_output` item, linked by `call_id`.
    let mut input: Vec<serde_json::Value> = Vec::new();
    let mut i = 0;
    while i < messages.len() {
        let m = &messages[i];
        i += 1;

        match m.role.as_str() {
            "system" => {}
            "assistant" => {
                if !is_blank(&m.content) {
                    input.push(serde_json::json!({
                        "type": "message",
                        "role": "assistant",
                        "content": [{
                            "type": "output_text",
                            "text": m.content
                        }]
                    }));
                }
                let calls = m.tool_calls.as_deref().unwrap_or(&[]);
                if calls.is_empty() {
                    continue;
                }
                for call in calls {
                    input.push(serde_json::json!({
                        "type": "function_call",
                        "call_id": call.id,
                        "name": call.name,
                        "arguments": tool_arguments_object(&call.arguments).to_string()
                    }));
                }
                let turn = collect_tool_turn(calls, &messages[i..]);
                i += turn.consumed;
                for (call_id, text, _) in &turn.results {
                    input.push(serde_json::json!({
                        "type": "function_call_output",
                        "call_id": call_id,
                        "output": text
                    }));
                }
                input.extend(turn.stray.iter().map(|text| openai_responses_user_text(text)));
            }
            // A tool message that does not follow its tool calls: an output
            // without a matching `function_call` is rejected.
            "tool" => {
                if !is_blank(&m.content) {
                    input.push(openai_responses_user_text(&m.content));
                }
            }
            _ => {
                if let Some(ref images) = m.images {
                    if !images.is_empty() {
                        let mut content_parts: Vec<serde_json::Value> = images.iter().map(|img| {
                            serde_json::json!({
                                "type": "input_image",
                                "image_url": format!("data:{};base64,{}", img.mime_type, img.data)
                            })
                        }).collect();
                        content_parts.push(serde_json::json!({
                            "type": "input_text",
                            "text": m.content
                        }));
                        input.push(serde_json::json!({
                            "type": "message",
                            "role": "user",
                            "content": content_parts
                        }));
                        continue;
                    }
                }
                input.push(openai_responses_user_text(&m.content));
            }
        }
    }

    let mut body = serde_json::json!({
        "model": model,
        "input": input,
        "stream": true,
        "store": false,
    });

    if let Some(ref inst) = instructions {
        body["instructions"] = serde_json::json!(inst);
    }

    if let Some(temp) = temperature {
        body["temperature"] = serde_json::json!(temp);
    }
    if let Some(max) = max_tokens {
        body["max_output_tokens"] = serde_json::json!(max);
    }

    {
        let mut all_tools: Vec<serde_json::Value> = Vec::new();
        if web_search_enabled {
            all_tools.push(serde_json::json!({
                "type": constants::OPENAI_WEB_SEARCH_TOOL,
                "search_context_size": "medium"
            }));
        }
        if let Some(ref tool_defs) = tools {
            all_tools.extend(tools_to_openai_responses_format(tool_defs));
        }
        if !all_tools.is_empty() {
            body["tools"] = serde_json::Value::Array(all_tools);
        }
    }

    body
}

// Anthropic streaming implementation with server-side web search
pub async fn anthropic_chat_stream(
    window: &tauri::Window,
    messages: &[ChatMessage],
    api_key: &Option<String>,
    web_search_enabled: bool,
    tools: &Option<Vec<ToolDefinition>>,
    model: &Option<String>,
    temperature: Option<f64>,
    max_tokens: Option<u32>,
    base_url: &Option<String>,
    stream_id: &str,
) -> Result<(), String> {
    let api_key = api_key.as_ref().ok_or("Anthropic API key is required")?;
    let model = model.as_deref().unwrap_or(constants::DEFAULT_MODEL_ANTHROPIC);
    let max_tokens = max_tokens.unwrap_or(4096);
    let api_url = format!(
        "{}/v1/messages",
        base_url.as_deref().unwrap_or("https://api.anthropic.com")
    );
    let client = reqwest::Client::new();

    // Extract system message for Anthropic's top-level "system" parameter
    let system_content: Option<String> = messages
        .iter()
        .find(|m| m.role == "system")
        .map(|m| m.content.clone());

    let api_messages = anthropic_messages(messages);

    let mut body = serde_json::json!({
        "model": model,
        "max_tokens": max_tokens,
        "messages": api_messages,
        "stream": true,
    });

    if let Some(ref system) = system_content {
        body["system"] = serde_json::json!(system);
    }

    if let Some(temp) = temperature {
        body["temperature"] = serde_json::json!(temp);
    }

    // Build tools array: merge web search tool (if enabled) with skill tools (if provided)
    {
        let mut all_tools: Vec<serde_json::Value> = Vec::new();
        if web_search_enabled {
            all_tools.push(serde_json::json!({
                "type": constants::ANTHROPIC_WEB_SEARCH_TOOL,
                "name": "web_search",
                "max_uses": constants::ANTHROPIC_WEB_SEARCH_MAX_USES
            }));
        }
        if let Some(ref tool_defs) = tools {
            all_tools.extend(tools_to_anthropic_format(tool_defs));
        }
        if !all_tools.is_empty() {
            body["tools"] = serde_json::Value::Array(all_tools);
        }
    }

    let response = client
        .post(&api_url)
        .header("x-api-key", api_key)
        .header("anthropic-version", constants::ANTHROPIC_API_VERSION)
        .header("content-type", "application/json")
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("Anthropic API request failed: {}", e))?;

    if !response.status().is_success() {
        let error_text = response.text().await.unwrap_or_default();
        return Err(format!("Anthropic API error: {}", error_text));
    }

    // Parse SSE stream
    let mut stream = response.bytes_stream();
    let mut buffer = String::new();
    // A multibyte character can be split across network chunks.
    let mut utf8 = Utf8ChunkDecoder::new();
    let mut citations: Vec<Citation> = Vec::new();

    // Tool call accumulation state
    let mut current_tool_id = String::new();
    let mut current_tool_name = String::new();
    let mut current_tool_input = String::new();
    let mut in_tool_use_block = false;
    let mut stop_reason = String::new();

    while let Some(chunk) = stream.next().await {
        match chunk {
            Ok(bytes) => {
                buffer.push_str(&utf8.decode(&bytes));

                let events = parse_sse_events(&mut buffer);

                for (_event_type, data) in events {
                    let json: serde_json::Value = match serde_json::from_str(&data) {
                        Ok(v) => v,
                        Err(_) => continue,
                    };

                    let event_type_str = json["type"].as_str().unwrap_or("");

                    match event_type_str {
                        "content_block_start" => {
                            let block = &json["content_block"];
                            let block_type = block["type"].as_str().unwrap_or("");

                            match block_type {
                                "tool_use" => {
                                    current_tool_id = block["id"].as_str().unwrap_or("").to_string();
                                    current_tool_name = block["name"].as_str().unwrap_or("").to_string();
                                    current_tool_input.clear();
                                    in_tool_use_block = true;
                                }
                                "server_tool_use" => {
                                    let tool_name = block["name"].as_str().unwrap_or("web_search");
                                    window
                                        .emit(&stream_event("ai-tool-use", stream_id), serde_json::json!({
                                            "tool": tool_name,
                                            "status": "start"
                                        }))
                                        .map_err(|e| format!("Failed to emit tool event: {}", e))?;
                                }
                                "image" => {
                                    // Anthropic image content block — extract base64 data and media type
                                    let source = &block["source"];
                                    let data = source["data"].as_str().unwrap_or("");
                                    let media_type = source["media_type"].as_str().unwrap_or("image/png");
                                    if !data.is_empty() {
                                        window
                                            .emit(&stream_event("ai-stream-image", stream_id), serde_json::json!({
                                                "data": data,
                                                "mimeType": media_type
                                            }))
                                            .map_err(|e| format!("Failed to emit image event: {}", e))?;
                                    }
                                }
                                "web_search_tool_result" => {
                                    // Extract citations from search results
                                    if let Some(content) = block["content"].as_array() {
                                        for result in content {
                                            if result["type"] == "web_search_result" {
                                                let url = result["url"].as_str().unwrap_or("").to_string();
                                                let title = result["title"].as_str().unwrap_or("").to_string();
                                                if !url.is_empty() {
                                                    citations.push(Citation {
                                                        url,
                                                        title,
                                                        cited_text: String::new(),
                                                    });
                                                }
                                            }
                                        }
                                    }
                                }
                                _ => {}
                            }
                        }

                        "content_block_delta" => {
                            let delta = &json["delta"];
                            let delta_type = delta["type"].as_str().unwrap_or("");

                            if delta_type == "text_delta" {
                                if let Some(text) = delta["text"].as_str() {
                                    window
                                        .emit(&stream_event("ai-stream-chunk", stream_id), text)
                                        .map_err(|e| format!("Failed to emit chunk: {}", e))?;
                                }

                                // Extract inline citations if present
                                if let Some(cites) = delta["citations"].as_array() {
                                    for cite in cites {
                                        let url = cite["url"].as_str().unwrap_or("").to_string();
                                        let title = cite["title"].as_str().unwrap_or("").to_string();
                                        let cited_text = cite["cited_text"].as_str().unwrap_or("").to_string();
                                        if !url.is_empty() {
                                            // Deduplicate by URL
                                            if !citations.iter().any(|c| c.url == url) {
                                                citations.push(Citation { url, title, cited_text });
                                            }
                                        }
                                    }
                                }
                            } else if delta_type == "input_json_delta" {
                                // Accumulate tool call arguments (streamed as partial JSON)
                                if let Some(partial) = delta["partial_json"].as_str() {
                                    current_tool_input.push_str(partial);
                                }
                            }
                        }

                        "content_block_stop" => {
                            if in_tool_use_block {
                                let arguments: serde_json::Value = serde_json::from_str(&current_tool_input)
                                    .unwrap_or(serde_json::Value::Null);
                                window
                                    .emit(&stream_event("ai-tool-call", stream_id), serde_json::json!({
                                        "id": current_tool_id,
                                        "name": current_tool_name,
                                        "arguments": arguments
                                    }))
                                    .map_err(|e| format!("Failed to emit tool call: {}", e))?;
                                in_tool_use_block = false;
                                current_tool_input.clear();
                            }
                        }

                        "message_delta" => {
                            if let Some(reason) = json["delta"]["stop_reason"].as_str() {
                                stop_reason = reason.to_string();
                                if reason == "pause_turn" {
                                    log::warn!(target: "notesage::ai", "Anthropic returned pause_turn — response may be incomplete");
                                }
                            }
                        }

                        "error" => {
                            let error_msg = json["error"]["message"]
                                .as_str()
                                .unwrap_or("Unknown streaming error");
                            return Err(format!("Anthropic stream error: {}", error_msg));
                        }

                        _ => {}
                    }
                }
            }
            Err(e) => {
                return Err(format!("Stream error: {}", e));
            }
        }
    }

    // Emit collected citations
    if !citations.is_empty() {
        // Deduplicate by URL one final time
        let mut seen = std::collections::HashSet::new();
        let unique_citations: Vec<&Citation> = citations
            .iter()
            .filter(|c| seen.insert(c.url.clone()))
            .collect();

        for citation in unique_citations {
            window
                .emit(&stream_event("ai-citation", stream_id), citation)
                .map_err(|e| format!("Failed to emit citation: {}", e))?;
        }
    }

    // If the model stopped because it wants tool results, signal the frontend
    // to execute tools and continue. Do NOT emit ai-stream-done in this case.
    if stop_reason == "tool_use" {
        window
            .emit(&stream_event("ai-tool-calls-done", stream_id), ())
            .map_err(|e| format!("Failed to emit tool calls done: {}", e))?;
    } else {
        window
            .emit(&stream_event("ai-stream-done", stream_id), ())
            .map_err(|e| format!("Failed to emit done event: {}", e))?;
    }

    Ok(())
}

// OpenAI Responses API streaming implementation
pub async fn openai_chat_stream(
    window: &tauri::Window,
    messages: &[ChatMessage],
    api_key: &Option<String>,
    web_search_enabled: bool,
    tools: &Option<Vec<ToolDefinition>>,
    model: &Option<String>,
    temperature: Option<f64>,
    max_tokens: Option<u32>,
    base_url: &Option<String>,
    stream_id: &str,
) -> Result<(), String> {
    let api_key = api_key.as_ref().ok_or("OpenAI API key is required")?;
    let model = model.as_deref().unwrap_or(constants::DEFAULT_MODEL_OPENAI);
    let api_url = format!(
        "{}/v1/responses",
        super::ai::normalize_base_url(base_url.as_deref().unwrap_or("https://api.openai.com"))
    );

    let client = reqwest::Client::new();

    let body = openai_responses_body(messages, model, web_search_enabled, tools, temperature, max_tokens);

    let response = client
        .post(&api_url)
        .header("Authorization", format!("Bearer {}", api_key))
        .header("content-type", "application/json")
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("OpenAI API request failed: {}", e))?;

    if !response.status().is_success() {
        let error_text = response.text().await.unwrap_or_default();
        return Err(format!("OpenAI API error: {}", error_text));
    }

    let mut stream = response.bytes_stream();
    let mut buffer = String::new();
    // A multibyte character can be split across network chunks.
    let mut utf8 = Utf8ChunkDecoder::new();
    let mut citations: Vec<Citation> = Vec::new();

    // Tool call accumulation state for OpenAI Responses API
    // Each function_call output item has: call_id, name, arguments (streamed)
    let mut openai_tool_calls: Vec<OpenAIToolCallAccumulator> = Vec::new();
    let mut has_tool_calls = false;

    while let Some(chunk) = stream.next().await {
        match chunk {
            Ok(bytes) => {
                buffer.push_str(&utf8.decode(&bytes));

                let events = parse_sse_events(&mut buffer);

                for (event_type, data) in events {
                    let json: serde_json::Value = match serde_json::from_str(&data) {
                        Ok(v) => v,
                        Err(_) => continue,
                    };

                    match event_type.as_str() {
                        "response.output_text.delta" => {
                            if let Some(delta) = json["delta"].as_str() {
                                window
                                    .emit(&stream_event("ai-stream-chunk", stream_id), delta)
                                    .map_err(|e| format!("Failed to emit chunk: {}", e))?;
                            }
                        }

                        "response.output_item.added" => {
                            // A new output item was added — check if it's a function_call or image
                            let item = &json["item"];
                            if item["type"].as_str() == Some("function_call") {
                                let call_id = item["call_id"].as_str().unwrap_or("").to_string();
                                let name = item["name"].as_str().unwrap_or("").to_string();
                                openai_tool_calls.push(OpenAIToolCallAccumulator {
                                    call_id,
                                    name,
                                    arguments: String::new(),
                                });
                                has_tool_calls = true;
                            } else if item["type"].as_str() == Some("image") {
                                // OpenAI image output — may contain base64 data or URL
                                let data = item["image_data"].as_str()
                                    .or_else(|| item["data"].as_str())
                                    .unwrap_or("");
                                let mime_type = item["content_type"].as_str()
                                    .or_else(|| item["media_type"].as_str())
                                    .unwrap_or("image/png");
                                if !data.is_empty() {
                                    window
                                        .emit(&stream_event("ai-stream-image", stream_id), serde_json::json!({
                                            "data": data,
                                            "mimeType": mime_type
                                        }))
                                        .map_err(|e| format!("Failed to emit image event: {}", e))?;
                                }
                            }
                        }

                        "response.function_call_arguments.delta" => {
                            // Accumulate partial arguments for the current function call
                            if let Some(delta) = json["delta"].as_str() {
                                if let Some(last) = openai_tool_calls.last_mut() {
                                    last.arguments.push_str(delta);
                                }
                            }
                        }

                        "response.function_call_arguments.done" => {
                            // Function call arguments are complete — emit the tool call event
                            if let Some(tool_call) = openai_tool_calls.last() {
                                let arguments: serde_json::Value = serde_json::from_str(&tool_call.arguments)
                                    .unwrap_or(serde_json::Value::Null);
                                window
                                    .emit(&stream_event("ai-tool-call", stream_id), serde_json::json!({
                                        "id": tool_call.call_id,
                                        "name": tool_call.name,
                                        "arguments": arguments
                                    }))
                                    .map_err(|e| format!("Failed to emit tool call: {}", e))?;
                            }
                        }

                        "response.web_search_call.in_progress" | "response.web_search_call.searching" => {
                            window
                                .emit(&stream_event("ai-tool-use", stream_id), serde_json::json!({
                                    "tool": "web_search",
                                    "status": "start"
                                }))
                                .map_err(|e| format!("Failed to emit tool event: {}", e))?;
                        }

                        "response.output_text.annotation.added" => {
                            let annotation = &json["annotation"];
                            if annotation["type"].as_str() == Some("url_citation") {
                                let url = annotation["url"].as_str().unwrap_or("").to_string();
                                let title = annotation["title"].as_str().unwrap_or("").to_string();
                                if !url.is_empty() && !citations.iter().any(|c| c.url == url) {
                                    citations.push(Citation {
                                        url,
                                        title,
                                        cited_text: String::new(),
                                    });
                                }
                            }
                        }

                        "response.completed" => {
                            // Check if the response ended due to tool use
                            let status = json["response"]["status"].as_str().unwrap_or("");
                            if status == "requires_action" || has_tool_calls {
                                // Model wants tool results — will be signaled after the loop
                            }
                        }

                        "response.failed" => {
                            let error_msg = json["response"]["error"]["message"]
                                .as_str()
                                .unwrap_or("Unknown OpenAI streaming error");
                            return Err(format!("OpenAI stream error: {}", error_msg));
                        }

                        _ => {}
                    }
                }
            }
            Err(e) => {
                return Err(format!("Stream error: {}", e));
            }
        }
    }

    // Emit collected citations
    if !citations.is_empty() {
        for citation in &citations {
            window
                .emit(&stream_event("ai-citation", stream_id), citation)
                .map_err(|e| format!("Failed to emit citation: {}", e))?;
        }
    }

    // If tool calls were made, signal the frontend to execute them and continue.
    // Do NOT emit ai-stream-done in this case.
    if has_tool_calls {
        window
            .emit(&stream_event("ai-tool-calls-done", stream_id), ())
            .map_err(|e| format!("Failed to emit tool calls done: {}", e))?;
    } else {
        window
            .emit(&stream_event("ai-stream-done", stream_id), ())
            .map_err(|e| format!("Failed to emit done event: {}", e))?;
    }

    Ok(())
}

// Ollama streaming implementation
pub async fn ollama_chat_stream(
    window: &tauri::Window,
    messages: &[ChatMessage],
    ollama_url: &Option<String>,
    tools: &Option<Vec<ToolDefinition>>,
    model: &Option<String>,
    temperature: Option<f64>,
    _max_tokens: Option<u32>,
    base_url: &Option<String>,
    response_format: &Option<serde_json::Value>,
    stream_id: &str,
) -> Result<(), String> {
    let base = base_url.as_deref()
        .or(ollama_url.as_deref())
        .unwrap_or("http://localhost:11434");
    let model = super::ai::resolve_ollama_model(base, model.as_deref()).await;

    // Ollama may need to load the model into memory on first request — use a generous timeout
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(300))
        .build()
        .map_err(|e| format!("Failed to create HTTP client: {}", e))?;

    let api_messages: Vec<serde_json::Value> = messages
        .iter()
        .map(|m| {
            let mut msg = serde_json::json!({
                "role": m.role,
                "content": m.content
            });
            if let Some(ref images) = m.images {
                if !images.is_empty() {
                    msg["images"] = serde_json::json!(
                        images.iter().map(|img| &img.data).collect::<Vec<_>>()
                    );
                }
            }
            // Include tool_calls on assistant messages (required for multi-turn tool calling)
            if m.role == "assistant" {
                if let Some(ref tcs) = m.tool_calls {
                    if !tcs.is_empty() {
                        msg["tool_calls"] = serde_json::json!(tcs.iter().map(|tc| {
                            serde_json::json!({
                                "id": tc.id,
                                "type": "function",
                                "function": {
                                    "name": tc.name,
                                    "arguments": tc.arguments.to_string()
                                }
                            })
                        }).collect::<Vec<_>>());
                    }
                }
            }
            // Include tool_call_id on tool result messages
            if m.role == "tool" {
                if let Some(ref id) = m.tool_call_id {
                    msg["tool_call_id"] = serde_json::json!(id);
                }
            }
            msg
        })
        .collect();

    // Query model capabilities before streaming to determine thinking support.
    // This avoids hardcoding model-specific tag patterns.
    let thinking = detect_thinking_support(&client, base, &model).await;
    let has_native_thinking = thinking.has_native;
    let thinking_tags = thinking.tags;

    let mut body = serde_json::json!({
        "model": model,
        "messages": api_messages,
        "stream": true
    });

    // Only send think:true when the model natively supports it
    if has_native_thinking {
        body["think"] = serde_json::json!(true);
    }

    // Add tools in OpenAI function-calling format
    if let Some(ref tool_defs) = tools {
        if !tool_defs.is_empty() {
            body["tools"] = serde_json::Value::Array(tools_to_openai_format(tool_defs));
        }
    }

    // Ollama uses a `format` field instead of OpenAI's `response_format`.
    if let Some(rf) = response_format {
        body["format"] = ollama_response_format(rf);
    }

    if let Some(temp) = temperature {
        body["options"] = serde_json::json!({ "temperature": temp });
    }

    // State for tag-based thinking parsing (only used when thinking_tags is Some)
    let mut in_think_tag = false;
    let mut tag_scan_buf = String::new();

    let response = {
        let resp = client
            .post(format!("{}/api/chat", base))
            .header("content-type", "application/json")
            .json(&body)
            .send()
            .await
            .map_err(|e| format!("Ollama API request failed: {}", e))?;

        if !resp.status().is_success() {
            let error_text = resp.text().await.unwrap_or_default();
            return Err(format!("Ollama API error: {}", error_text));
        }
        resp
    };

    let mut stream = response.bytes_stream();
    let mut buffer = String::new();
    // A multibyte character can be split across network chunks.
    let mut utf8 = Utf8ChunkDecoder::new();
    let mut has_tool_calls = false;

    while let Some(chunk) = stream.next().await {
        match chunk {
            Ok(bytes) => {
                buffer.push_str(&utf8.decode(&bytes));

                // Ollama sends one JSON object per line
                while let Some(line_end) = buffer.find('\n') {
                    let line = buffer[..line_end].to_string();
                    buffer = buffer[line_end + 1..].to_string();

                    if let Ok(json) = serde_json::from_str::<serde_json::Value>(&line) {
                        // Native thinking field (produced when think:true is set and model supports it)
                        if has_native_thinking {
                            if let Some(thinking) = json["message"]["thinking"].as_str() {
                                if !thinking.is_empty() {
                                    window
                                        .emit(&stream_event("ai-stream-thinking-chunk", stream_id), thinking)
                                        .map_err(|e| format!("Failed to emit thinking event: {}", e))?;
                                }
                            }
                        }

                        // Check for tool calls in Ollama's response format.
                        // Tool calls appear in the `message.tool_calls` array, typically
                        // in the final chunk (when `done: true`).
                        if let Some(tool_calls) = json["message"]["tool_calls"].as_array() {
                            for tool_call in tool_calls {
                                let function = &tool_call["function"];
                                let name = function["name"].as_str().unwrap_or("").to_string();
                                let arguments = &function["arguments"];
                                if !name.is_empty() {
                                    has_tool_calls = true;
                                    window
                                        .emit(&stream_event("ai-tool-call", stream_id), serde_json::json!({
                                            "id": format!("ollama-{}", uuid_v4()),
                                            "name": name,
                                            "arguments": arguments
                                        }))
                                        .map_err(|e| format!("Failed to emit tool call: {}", e))?;
                                }
                            }
                        }

                        if let Some(content) = json["message"]["content"].as_str() {
                            if !content.is_empty() {
                                if has_native_thinking || thinking_tags.is_none() {
                                    // Native thinking handled above, or no thinking tags detected —
                                    // emit content as-is
                                    window
                                        .emit(&stream_event("ai-stream-chunk", stream_id), content)
                                        .map_err(|e| format!("Failed to emit event: {}", e))?;
                                } else {
                                    // Tag-based thinking: parse using the detected opening/closing tags
                                    let tags = thinking_tags.as_ref().unwrap();
                                    tag_scan_buf.push_str(content);
                                    while !tag_scan_buf.is_empty() {
                                        if in_think_tag {
                                            if let Some(end) = tag_scan_buf.find(&tags.closing) {
                                                let thinking_text = &tag_scan_buf[..end];
                                                if !thinking_text.is_empty() {
                                                    window
                                                        .emit(&stream_event("ai-stream-thinking-chunk", stream_id), thinking_text)
                                                        .map_err(|e| format!("Failed to emit thinking event: {}", e))?;
                                                }
                                                tag_scan_buf = tag_scan_buf[end + tags.closing.len()..].to_string();
                                                in_think_tag = false;
                                            } else {
                                                // Might have a partial closing tag at the end
                                                let safe = tag_hold_split(&tag_scan_buf, &tags.closing);
                                                if safe > 0 {
                                                    let to_emit = &tag_scan_buf[..safe];
                                                    if !to_emit.is_empty() {
                                                        window
                                                            .emit(&stream_event("ai-stream-thinking-chunk", stream_id), to_emit)
                                                            .map_err(|e| format!("Failed to emit thinking event: {}", e))?;
                                                    }
                                                    tag_scan_buf = tag_scan_buf[safe..].to_string();
                                                }
                                                break; // Wait for more data
                                            }
                                        } else if let Some(start) = tag_scan_buf.find(&tags.opening) {
                                            let before = &tag_scan_buf[..start];
                                            if !before.is_empty() {
                                                window
                                                    .emit(&stream_event("ai-stream-chunk", stream_id), before)
                                                    .map_err(|e| format!("Failed to emit event: {}", e))?;
                                            }
                                            tag_scan_buf = tag_scan_buf[start + tags.opening.len()..].to_string();
                                            in_think_tag = true;
                                        } else {
                                            // Might have a partial opening tag at the end
                                            let safe = tag_hold_split(&tag_scan_buf, &tags.opening);
                                            if safe > 0 {
                                                let to_emit = &tag_scan_buf[..safe];
                                                if !to_emit.is_empty() {
                                                    window
                                                        .emit(&stream_event("ai-stream-chunk", stream_id), to_emit)
                                                        .map_err(|e| format!("Failed to emit event: {}", e))?;
                                                }
                                                tag_scan_buf = tag_scan_buf[safe..].to_string();
                                            }
                                            break; // Wait for more data
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            Err(e) => {
                return Err(format!("Stream error: {}", e));
            }
        }
    }

    // Flush any remaining content from the tag scan buffer
    if !tag_scan_buf.is_empty() {
        if in_think_tag {
            window
                .emit(&stream_event("ai-stream-thinking-chunk", stream_id), &tag_scan_buf)
                .map_err(|e| format!("Failed to emit thinking event: {}", e))?;
        } else {
            window
                .emit(&stream_event("ai-stream-chunk", stream_id), &tag_scan_buf)
                .map_err(|e| format!("Failed to emit event: {}", e))?;
        }
    }

    // If tool calls were detected, signal the frontend to execute them.
    if has_tool_calls {
        window
            .emit(&stream_event("ai-tool-calls-done", stream_id), ())
            .map_err(|e| format!("Failed to emit tool calls done: {}", e))?;
    } else {
        window
            .emit(&stream_event("ai-stream-done", stream_id), ())
            .map_err(|e| format!("Failed to emit done event: {}", e))?;
    }

    Ok(())
}

// OpenAI-Compatible streaming implementation (standard Chat Completions SSE format)
pub async fn openai_compatible_chat_stream(
    window: &tauri::Window,
    messages: &[ChatMessage],
    api_key: &Option<String>,
    tools: &Option<Vec<ToolDefinition>>,
    model: &Option<String>,
    temperature: Option<f64>,
    max_tokens: Option<u32>,
    base_url: &Option<String>,
    response_format: &Option<serde_json::Value>,
    stream_id: &str,
) -> Result<(), String> {
    let api_key = api_key.as_ref().ok_or("API key is required")?;
    let base_url = base_url.as_ref().ok_or("Base URL is required for OpenAI-Compatible provider")?;
    let model = model.as_deref().ok_or("Model is required for OpenAI-Compatible provider")?;

    let client = reqwest::Client::new();

    let api_messages: Vec<serde_json::Value> = messages
        .iter()
        .map(|m| {
            if let Some(ref images) = m.images {
                if !images.is_empty() {
                    let mut content_parts: Vec<serde_json::Value> = images.iter().map(|img| {
                        serde_json::json!({
                            "type": "image_url",
                            "image_url": { "url": format!("data:{};base64,{}", img.mime_type, img.data) }
                        })
                    }).collect();
                    content_parts.push(serde_json::json!({
                        "type": "text",
                        "text": m.content
                    }));
                    return serde_json::json!({
                        "role": m.role,
                        "content": content_parts
                    });
                }
            }
            let mut msg = serde_json::json!({
                "role": m.role,
                "content": m.content
            });
            // Include tool_calls on assistant messages (required for multi-turn tool calling)
            if m.role == "assistant" {
                if let Some(ref tcs) = m.tool_calls {
                    if !tcs.is_empty() {
                        msg["tool_calls"] = serde_json::json!(tcs.iter().map(|tc| {
                            serde_json::json!({
                                "id": tc.id,
                                "type": "function",
                                "function": {
                                    "name": tc.name,
                                    "arguments": tc.arguments.to_string()
                                }
                            })
                        }).collect::<Vec<_>>());
                    }
                }
            }
            // Include tool_call_id on tool result messages
            if m.role == "tool" {
                if let Some(ref id) = m.tool_call_id {
                    msg["tool_call_id"] = serde_json::json!(id);
                }
            }
            msg
        })
        .collect();

    let mut body = serde_json::json!({
        "model": model,
        "messages": api_messages,
        "stream": true
    });

    if let Some(temp) = temperature {
        body["temperature"] = serde_json::json!(temp);
    }
    if let Some(max) = max_tokens {
        body["max_tokens"] = serde_json::json!(max);
    }

    // Add tools in OpenAI function-calling format
    if let Some(ref tool_defs) = tools {
        if !tool_defs.is_empty() {
            body["tools"] = serde_json::Value::Array(tools_to_openai_format(tool_defs));
        }
    }

    if let Some(rf) = response_format {
        body["response_format"] = rf.clone();
    }

    let response = client
        .post(format!("{}/v1/chat/completions", super::ai::normalize_base_url(base_url)))
        .header("Authorization", format!("Bearer {}", api_key))
        .header("content-type", "application/json")
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("API request failed: {}", e))?;

    if !response.status().is_success() {
        let error_text = response.text().await.unwrap_or_default();
        return Err(format!("API error: {}", error_text));
    }

    let mut stream = response.bytes_stream();
    let mut buffer = String::new();
    // A multibyte character can be split across network chunks.
    let mut utf8 = Utf8ChunkDecoder::new();

    // Tool call accumulation state for Chat Completions format.
    // Tool calls arrive incrementally across multiple SSE chunks:
    //   delta.tool_calls[i].id, delta.tool_calls[i].function.name (first chunk)
    //   delta.tool_calls[i].function.arguments (subsequent chunks, accumulated)
    let mut tool_calls: Vec<ChatCompletionsToolCallAccumulator> = Vec::new();
    let mut finish_reason = String::new();

    while let Some(chunk) = stream.next().await {
        match chunk {
            Ok(bytes) => {
                buffer.push_str(&utf8.decode(&bytes));

                // SSE format: "data: {...}\n\n" or "data: [DONE]\n\n"
                while let Some(line_end) = buffer.find('\n') {
                    let line = buffer[..line_end].to_string();
                    buffer = buffer[line_end + 1..].to_string();

                    let line = line.trim();
                    if line.is_empty() {
                        continue;
                    }

                    if let Some(data) = line.strip_prefix("data: ") {
                        if data == "[DONE]" {
                            break;
                        }

                        if let Ok(json) = serde_json::from_str::<serde_json::Value>(data) {
                            let choice = &json["choices"][0];

                            // Track finish reason
                            if let Some(reason) = choice["finish_reason"].as_str() {
                                finish_reason = reason.to_string();
                            }

                            // Handle text content
                            if let Some(content) = choice["delta"]["content"].as_str() {
                                if !content.is_empty() {
                                    window
                                        .emit(&stream_event("ai-stream-chunk", stream_id), content)
                                        .map_err(|e| format!("Failed to emit chunk: {}", e))?;
                                }
                            }

                            // Handle tool calls streamed incrementally
                            if let Some(tc_array) = choice["delta"]["tool_calls"].as_array() {
                                for tc in tc_array {
                                    let index = tc["index"].as_u64().unwrap_or(0) as usize;

                                    // Grow the accumulator vec to fit this index
                                    while tool_calls.len() <= index {
                                        tool_calls.push(ChatCompletionsToolCallAccumulator {
                                            id: String::new(),
                                            name: String::new(),
                                            arguments: String::new(),
                                        });
                                    }

                                    // First chunk for this tool call carries id and function name
                                    if let Some(id) = tc["id"].as_str() {
                                        tool_calls[index].id = id.to_string();
                                    }
                                    if let Some(name) = tc["function"]["name"].as_str() {
                                        tool_calls[index].name = name.to_string();
                                    }
                                    // Arguments are accumulated across chunks
                                    if let Some(args) = tc["function"]["arguments"].as_str() {
                                        tool_calls[index].arguments.push_str(args);
                                    }
                                }
                            }
                        }
                    }
                }
            }
            Err(e) => {
                return Err(format!("Stream error: {}", e));
            }
        }
    }

    // Emit any accumulated tool calls
    let has_tool_calls = !tool_calls.is_empty() && tool_calls.iter().any(|tc| !tc.name.is_empty());
    if has_tool_calls {
        for tc in &tool_calls {
            if tc.name.is_empty() {
                continue;
            }
            let arguments: serde_json::Value = serde_json::from_str(&tc.arguments)
                .unwrap_or(serde_json::Value::Null);
            window
                .emit(&stream_event("ai-tool-call", stream_id), serde_json::json!({
                    "id": if tc.id.is_empty() { format!("compat-{}", uuid_v4()) } else { tc.id.clone() },
                    "name": tc.name,
                    "arguments": arguments
                }))
                .map_err(|e| format!("Failed to emit tool call: {}", e))?;
        }
    }

    // If tool calls are present (finish_reason "tool_calls" or accumulated calls),
    // signal the frontend to execute them instead of emitting stream-done.
    if has_tool_calls || finish_reason == "tool_calls" {
        window
            .emit(&stream_event("ai-tool-calls-done", stream_id), ())
            .map_err(|e| format!("Failed to emit tool calls done: {}", e))?;
    } else {
        window
            .emit(&stream_event("ai-stream-done", stream_id), ())
            .map_err(|e| format!("Failed to emit done event: {}", e))?;
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    // --- Chunk-boundary tests ---

    /// The decode + SSE-split pipeline every provider loop runs per chunk.
    fn sse_data_from_chunks(chunks: &[&[u8]]) -> Vec<String> {
        let mut utf8 = Utf8ChunkDecoder::new();
        let mut buffer = String::new();
        let mut data = Vec::new();
        for chunk in chunks {
            buffer.push_str(&utf8.decode(chunk));
            data.extend(parse_sse_events(&mut buffer).into_iter().map(|(_, d)| d));
        }
        data
    }

    #[test]
    fn multibyte_character_split_across_network_chunks_is_not_corrupted() {
        let event = "data: {\"text\":\"smörgåsbord 漢字 🎉\"}\n\n";
        let bytes = event.as_bytes();
        // Split at every byte, including inside ö, å, 漢 and the emoji.
        for split in 1..bytes.len() {
            let data = sse_data_from_chunks(&[&bytes[..split], &bytes[split..]]);
            assert_eq!(
                data,
                vec!["{\"text\":\"smörgåsbord 漢字 🎉\"}".to_string()],
                "split at byte {}",
                split
            );
        }
    }

    #[test]
    fn event_delimiter_split_across_chunks_still_yields_the_event() {
        let data = sse_data_from_chunks(&[b"data: {\"a\":1}\n", b"\ndata: {\"b\":2}\n\n"]);
        assert_eq!(data, vec!["{\"a\":1}".to_string(), "{\"b\":2}".to_string()]);
    }

    #[test]
    fn tag_hold_split_backs_off_to_a_char_boundary() {
        // "</think>" holds back 7 bytes. "ååååå" is 10 bytes, so the raw split
        // (byte 3) falls inside the second "å"; slicing there used to panic.
        let buf = "ååååå";
        let safe = tag_hold_split(buf, "</think>");
        assert_eq!(safe, 2);
        assert_eq!(&buf[..safe], "å");
        assert_eq!(&buf[safe..], "åååå");
    }

    #[test]
    fn tag_hold_split_never_panics_on_multibyte_text() {
        for text in ["", "a", "å", "日本語のテキストです", "🎉🎉🎉🎉", "plain ascii text", "aå🎉漢b"] {
            for tag in ["<think>", "</think>", "<|begin_of_thought|>", "x", ""] {
                let safe = tag_hold_split(text, tag);
                let (emit, keep) = (&text[..safe], &text[safe..]); // must not panic
                assert_eq!(format!("{}{}", emit, keep), text);
                // Everything that could be the start of the tag is still held.
                assert!(keep.len() >= tag.len().saturating_sub(1).min(text.len()));
            }
        }
    }

    #[test]
    fn tag_hold_split_on_ascii_matches_the_old_arithmetic() {
        assert_eq!(tag_hold_split("hello world", "<think>"), 11 - 6);
        assert_eq!(tag_hold_split("short", "<think>"), 0);
    }

    // --- SSE parsing tests ---

    #[test]
    fn test_parse_sse_events_tool_use() {
        let mut buffer = "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"content_block\":{\"type\":\"tool_use\",\"id\":\"toolu_1\",\"name\":\"search\",\"input\":{}}}\n\nevent: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"q\\\": \\\"rust\\\"}\"}}\n\n".to_string();
        let events = parse_sse_events(&mut buffer);
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].0, "content_block_start");
        assert_eq!(events[1].0, "content_block_delta");

        let start_json: serde_json::Value = serde_json::from_str(&events[0].1).unwrap();
        assert_eq!(start_json["content_block"]["type"], "tool_use");
        assert_eq!(start_json["content_block"]["name"], "search");

        let delta_json: serde_json::Value = serde_json::from_str(&events[1].1).unwrap();
        assert_eq!(delta_json["delta"]["type"], "input_json_delta");
    }

    // --- Anthropic stop_reason tracking ---

    #[test]
    fn test_anthropic_message_delta_tool_use_stop() {
        let json = serde_json::json!({
            "type": "message_delta",
            "delta": {
                "stop_reason": "tool_use",
                "stop_sequence": null
            },
            "usage": { "output_tokens": 42 }
        });
        let stop_reason = json["delta"]["stop_reason"].as_str().unwrap_or("");
        assert_eq!(stop_reason, "tool_use");
    }

    #[test]
    fn test_anthropic_message_delta_end_turn_stop() {
        let json = serde_json::json!({
            "type": "message_delta",
            "delta": {
                "stop_reason": "end_turn",
                "stop_sequence": null
            }
        });
        let stop_reason = json["delta"]["stop_reason"].as_str().unwrap_or("");
        assert_eq!(stop_reason, "end_turn");
    }

    // --- Ollama response_format mapping ---

    #[test]
    fn test_ollama_response_format_unwraps_json_schema_envelope() {
        let schema = serde_json::json!({
            "type": "object",
            "properties": { "title": { "type": "string" } },
            "required": ["title"]
        });
        let openai_envelope = serde_json::json!({
            "type": "json_schema",
            "json_schema": { "name": "Note", "schema": schema.clone() }
        });
        assert_eq!(ollama_response_format(&openai_envelope), schema);
    }

    #[test]
    fn test_ollama_response_format_json_object_to_string() {
        let envelope = serde_json::json!({ "type": "json_object" });
        assert_eq!(
            ollama_response_format(&envelope),
            serde_json::Value::String("json".into())
        );
    }

    #[test]
    fn test_ollama_response_format_passes_through_bare_schema() {
        // If a caller already sends Ollama's native shape (a bare schema object
        // with no `type: "json_schema"` wrapper), don't mangle it.
        let bare = serde_json::json!({
            "type": "object",
            "properties": { "x": { "type": "number" } }
        });
        assert_eq!(ollama_response_format(&bare), bare);
    }

    #[test]
    fn test_ollama_response_format_unwrap_falls_back_when_schema_missing() {
        // Defensive: if a caller sends {"type": "json_schema"} without the inner
        // schema, don't drop the value — pass it through so the server can error
        // with a clear message instead of silently sending null.
        let malformed = serde_json::json!({ "type": "json_schema" });
        assert_eq!(ollama_response_format(&malformed), malformed);
    }

    // --- Request-shape tests: tool calls and tool results ---

    fn chat_msg(role: &str, content: &str) -> ChatMessage {
        ChatMessage {
            role: role.to_string(),
            content: content.to_string(),
            tool_calls: None,
            tool_call_id: None,
            images: None,
        }
    }

    /// An assistant message as the frontend records it after a tool-calling turn.
    fn assistant_with_calls(content: &str, calls: &[(&str, &str, serde_json::Value)]) -> ChatMessage {
        ChatMessage {
            tool_calls: Some(
                calls
                    .iter()
                    .map(|(id, name, arguments)| super::super::ai::ToolCall {
                        id: id.to_string(),
                        name: name.to_string(),
                        arguments: arguments.clone(),
                    })
                    .collect(),
            ),
            ..chat_msg("assistant", content)
        }
    }

    /// A `role: "tool"` message as the frontend sends it.
    fn tool_result_msg(call_id: &str, content: &str) -> ChatMessage {
        ChatMessage {
            tool_call_id: Some(call_id.to_string()),
            ..chat_msg("tool", content)
        }
    }

    fn sample_tool() -> ToolDefinition {
        ToolDefinition {
            name: "read_file".to_string(),
            description: "Read a file".to_string(),
            input_schema: serde_json::json!({
                "type": "object",
                "properties": { "path": { "type": "string" } },
                "required": ["path"]
            }),
        }
    }

    fn roles(messages: &[serde_json::Value]) -> Vec<&str> {
        messages.iter().map(|m| m["role"].as_str().unwrap_or("")).collect()
    }

    #[test]
    fn anthropic_tool_turn_becomes_tool_use_and_tool_result_blocks() {
        let history = vec![
            chat_msg("system", "You are helpful."),
            chat_msg("user", "What is in notes.md?"),
            assistant_with_calls(
                "Let me read it.",
                &[("toolu_1", "read_file", serde_json::json!({ "path": "notes.md" }))],
            ),
            tool_result_msg("toolu_1", "# Notes"),
        ];

        let out = anthropic_messages(&history);

        // The Messages API has no `tool` (or `system`) role.
        assert_eq!(roles(&out), vec!["user", "assistant", "user"]);
        assert_eq!(out[0], serde_json::json!({ "role": "user", "content": "What is in notes.md?" }));
        assert_eq!(
            out[1]["content"],
            serde_json::json!([
                { "type": "text", "text": "Let me read it." },
                { "type": "tool_use", "id": "toolu_1", "name": "read_file", "input": { "path": "notes.md" } }
            ])
        );
        assert_eq!(
            out[2]["content"],
            serde_json::json!([
                { "type": "tool_result", "tool_use_id": "toolu_1", "content": "# Notes" }
            ])
        );
    }

    #[test]
    fn anthropic_results_of_one_assistant_turn_share_one_user_message() {
        let history = vec![
            chat_msg("user", "Compare a.md and b.md"),
            assistant_with_calls(
                "",
                &[
                    ("toolu_a", "read_file", serde_json::json!({ "path": "a.md" })),
                    ("toolu_b", "read_file", serde_json::json!({ "path": "b.md" })),
                ],
            ),
            tool_result_msg("toolu_a", "A"),
            tool_result_msg("toolu_b", "B"),
        ];

        let out = anthropic_messages(&history);

        assert_eq!(roles(&out), vec!["user", "assistant", "user"]);
        assert_eq!(
            out[2]["content"],
            serde_json::json!([
                { "type": "tool_result", "tool_use_id": "toolu_a", "content": "A" },
                { "type": "tool_result", "tool_use_id": "toolu_b", "content": "B" }
            ])
        );
    }

    #[test]
    fn anthropic_empty_assistant_text_is_left_out() {
        // The model called a tool without saying anything: an empty text block
        // is rejected by the API, so the turn is the tool_use block alone.
        let history = vec![
            chat_msg("user", "Read notes.md"),
            assistant_with_calls("", &[("toolu_1", "read_file", serde_json::json!({ "path": "notes.md" }))]),
            tool_result_msg("toolu_1", "# Notes"),
        ];
        let out = anthropic_messages(&history);
        assert_eq!(
            out[1]["content"],
            serde_json::json!([
                { "type": "tool_use", "id": "toolu_1", "name": "read_file", "input": { "path": "notes.md" } }
            ])
        );

        // An assistant message with neither text nor tool calls has no content
        // to send at all.
        let history = vec![
            chat_msg("user", "Hi"),
            chat_msg("assistant", "  "),
            chat_msg("user", "Hello?"),
        ];
        let out = anthropic_messages(&history);
        assert_eq!(roles(&out), vec!["user", "user"]);
    }

    #[test]
    fn anthropic_failed_tool_result_stays_paired_with_its_call() {
        // The frontend sends a failed call as an ordinary tool message whose
        // text describes the failure.
        let failure = "Tool 'read_file' failed:\nNo such file\n\nBefore responding, reason about why this call failed.";
        let history = vec![
            chat_msg("user", "Read missing.md"),
            assistant_with_calls("", &[("toolu_1", "read_file", serde_json::json!({ "path": "missing.md" }))]),
            tool_result_msg("toolu_1", failure),
        ];
        let out = anthropic_messages(&history);
        assert_eq!(
            out[2],
            serde_json::json!({
                "role": "user",
                "content": [{ "type": "tool_result", "tool_use_id": "toolu_1", "content": failure }]
            })
        );
    }

    #[test]
    fn anthropic_tool_call_without_a_result_gets_an_error_result() {
        // Every tool_use must be answered in the next message or the API
        // rejects the request.
        let history = vec![
            chat_msg("user", "Read both"),
            assistant_with_calls(
                "",
                &[
                    ("toolu_a", "read_file", serde_json::json!({ "path": "a.md" })),
                    ("toolu_b", "read_file", serde_json::json!({ "path": "b.md" })),
                ],
            ),
            tool_result_msg("toolu_a", "A"),
            chat_msg("user", "Never mind"),
        ];
        let out = anthropic_messages(&history);
        assert_eq!(roles(&out), vec!["user", "assistant", "user", "user"]);
        let results = out[2]["content"].as_array().unwrap();
        assert_eq!(results.len(), 2);
        assert_eq!(results[0]["tool_use_id"], "toolu_a");
        assert_eq!(results[1]["type"], "tool_result");
        assert_eq!(results[1]["tool_use_id"], "toolu_b");
        assert_eq!(results[1]["is_error"], true);
    }

    #[test]
    fn anthropic_tool_message_without_a_matching_call_is_sent_as_text() {
        // A tool_result whose id matches no tool_use is rejected by the API.
        let history = vec![
            chat_msg("user", "Hi"),
            tool_result_msg("toolu_gone", "stale output"),
        ];
        let out = anthropic_messages(&history);
        assert_eq!(roles(&out), vec!["user", "user"]);
        assert_eq!(out[1]["content"], serde_json::json!([{ "type": "text", "text": "stale output" }]));
    }

    #[test]
    fn anthropic_two_tool_rounds_keep_each_result_after_its_own_call() {
        let history = vec![
            chat_msg("user", "Find and read the note"),
            assistant_with_calls("Searching.", &[("toolu_1", "search", serde_json::json!({ "q": "note" }))]),
            tool_result_msg("toolu_1", "notes.md"),
            assistant_with_calls("Reading.", &[("toolu_2", "read_file", serde_json::json!({ "path": "notes.md" }))]),
            tool_result_msg("toolu_2", "# Notes"),
        ];
        let out = anthropic_messages(&history);
        assert_eq!(roles(&out), vec!["user", "assistant", "user", "assistant", "user"]);
        assert_eq!(out[2]["content"][0]["tool_use_id"], "toolu_1");
        assert_eq!(out[4]["content"][0]["tool_use_id"], "toolu_2");
    }

    #[test]
    fn anthropic_tool_use_input_is_always_an_object() {
        // Arguments that failed to parse arrive as null; `input` must be an object.
        let history = vec![
            chat_msg("user", "Go"),
            assistant_with_calls("", &[("toolu_1", "list_files", serde_json::Value::Null)]),
            tool_result_msg("toolu_1", "a.md"),
        ];
        let out = anthropic_messages(&history);
        assert_eq!(out[1]["content"][0]["input"], serde_json::json!({}));
    }

    #[test]
    fn anthropic_images_come_before_the_text_of_a_message() {
        let image = super::super::ai::ImageData {
            data: "QUJD".to_string(),
            mime_type: "image/png".to_string(),
        };
        let with_text = ChatMessage {
            images: Some(vec![image.clone()]),
            ..chat_msg("user", "What is this?")
        };
        let image_only = ChatMessage {
            images: Some(vec![image]),
            ..chat_msg("user", "")
        };

        let out = anthropic_messages(&[with_text, image_only]);

        let image_block = serde_json::json!({
            "type": "image",
            "source": { "type": "base64", "media_type": "image/png", "data": "QUJD" }
        });
        assert_eq!(
            out[0]["content"],
            serde_json::json!([image_block.clone(), { "type": "text", "text": "What is this?" }])
        );
        // No empty text block next to an image sent without a caption.
        assert_eq!(out[1]["content"], serde_json::json!([image_block]));
    }

    #[test]
    fn openai_responses_body_sends_function_tools_in_the_flat_shape() {
        let body = openai_responses_body(
            &[chat_msg("system", "Be brief."), chat_msg("user", "Hi")],
            "gpt-test",
            true,
            &Some(vec![sample_tool()]),
            None,
            Some(1000),
        );

        let tools = body["tools"].as_array().unwrap();
        assert_eq!(tools.len(), 2);
        assert_eq!(tools[0]["type"], constants::OPENAI_WEB_SEARCH_TOOL);
        // The Responses API takes name/description/parameters at the top level
        // of the tool, not nested under `function` as Chat Completions does.
        assert_eq!(
            tools[1],
            serde_json::json!({
                "type": "function",
                "name": "read_file",
                "description": "Read a file",
                "parameters": {
                    "type": "object",
                    "properties": { "path": { "type": "string" } },
                    "required": ["path"]
                }
            })
        );

        assert_eq!(body["model"], "gpt-test");
        assert_eq!(body["instructions"], "Be brief.");
        assert_eq!(body["stream"], true);
        assert_eq!(body["store"], false);
        assert_eq!(body["max_output_tokens"], 1000);
        assert_eq!(
            body["input"],
            serde_json::json!([{ "type": "message", "role": "user", "content": "Hi" }])
        );
    }

    #[test]
    fn openai_responses_body_links_tool_calls_and_outputs_by_call_id() {
        let history = vec![
            chat_msg("user", "Compare a.md and b.md"),
            assistant_with_calls(
                "Reading both.",
                &[
                    ("call_a", "read_file", serde_json::json!({ "path": "a.md" })),
                    ("call_b", "read_file", serde_json::json!({ "path": "b.md" })),
                ],
            ),
            tool_result_msg("call_a", "A"),
            tool_result_msg("call_b", "B"),
        ];

        let body = openai_responses_body(&history, "gpt-test", false, &Some(vec![sample_tool()]), None, None);

        assert_eq!(
            body["input"],
            serde_json::json!([
                { "type": "message", "role": "user", "content": "Compare a.md and b.md" },
                {
                    "type": "message",
                    "role": "assistant",
                    "content": [{ "type": "output_text", "text": "Reading both." }]
                },
                { "type": "function_call", "call_id": "call_a", "name": "read_file", "arguments": "{\"path\":\"a.md\"}" },
                { "type": "function_call", "call_id": "call_b", "name": "read_file", "arguments": "{\"path\":\"b.md\"}" },
                { "type": "function_call_output", "call_id": "call_a", "output": "A" },
                { "type": "function_call_output", "call_id": "call_b", "output": "B" }
            ])
        );
    }

    #[test]
    fn openai_responses_body_keeps_calls_and_outputs_balanced() {
        // No text with the call: no empty assistant message item. A call that
        // never got a result and a result that matches no call would both be
        // rejected by the API.
        let history = vec![
            chat_msg("user", "Go"),
            assistant_with_calls("", &[("call_1", "read_file", serde_json::Value::Null)]),
            tool_result_msg("call_other", "stale output"),
        ];

        let body = openai_responses_body(&history, "gpt-test", false, &None, None, None);
        let input = body["input"].as_array().unwrap();

        assert_eq!(input.len(), 4);
        assert_eq!(
            input[1],
            serde_json::json!({ "type": "function_call", "call_id": "call_1", "name": "read_file", "arguments": "{}" })
        );
        assert_eq!(input[2]["type"], "function_call_output");
        assert_eq!(input[2]["call_id"], "call_1");
        assert_eq!(
            input[3],
            serde_json::json!({ "type": "message", "role": "user", "content": "stale output" })
        );
        assert!(body.get("tools").is_none());
    }
}
